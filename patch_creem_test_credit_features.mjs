import 'dotenv/config';

// Adds CREEM AI generation credit deliveries to fixed BosonBay TEST subscriptions.
// Default mode is read-only. Pass --apply to update Pro, Pro Max and Ultra.
// Custom remains untouched until quantity-based credit scaling is verified.

const apiKey = process.env.CREEM_API_KEY || '';
if (!apiKey.startsWith('creem_test_')) {
  console.error('STOP: CREEM_API_KEY must be a Test Mode key beginning with creem_test_. No request was sent.');
  process.exit(1);
}

const BASE_URL = 'https://test-api.creem.io';
const APPLY = process.argv.includes('--apply');
const plans = [
  { name: 'Pro', env: 'CREEM_PRODUCT_PRO', amount: '1000', expectedPrice: 1000 },
  { name: 'Pro Max', env: 'CREEM_PRODUCT_PROMAX', amount: '3000', expectedPrice: 3000 },
  { name: 'Ultra', env: 'CREEM_PRODUCT_ULTRA', amount: '7000', expectedPrice: 7000 },
  { name: 'Custom', env: 'CREEM_PRODUCT_CUSTOM', amount: null, expectedPrice: 1000 },
];

async function api(path, options = {}) {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'x-api-key': apiKey,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const raw = await response.text();
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; }
  catch { body = { message: raw.slice(0, 500) }; }
  if (!response.ok) {
    const message = body?.error?.message || body?.message || body?.error || `HTTP ${response.status}`;
    throw new Error(`${response.status} ${typeof message === 'string' ? message : JSON.stringify(message)}`);
  }
  return body;
}

function creditFeature(plan) {
  return {
    type: 'customerCredits',
    description: `${plan.name} monthly AI generation credits`,
    customer_credits: {
      amount: plan.amount,
      unit_label: 'credits',
      // IMPORTANT: do not send bucket_name when requires_moderation is true.
      // CREEM automatically routes moderated credits to the AI generation wallet.
      requires_moderation: true,
      resets_each_period: true,
    },
  };
}

function productSummary(product) {
  return {
    id: product.id,
    name: product.name,
    price: product.price,
    currency: product.currency,
    billing_type: product.billing_type,
    billing_period: product.billing_period,
    features: Array.isArray(product.features) ? product.features.map(feature => ({
      type: feature.type,
      description: feature.description,
      customer_credits: feature.customer_credits || null,
    })) : [],
  };
}

function isCorrectFeature(product, plan) {
  const features = Array.isArray(product.features) ? product.features : [];
  if (features.length !== 1 || features[0]?.type !== 'customerCredits') return false;
  const credits = features[0]?.customer_credits;
  return Boolean(
    credits &&
    String(credits.amount) === plan.amount &&
    credits.unit_label === 'credits' &&
    credits.requires_moderation === true &&
    credits.resets_each_period === true
  );
}

try {
  const products = [];
  for (const plan of plans) {
    const id = process.env[plan.env];
    if (!id) throw new Error(`${plan.env} is missing from your local .env.`);
    const product = await api(`/v1/products/${encodeURIComponent(id)}`);
    if (product.mode && product.mode !== 'test') throw new Error(`${plan.name} returned mode=${product.mode}; refusing to modify it.`);
    if (product.id !== id) throw new Error(`${plan.name} returned a different product ID; refusing to continue.`);
    if (product.billing_type !== 'recurring') throw new Error(`${plan.name} is not a recurring product.`);
    if (product.currency !== 'USD') throw new Error(`${plan.name} currency is ${product.currency}, expected USD.`);
    if (product.price !== plan.expectedPrice) {
      throw new Error(`${plan.name} price is ${product.price}, expected ${plan.expectedPrice} (USD minor units). Refusing to continue.`);
    }
    products.push({ plan, product });
  }

  console.log('\nCREEM TEST MODE — CURRENT PRODUCT CONFIGURATION\n');
  for (const { plan, product } of products) {
    console.log(JSON.stringify({ plan: plan.name, ...productSummary(product) }, null, 2));
  }

  const fixed = products.filter(({ plan }) => plan.amount !== null);
  const custom = products.find(({ plan }) => plan.name === 'Custom');

  console.log('\nFIXED-PLAN AI GENERATION CREDIT FEATURES (CORRECTED PAYLOAD)\n');
  for (const { plan } of fixed) {
    console.log(JSON.stringify({ product: plan.name, features: [creditFeature(plan)] }, null, 2));
  }
  console.log('\nCUSTOM\n');
  console.log(JSON.stringify({
    name: 'Custom',
    id: custom.product.id,
    price: custom.product.price,
    features: Array.isArray(custom.product.features) ? custom.product.features : [],
    action: 'NOT MODIFIED: quantity-based credit scaling still needs independent verification.',
  }, null, 2));

  if (!APPLY) {
    console.log('\nREAD-ONLY MODE: No products were changed.\n');
    console.log('After reviewing the product IDs and prices, run: node patch_creem_test_credit_features.mjs --apply');
    process.exit(0);
  }

  // Preflight all fixed products before making the first change.
  for (const { plan, product } of fixed) {
    const features = Array.isArray(product.features) ? product.features : [];
    if (features.length > 0 && !isCorrectFeature(product, plan)) {
      throw new Error(`${plan.name} already has a feature configuration that is not the expected AI generation credit feature. Refusing to overwrite it.`);
    }
  }

  console.log('\nAPPLYING VERIFIED AI GENERATION CREDIT FEATURES (TEST MODE ONLY)\n');
  for (const { plan, product } of fixed) {
    if (isCorrectFeature(product, plan)) {
      console.log(`${plan.name}: already correctly configured; no update needed.`);
      continue;
    }

    const updated = await api(`/v1/products/${encodeURIComponent(product.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ features: [creditFeature(plan)] }),
    });
    const verifiedProduct = await api(`/v1/products/${encodeURIComponent(product.id)}`);
    const verified = isCorrectFeature(verifiedProduct, plan);
    console.log(JSON.stringify({
      plan: plan.name,
      patchAccepted: true,
      verified,
      result: verifiedProduct.features?.[0]?.customer_credits || null,
      note: 'With requires_moderation=true, CREEM routes credits to the AI generation wallet automatically; bucket_name is intentionally omitted.',
    }, null, 2));
    if (!verified) throw new Error(`${plan.name} did not verify after update. Stop and inspect the product in CREEM.`);
  }

  console.log('\nSUCCESS: Pro, Pro Max and Ultra now have verified Test Mode AI generation credit features.');
  console.log('Custom was intentionally left unchanged.');
  console.log('This configures future successful subscription payments/renewals; it does not backfill previous payments.');
  console.log('Do not manually credit or retry old purchases until those transactions are reconciled.');
} catch (error) {
  console.error('\nFAILED:', error.message);
  process.exit(1);
}
