#!/usr/bin/env node

// Bounded, real requests for the local development and mentor demonstration stacks.
// Orders are placed strictly using available catalog inventory without resetting DB state.

const DEFAULT_BASE_URL = 'http://127.0.0.1:4000';
const DEFAULT_PROMETHEUS_URL = 'http://127.0.0.1:9090';
const MAX_CONFLICT_RETRIES = 10;

class TrafficGenerationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TrafficGenerationError';
  }
}

function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  let baseUrl = env.DEMO_BASE_URL || DEFAULT_BASE_URL;
  let prometheusUrl = env.PROMETHEUS_URL || DEFAULT_PROMETHEUS_URL;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base-url' && argv[i + 1]) {
      baseUrl = argv[++i];
    } else if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length);
    } else if (arg === '--prometheus-url' && argv[i + 1]) {
      prometheusUrl = argv[++i];
    } else if (arg.startsWith('--prometheus-url=')) {
      prometheusUrl = arg.slice('--prometheus-url='.length);
    }
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    prometheusUrl: prometheusUrl.replace(/\/+$/, ''),
  };
}

function selectAvailableProduct(products, excludedIds = new Set(), minimumQuantity = 1) {
  if (!Array.isArray(products) || products.length === 0) {
    throw new TrafficGenerationError(
      'Demo catalog returned no products from /api/products. Verify Product Service and its seeded database before retrying.'
    );
  }

  const candidates = products
    .filter((item) => item && typeof item.id === 'string' && !excludedIds.has(item.id))
    .map((item) => ({ ...item, stockNum: Number(item.stock) }))
    .filter((item) => Number.isFinite(item.stockNum) && item.stockNum >= minimumQuantity);

  if (candidates.length === 0) {
    const summary = products
      .map((item) => `${item?.id ?? 'unknown'}:${Number.isFinite(Number(item?.stock)) ? Number(item.stock) : '?'}`)
      .join(', ');
    throw new TrafficGenerationError(
      `No products have sufficient stock (>= ${minimumQuantity}) to place a demo order [${summary}]. ` +
        'All available inventory is exhausted; restock catalog items only under explicit authorization or use a fresh isolated rehearsal baseline.'
    );
  }

  // Prefer the item with the highest remaining stock while preserving catalog order on ties.
  candidates.sort((left, right) => right.stockNum - left.stockNum);
  return candidates[0];
}

function createClients({ baseUrl, prometheusUrl, fetchImpl = fetch, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function requestJson(path, options) {
    const response = await fetchImpl(baseUrl + path, { ...options, signal: AbortSignal.timeout(10_000) });
    return response;
  }

  async function requireOk(path, options) {
    const response = await requestJson(path, options);
    if (!response.ok) {
      throw new TrafficGenerationError(`${path} returned HTTP ${response.status}`);
    }
    return response;
  }

  async function sample(query) {
    const url = new URL('/api/v1/query', prometheusUrl);
    url.searchParams.set('query', query);
    const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new TrafficGenerationError(`Prometheus returned HTTP ${response.status}`);
    const body = await response.json();
    if (body.status !== 'success') throw new TrafficGenerationError('Prometheus query failed');
    return body.data.result;
  }

  async function waitForScrape() {
    const start = Date.now();
    const first = (await sample('timestamp(up{job="order-service"})'))[0]?.value?.[1];
    if (!first) throw new TrafficGenerationError('Order Service scrape target is unavailable');
    while (Date.now() - start < 20_000) {
      await sleepImpl(1_000);
      const current = (await sample('timestamp(up{job="order-service"})'))[0]?.value?.[1];
      if (current && Number(current) > Number(first)) return;
    }
    throw new TrafficGenerationError('No new Order Service scrape arrived within 20 seconds');
  }

  async function fetchProducts() {
    const response = await requireOk('/api/products');
    const products = await response.json();
    if (!Array.isArray(products)) {
      throw new TrafficGenerationError('/api/products did not return a valid product array');
    }
    return products;
  }

  async function placeOrderWithFallback(customerIdSuffix = '') {
    const excludedIds = new Set();
    let attempts = 0;

    while (attempts < MAX_CONFLICT_RETRIES) {
      const products = await fetchProducts();
      const selected = selectAvailableProduct(products, excludedIds, 1);
      attempts += 1;

      await requireOk(`/api/products/${encodeURIComponent(selected.id)}`);

      const response = await requestJson('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId: `cloudpilot-demo-${Date.now()}${customerIdSuffix}`,
          items: [{ productId: selected.id, quantity: 1 }],
          paymentMethod: 'credit_card',
        }),
      });

      if (response.status === 409) {
        const conflictBody = await response.json().catch(() => ({}));
        console.warn(
          `Inventory conflict (HTTP 409) for ${selected.id}: ${conflictBody.error || 'Insufficient stock'}. Retrying with remaining inventory...`
        );
        excludedIds.add(selected.id);
        continue;
      }

      if (response.status !== 201) {
        throw new TrafficGenerationError(`/api/orders returned HTTP ${response.status} for ${selected.id}`);
      }

      const order = await response.json();
      if (order.status !== 'CONFIRMED') {
        throw new TrafficGenerationError(`Order ${order.id ?? ''} was not confirmed (status=${order.status})`);
      }

      return { order, product: selected };
    }

    throw new TrafficGenerationError(
      `Unable to place a demo order after ${attempts} inventory conflict retries (${Array.from(excludedIds).join(', ')}). ` +
        'All attempted products returned HTTP 409; restock catalog items only under explicit authorization or use a fresh isolated rehearsal baseline.'
    );
  }

  return { requireOk, sample, waitForScrape, fetchProducts, placeOrderWithFallback };
}

