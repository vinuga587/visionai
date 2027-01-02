import 'dotenv/config';

const apiKey = process.env.CREEM_API_KEY || '';
if (!apiKey.startsWith('creem_test_')) {
  console.error('STOP: CREEM_API_KEY must be a Test Mode key beginning with creem_test_. No request was sent.');
  process.exit(1);
}

const plans = [
  ['Pro', 'CREEM_PRODUCT_PRO'],
  ['Pro Max', 'CREEM_PRODUCT_PROMAX'],
  ['Ultra', 'CREEM_PRODUCT_ULTRA'],
  ['Custom', 'CREEM_PRODUCT_CUSTOM'],
];

async function getProduct(name, envName) {
  const id = process.env[envName];
  if (!id) {
    return { name, error: `${envName} is missing from .env` };
  }

  const response = await fetch(`https://test-api.creem.io/v1/products/${encodeURIComponent(id)}`, {
    method: 'GET',
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(15000),
  });

  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { message: raw.slice(0, 300) }; }

  if (!response.ok) {
    return { name, id, error: `Creem returned HTTP ${response.status}: ${data.message || data.error || 'Request failed'}` };
  }

  const features = Array.isArray(data.features) ? data.features : [];
  return {
    name,
    id: data.id || id,
    productName: data.name || null,
    price: data.price ?? null,
    currency: data.currency || null,
    billingType: data.billing_type || null,
    billingPeriod: data.billing_period || null,
    features: features.map((feature) => ({
      type: feature.type || null,
      description: feature.description || null,
      customer_credits: feature.customer_credits ? {
        amount: feature.customer_credits.amount ?? null,
        unit_label: feature.customer_credits.unit_label ?? null,
        bucket_name: feature.customer_credits.bucket_name ?? null,
        requires_moderation: feature.customer_credits.requires_moderation ?? null,
        resets_each_period: feature.customer_credits.resets_each_period ?? null,
      } : null,
    })),
  };
}

try {
  const results = [];
  for (const [name, envName] of plans) {
    results.push(await getProduct(name, envName));
  }
  console.log('\nCREEM TEST PRODUCT AUDIT (read-only; no products were changed)\n');
  console.log(JSON.stringify(results, null, 2));
  console.log('\nDo not paste API keys or .env contents. This report contains product configuration only.');
} catch (error) {
  console.error('Product audit failed:', error.message);
  process.exit(1);
}
