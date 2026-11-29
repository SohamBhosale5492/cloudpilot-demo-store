const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  TrafficGenerationError,
  parseCliArgs,
  selectAvailableProduct,
  runTrafficGeneration,
} = require('../scripts/generate-demo-traffic');

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('generate-demo-traffic inventory-aware selection and resilience', () => {
  test('selectAvailableProduct skips prod-1 when stock=0 and chooses available product', () => {
    const selected = selectAvailableProduct([
      { id: 'prod-1', stock: 0 },
      { id: 'prod-2', stock: 46 },
      { id: 'prod-3', stock: 36 },
      { id: 'prod-4', stock: 8 },
      { id: 'prod-5', stock: 29 },
    ]);
    assert.equal(selected.id, 'prod-2');
    assert.equal(selected.stockNum, 46);
  });

  test('selectAvailableProduct throws clear actionable error when all products are exhausted', () => {
    assert.throws(
      () =>
        selectAvailableProduct([
          { id: 'prod-1', stock: 0 },
          { id: 'prod-2', stock: 0 },
        ]),
      (err) => {
        assert.ok(err instanceof TrafficGenerationError);
        assert.match(err.message, /No products have sufficient stock/i);
        assert.match(err.message, /prod-1:0, prod-2:0/);
        assert.match(err.message, /fresh isolated rehearsal baseline/i);
        return true;
      }
    );
  });

  test('parseCliArgs supports rehearsal base and Prometheus URLs', () => {
    const parsed = parseCliArgs(
      ['--base-url', 'http://127.0.0.1:4100/', '--prometheus-url=http://127.0.0.1:9091/'],
      {}
    );
    assert.deepEqual(parsed, {
      baseUrl: 'http://127.0.0.1:4100',
      prometheusUrl: 'http://127.0.0.1:9091',
    });
  });

  test('runTrafficGeneration retries HTTP 409 conflicts using remaining available inventory and rechecks before second order', async () => {
    const inventory = [
      { id: 'prod-1', stock: 0 },
      { id: 'prod-2', stock: 1 },
      { id: 'prod-3', stock: 5 },
    ];
    const orderedProductIds = [];
    const seenUrls = [];
    let scrapeTick = 1000;
    let firstOrderPhase = true;
    let initialIncreaseChecked = false;

    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      seenUrls.push(urlStr);

      if (urlStr.startsWith('http://127.0.0.1:9091/api/v1/query')) {
        const query = new URL(urlStr).searchParams.get('query') || '';
        if (query.startsWith('timestamp(up')) {
          scrapeTick += 5;
          return jsonRes({ status: 'success', data: { resultType: 'vector', result: [{ value: [scrapeTick, String(scrapeTick)] }] } });
        }
        if (query.includes('store_http_requests_total{service="order-service",route="/orders",method="POST"}') && !initialIncreaseChecked) {
          initialIncreaseChecked = true;
          return jsonRes({ status: 'success', data: { resultType: 'vector', result: [] } });
        }
        return jsonRes({ status: 'success', data: { resultType: 'vector', result: [{ value: [scrapeTick, '2'] }] } });
      }

      if (urlStr === 'http://127.0.0.1:4100/api/products') {
        return jsonRes(inventory);
      }

      if (urlStr.startsWith('http://127.0.0.1:4100/api/products/')) {
        const id = decodeURIComponent(urlStr.split('/').pop());
        const item = inventory.find((p) => p.id === id);
        return item ? jsonRes(item) : jsonRes({ error: 'Not found' }, 404);
      }

      if (urlStr === 'http://127.0.0.1:4100/api/orders' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        const productId = body.items[0].productId;
        orderedProductIds.push(productId);

        // Simulate concurrent exhaustion on prod-3 first try -> 409 conflict, then fallback succeeds on prod-2!
        if (firstOrderPhase && productId === 'prod-3') {
          return jsonRes({ error: 'Insufficient stock or product unavailable', remainingStock: 0 }, 409);
        }
        if (firstOrderPhase && productId === 'prod-2') {
          inventory[1].stock = 0; // prod-2 is now empty, so second order must recheck and pick prod-3!
          firstOrderPhase = false;
          return jsonRes({ id: 'ord-fallback-1', status: 'CONFIRMED' }, 201);
        }
        if (!firstOrderPhase && productId === 'prod-3') {
          inventory[2].stock -= 1;
          return jsonRes({ id: 'ord-warmup-2', status: 'CONFIRMED' }, 201);
        }
        return jsonRes({ error: 'Insufficient stock or product unavailable' }, 409);
      }

      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    const result = await runTrafficGeneration({
      baseUrl: 'http://127.0.0.1:4100',
      prometheusUrl: 'http://127.0.0.1:9091',
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
    });

    assert.deepEqual(orderedProductIds, ['prod-3', 'prod-2', 'prod-3']);
    assert.equal(result.firstOrder.id, 'ord-fallback-1');
    assert.equal(result.firstProduct.id, 'prod-2');
    assert.equal(result.secondOrder.id, 'ord-warmup-2');
    assert.equal(result.secondProduct.id, 'prod-3');
    assert.ok(seenUrls.some((u) => u.startsWith('http://127.0.0.1:4100/')));
    assert.ok(seenUrls.some((u) => u.startsWith('http://127.0.0.1:9091/')));
  });

  test('runTrafficGeneration fails cleanly when all in-stock candidates return HTTP 409 without resetting inventory', async () => {
    const inventory = [
      { id: 'prod-1', stock: 0 },
      { id: 'prod-2', stock: 2 },
    ];
    let scrapeTick = 1000;
    let orderAttempts = 0;

    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith('http://127.0.0.1:9090/api/v1/query')) {
        scrapeTick += 5;
        return jsonRes({ status: 'success', data: { resultType: 'vector', result: [{ value: [scrapeTick, String(scrapeTick)] }] } });
      }
      if (urlStr === 'http://127.0.0.1:4000/api/products') {
        return jsonRes(inventory);
      }
      if (urlStr.startsWith('http://127.0.0.1:4000/api/products/')) {
        return jsonRes(inventory[1]);
      }
      if (urlStr === 'http://127.0.0.1:4000/api/orders' && init?.method === 'POST') {
        orderAttempts += 1;
        // Simulate prod-2 exhausting concurrently across all checks
        inventory[1].stock = 0;
        return jsonRes({ error: 'Insufficient stock or product unavailable', remainingStock: 0 }, 409);
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    await assert.rejects(
      () =>
        runTrafficGeneration({
          baseUrl: 'http://127.0.0.1:4000',
          prometheusUrl: 'http://127.0.0.1:9090',
          fetchImpl: mockFetch,
          sleepImpl: async () => {},
        }),
      (err) => {
        assert.ok(err instanceof TrafficGenerationError);
        assert.match(err.message, /No products have sufficient stock/i);
        return true;
      }
    );

    assert.equal(orderAttempts, 1);
    assert.equal(inventory[0].stock, 0);
  });
});