async function runTrafficGeneration(options = {}) {
  const { baseUrl, prometheusUrl } = options.baseUrl || options.prometheusUrl
    ? {
        baseUrl: (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
        prometheusUrl: (options.prometheusUrl || DEFAULT_PROMETHEUS_URL).replace(/\/+$/, ''),
      }
    : parseCliArgs();

  const { requireOk, sample, waitForScrape, fetchProducts, placeOrderWithFallback } = createClients({
    baseUrl,
    prometheusUrl,
    fetchImpl: options.fetchImpl || fetch,
    sleepImpl: options.sleepImpl,
  });

  // Verify product catalog & stock availability before waiting on scrapes.
  const initialProducts = await fetchProducts();
  const initialSelection = selectAvailableProduct(initialProducts);
  await requireOk(`/api/products/${encodeURIComponent(initialSelection.id)}`);
  await waitForScrape();

  // Place first genuine demo order using inventory-aware selection + 409 fallback.
  const firstPlacement = await placeOrderWithFallback('');
  await fetchProducts();
  await requireOk(`/api/products/${encodeURIComponent(firstPlacement.product.id)}`);
  await waitForScrape();

  // If Prometheus started fresh, place a bounded second order (rechecking live inventory first)
  // so increase(...[300s]) has >= 2 distinct counter points >= 1.
  const initialOrderInc = (
    await sample('increase(store_http_requests_total{service="order-service",route="/orders",method="POST"}[300s])')
  ).reduce((sum, result) => sum + Number(result.value[1]), 0);

  let secondPlacement = null;
  if (initialOrderInc < 1) {
    secondPlacement = await placeOrderWithFallback('-b');
    await waitForScrape();
  }

  const selectors = [
    'store_http_requests_total{service="api-gateway",route="/api/products",method="GET"}',
    'store_product_views_total{service="product-service",route="/products",method="GET"}',
    'store_http_requests_total{service="order-service",route="/orders",method="POST"}',
    'store_orders_placed_total{service="order-service"}',
  ];
  const metricSummary = {};
  for (const selector of selectors) {
    const results = await sample(`increase(${selector}[300s])`);
    const total = results.reduce((sum, result) => sum + Number(result.value[1]), 0);
    metricSummary[selector] = total;
    console.log(`${selector}: ${total.toFixed(2)} requests in the five-minute window`);
  }

  console.log(
    `Confirmed demo order ${firstPlacement.order.id} using product ${firstPlacement.product.id} (prior stock=${firstPlacement.product.stock})`
  );
  if (secondPlacement) {
    console.log(
      `Confirmed warm-up demo order ${secondPlacement.order.id} using product ${secondPlacement.product.id} (prior stock=${secondPlacement.product.stock})`
    );
  }
  console.log('CloudPilot scan can now inspect the fresh Prometheus evidence.');

  return {
    firstOrder: firstPlacement.order,
    firstProduct: firstPlacement.product,
    secondOrder: secondPlacement ? secondPlacement.order : null,
    secondProduct: secondPlacement ? secondPlacement.product : null,
    metricSummary,
  };
}

if (require.main === module) {
  runTrafficGeneration().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  TrafficGenerationError,
  parseCliArgs,
  selectAvailableProduct,
  createClients,
  runTrafficGeneration,
};
