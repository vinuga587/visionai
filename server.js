import 'dotenv/config';
import express from 'express';
import { fal } from '@fal-ai/client';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
fal.config({ credentials: process.env.FAL_KEY });

// Image prices in credits (100 credits = $1). Keep these mirrored in index.html.
const IMAGE_MODELS = {
  zimage:   { cost: 1 },
  flux:     { cost: 2, endpoint: 'fal-ai/flux/schnell' },
  seedream: { cost: 6, endpoint: 'fal-ai/bytedance/seedream/v4/text-to-image' },
  nano3:    { cost: 15, endpoint: 'google/nano-banana-3' },
  nano2:    { cost: 8, endpoint: 'fal-ai/nano-banana-2' }
};
const EDIT_COST = 5;
const REFERRAL_CREDITS = 50;
const SPEECH_CREDITS_PER_1000 = 15;
const MIN_SPEECH_CREDITS = 15;
const PLANS = {
  pro: { plan: 'pro', credits: 1000 },
  promax: { plan: 'promax', credits: 3000 },
  ultra: { plan: 'ultra', credits: 7000 },
  custom: { plan: 'custom', credits: 0 }
};

function creemProducts() {
  return {
    pro: process.env.CREEM_PRODUCT_PRO,
    promax: process.env.CREEM_PRODUCT_PROMAX,
    ultra: process.env.CREEM_PRODUCT_ULTRA,
    custom: process.env.CREEM_PRODUCT_CUSTOM
  };
}

function creemBaseUrl() {
  const key = process.env.CREEM_API_KEY || '';
  return key.startsWith('creem_test_') ? 'https://test-api.creem.io' : 'https://api.creem.io';
}

class CreemApiError extends Error {
  constructor(status, data) {
    const message = data?.message || data?.error?.message || data?.error || `CREEM API returned ${status}`;
    super(typeof message === 'string' ? message : JSON.stringify(message));
    this.name = 'CreemApiError';
    this.status = status;
    this.code = data?.code || data?.error?.code || null;
    this.data = data;
  }
}

async function creemRequest(pathname, options = {}) {
  const key = process.env.CREEM_API_KEY;
  if (!key) throw new Error('CREEM_API_KEY is missing from the server environment.');
  const { timeoutMs = 15000, ...fetchOptions } = options;
  let response;
  try {
    response = await fetch(creemBaseUrl() + pathname, {
      ...fetchOptions,
      signal: fetchOptions.signal || AbortSignal.timeout(timeoutMs),
      headers: {
        'x-api-key': key,
        'Content-Type': 'application/json',
        ...(fetchOptions.headers || {})
      }
    });
  } catch (error) {
    throw new Error(`Could not reach CREEM: ${error.message}`);
  }
  const raw = await response.text();
  let data = {};
  if (raw) {
    try { data = JSON.parse(raw); }
    catch { data = { message: raw.slice(0, 500) }; }
  }
  if (!response.ok) throw new CreemApiError(response.status, data);
  return data;
}

async function creemDebit(accountId, body) {
  const endpoint = `/v1/customer-credits/accounts/${encodeURIComponent(accountId)}/debit`;
  // Same idempotency key on retry: a network timeout cannot double-charge.
  try {
    return await creemRequest(endpoint, { method: 'POST', body: JSON.stringify(body) });
  } catch (error) {
    if (error instanceof CreemApiError && error.status < 500 && error.status !== 429) throw error;
    await new Promise(resolve => setTimeout(resolve, 300));
    return creemRequest(endpoint, { method: 'POST', body: JSON.stringify(body) });
  }
}

async function supa(pathname, options = {}) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('Supabase server environment is incomplete.');
  return fetch(base + pathname, {
    ...options,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
}

async function getProfile(userId) {
  const query = `/rest/v1/profiles?select=id,email,credits,plan,plan_test,creem_subscription_id,creem_subscription_id_test,creem_customer_id,creem_credit_account_id,creem_customer_id_test,creem_credit_account_id_test,creem_pending_replacement,creem_pending_replacement_test&id=eq.${encodeURIComponent(userId)}&limit=1`;
  const response = await supa(query);
  if (!response.ok) throw new Error('Could not read the Supabase profile: ' + await response.text());
  const rows = await response.json();
  return rows[0] || null;
}

async function ensureProfile(user) {
  let profile = await getProfile(user.id);
  if (profile) return profile;

  // Normally the existing auth.users trigger creates this row and seeds 20 credits.
  // This fallback creates a zero-credit profile only; it never invents another signup reward.
  const insert = await supa('/rest/v1/profiles', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ id: user.id, email: user.email, credits: 0, plan: 'free', plan_test: 'free' })
  });
  if (!insert.ok && insert.status !== 409) throw new Error('Could not create the Supabase profile: ' + await insert.text());
  profile = await getProfile(user.id);
  if (!profile) throw new Error('Your user profile has not been created yet. Please refresh and try again.');
  return profile;
}

async function listGenerationWallet(customerId) {
  const result = await creemRequest('/v1/customer-credits/accounts?customer_id=' + encodeURIComponent(customerId) + '&limit=100');
  return (result.data || []).find(account => account.name === 'generation') || null;
}

async function ensureCreemWallet(user) {
  const profile = await ensureProfile(user);
  const isTest = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
  const customerField = isTest ? 'creem_customer_id_test' : 'creem_customer_id';
  const accountField = isTest ? 'creem_credit_account_id_test' : 'creem_credit_account_id';
  let customerId = profile[customerField] || null;

  if (!customerId) {
    try {
      const customer = await creemRequest('/v1/customers', {
        method: 'POST',
        body: JSON.stringify({
          email: user.email || profile.email,
          name: user.user_metadata?.full_name || user.user_metadata?.name || undefined,
          external_id: user.id
        })
      });
      customerId = customer.id;
    } catch (createError) {
      // Recover safely if a previous request created the customer but timed out before saving its ID.
      try {
        const existing = await creemRequest('/v1/customers?email=' + encodeURIComponent(user.email || profile.email));
        if (existing?.external_id !== user.id || !existing?.id) throw createError;
        customerId = existing.id;
      } catch {
        throw createError;
      }
    }
  }

  if (!customerId) throw new Error('CREEM customer could not be created.');
  // Save the customer ID before creating the wallet so a transient wallet error
  // cannot cause a second customer to be created on the next request.
  if (profile[customerField] !== customerId) {
    const saveCustomer = await supa(`/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ [customerField]: customerId })
    });
    if (!saveCustomer.ok) throw new Error('Could not save the CREEM customer ID: ' + await saveCustomer.text());
  }

  let accountId = profile[accountField] || null;
  if (!accountId) {
    let wallet = await listGenerationWallet(customerId);
    if (!wallet) {
      const legacyCredits = Math.max(0, Math.floor(Number(profile.credits) || 0));
      const accountBody = {
        customer_id: customerId,
        name: 'generation',
        unit_label: 'credits'
      };
      // Migrate the old Supabase balance as the wallet's initial balance exactly once.
      if (legacyCredits > 0) accountBody.initial_balance = String(legacyCredits);
      try {
        wallet = await creemRequest('/v1/customer-credits/accounts', {
          method: 'POST',
          body: JSON.stringify(accountBody)
        });
      } catch (createError) {
        // A concurrent or timed-out request may have created it already. Re-read rather than creating a second wallet.
        wallet = await listGenerationWallet(customerId);
        if (!wallet) throw createError;
      }
    }
    accountId = wallet.id;
  }

  if (!customerId || !accountId) throw new Error('CREEM customer or generation wallet could not be created.');

  // Keep sandbox and production wallet IDs separate. During test mode, leave the
  // legacy Supabase balance untouched so production can migrate it later.
  const profileUpdate = { [customerField]: customerId, [accountField]: accountId };
  if (!isTest) profileUpdate.credits = 0;
  const update = await supa(`/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify(profileUpdate)
  });
  if (!update.ok) throw new Error('CREEM wallet was created, but the Supabase profile could not be linked: ' + await update.text());
  const pendingField = isTest ? 'creem_pending_replacement_test' : 'creem_pending_replacement';
  return {
    customerId,
    accountId,
    plan: isTest ? (profile.plan_test || 'free') : (profile.plan || 'free'),
    pendingReplacement: profile[pendingField] || null
  };
}

async function readCreemBalance(accountId) {
  const result = await creemRequest(`/v1/customer-credits/accounts/${encodeURIComponent(accountId)}/balance`);
  const balance = Number(result.balance);
  if (!Number.isFinite(balance) || balance < 0) throw new Error('CREEM returned an invalid credit balance.');
  return balance;
}

async function moderatePrompt(prompt, userId, generationId) {
  let result;
  try {
    result = await creemRequest('/v1/moderation/prompt', {
      method: 'POST',
      timeoutMs: 5000,
      body: JSON.stringify({ prompt, external_id: `user_${userId}:gen_${generationId}` })
    });
  } catch (error) {
    console.error('CREEM moderation unavailable:', error.message);
    const blocked = new Error('Content moderation is temporarily unavailable. No credits were charged. Please try again shortly.');
    blocked.status = 503;
    throw blocked;
  }
  if (!result?.id || result.decision !== 'allow') {
    const blocked = new Error(result?.decision === 'flag'
      ? 'This prompt needs changes before it can be generated. No credits were charged.'
      : 'This prompt was blocked by the content policy. No credits were charged.');
    blocked.status = 400;
    blocked.code = result?.decision || 'moderation_rejected';
    throw blocked;
  }
  return result;
}

// Every spend uses the CREEM generation wallet and the moderation ID for this exact request.
async function chargeCreem(req, res, prompt, cost, category) {
  const user = await getUser(req);
  if (!user) {
    res.status(401).json({ error: 'Please log in' });
    return null;
  }

  const wallet = await ensureCreemWallet(user);
  const balance = await readCreemBalance(wallet.accountId);
  if (balance < cost) {
    res.status(402).json({ error: `Not enough credits. This ${category} costs ${cost} credits.`, credits: balance });
    return null;
  }

  const generationId = crypto.randomUUID();
  const moderation = await moderatePrompt(prompt, user.id, generationId);
  const debitBody = {
    amount: String(cost),
    reference: `gen:${generationId}:${category}`,
    idempotency_key: `debit_${generationId}`,
    moderation_id: moderation.id
  };

  let debit;
  try {
    debit = await creemDebit(wallet.accountId, debitBody);
  } catch (error) {
    if (error.status === 422 || error.code === 'insufficient_balance') {
      res.status(402).json({ error: `Not enough credits. This ${category} costs ${cost} credits.` });
      return null;
    }
    throw error;
  }

  let remaining = null;
  try { remaining = await readCreemBalance(wallet.accountId); }
  catch (error) { console.error('Could not refresh CREEM balance after debit:', error.message); }
  if (remaining !== null) res.set('X-Credits-Left', String(remaining));
  return { user, wallet, cost, generationId, moderationId: moderation.id, debitId: debit.id, remaining };
}

async function reverseCreemCharge(charge) {
  if (!charge?.debitId || !charge?.wallet?.accountId) return false;
  try {
    await creemRequest(`/v1/customer-credits/accounts/${encodeURIComponent(charge.wallet.accountId)}/reverse`, {
      method: 'POST',
      body: JSON.stringify({ transaction_id: charge.debitId })
    });
    return true;
  } catch (error) {
    console.error('CREEM debit reversal failed:', charge.generationId, error.message);
    return false;
  }
}

async function refreshChargeBalance(res, charge) {
  try {
    const balance = await readCreemBalance(charge.wallet.accountId);
    res.set('X-Credits-Left', String(balance));
    return balance;
  } catch (error) {
    console.error('Could not refresh wallet balance:', error.message);
    return null;
  }
}

async function creditCreemWallet(accountId, amount, reference, idempotencyKey) {
  return creemRequest(`/v1/customer-credits/accounts/${encodeURIComponent(accountId)}/credit`, {
    method: 'POST',
    body: JSON.stringify({ amount: String(amount), reference, idempotency_key: idempotencyKey })
  });
}

async function recordCreemPaidCustomer(userId, paymentId) {
  const response = await supa('/rest/v1/creem_paid_customers', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ user_id: userId, first_payment_id: paymentId })
  });
  if (!response.ok && response.status !== 409) {
    throw new Error('Could not record CREEM purchase: ' + await response.text());
  }
}

async function rewardCreemReferrer(referredUserId, paymentId) {
  // The unique key and CREEM idempotency key ensure a webhook retry cannot pay twice.
  const existing = await supa(`/rest/v1/creem_referral_rewards?select=referred_id&referred_id=eq.${encodeURIComponent(referredUserId)}&limit=1`);
  if (!existing.ok) throw new Error('Referral reward lookup failed: ' + await existing.text());
  if ((await existing.json()).length) return;

  const referralResponse = await supa(`/rest/v1/referrals?select=referrer_id,referred_id&referred_id=eq.${encodeURIComponent(referredUserId)}&limit=1`);
  if (!referralResponse.ok) throw new Error('Referral lookup failed: ' + await referralResponse.text());
  const referral = (await referralResponse.json())[0];
  if (!referral?.referrer_id) return;

  const referrerProfile = await getProfile(referral.referrer_id);
  if (!referrerProfile?.email) throw new Error('Referrer profile is missing an email address.');
  const referrerWallet = await ensureCreemWallet({ id: referral.referrer_id, email: referrerProfile.email, user_metadata: {} });
  await creditCreemWallet(
    referrerWallet.accountId,
    REFERRAL_CREDITS,
    `referral:${referredUserId}`,
    `referral_${referredUserId}`
  );

  const record = await supa('/rest/v1/creem_referral_rewards', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({
      referred_id: referredUserId,
      referrer_id: referral.referrer_id,
      payment_id: paymentId,
      credits: REFERRAL_CREDITS
    })
  });
  if (!record.ok && record.status !== 409) throw new Error('Could not record referral reward: ' + await record.text());
}

const CREEM_PLAN_MONTHLY_CENTS = { pro: 1000, promax: 3000, ultra: 7000 };
const CREEM_RUNNING_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'past_due', 'scheduled_cancel', 'paused', 'unpaid']);

function getProductId(value) {
  return typeof value === 'string' ? value : value?.id || null;
}

function getSubscriptionPlanId(subscription) {
  const productId = getProductId(subscription?.product);
  if (productId) return productId;
  const firstPlanItem = (subscription?.items || []).find(item =>
    Object.values(creemProducts()).filter(Boolean).includes(item.product_id)
  );
  return firstPlanItem?.product_id || null;
}

function isCreemSubscriptionEnded(subscription) {
  // A scheduled cancellation may have canceled_at populated while the subscription
  // remains active until period end. Only terminal statuses count as ended here.
  return ['canceled', 'cancelled', 'expired'].includes(String(subscription?.status || '').toLowerCase());
}

function planPriceCents(plan, units = 1) {
  if (plan === 'custom') return 1000 * units;
  return CREEM_PLAN_MONTHLY_CENTS[plan] || 0;
}

async function listCustomerPlanSubscriptions(customerId) {
  const results = [];
  for (let page = 1; page <= 5; page += 1) {
    const params = new URLSearchParams({
      customer_id: customerId,
      page_number: String(page),
      page_size: '100'
    });
    const result = await creemRequest('/v1/subscriptions/search?' + params.toString());
    results.push(...(Array.isArray(result.items) ? result.items : []));
    const totalPages = Number(result.pagination?.total_pages || 1);
    if (page >= totalPages || !result.items?.length) break;
  }

  const validProducts = new Set(Object.values(creemProducts()).filter(Boolean));
  return results.filter(subscription => {
    const subscriptionCustomerId = getProductId(subscription.customer);
    const topProductId = getProductId(subscription.product);
    const itemProductIds = (subscription.items || []).map(item => item.product_id);
    const belongsToThisCustomer = !subscriptionCustomerId || subscriptionCustomerId === customerId;
    const belongsToBosonBay = validProducts.has(topProductId) || itemProductIds.some(id => validProducts.has(id));
    return belongsToThisCustomer && belongsToBosonBay;
  });
}

async function resolveSubscriptionUserId(subscription) {
  const metadata = subscription?.metadata || {};
  let userId = metadata.user_id || metadata.userId || metadata.referenceId || null;
  const customer = subscription?.customer;
  if (!userId && customer && typeof customer === 'object' && customer.external_id) {
    userId = customer.external_id;
  }
  const customerId = getProductId(customer);
  if (!userId && customerId) {
    const foundCustomer = await creemRequest('/v1/customers?customer_id=' + encodeURIComponent(customerId));
    userId = foundCustomer?.external_id || null;
  }
  if (!userId && customer && typeof customer === 'object' && customer.email) {
    const lookup = await supa('/rest/v1/profiles?select=id&email=eq.' + encodeURIComponent(customer.email) + '&limit=1');
    if (!lookup.ok) throw new Error('Could not look up subscription customer: ' + await lookup.text());
    userId = (await lookup.json())[0]?.id || null;
  }
  return userId;
}

async function syncCreemSubscriptionProfile(userId, plan, subscriptionId) {
  const isTest = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
  const updateBody = isTest
    ? { plan_test: plan, creem_subscription_id_test: subscriptionId }
    : { plan, creem_subscription_id: subscriptionId };
  const response = await supa(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify(updateBody)
  });
  if (!response.ok) throw new Error('Could not sync subscription details to profile: ' + await response.text());
}

function creemPendingReplacementField() {
  return (process.env.CREEM_API_KEY || '').startsWith('creem_test_')
    ? 'creem_pending_replacement_test'
    : 'creem_pending_replacement';
}

async function savePendingReplacement(userId, pending) {
  const field = creemPendingReplacementField();
  const response = await supa(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ [field]: pending || null })
  });
  if (!response.ok) throw new Error('Could not save the pending CREEM plan replacement: ' + await response.text());
}

async function getProfileByCreemCustomer(customerId) {
  const isTest = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
  const customerField = isTest ? 'creem_customer_id_test' : 'creem_customer_id';
  const query = `/rest/v1/profiles?select=id,email,creem_customer_id,creem_credit_account_id,creem_customer_id_test,creem_credit_account_id_test,creem_pending_replacement,creem_pending_replacement_test&${customerField}=eq.${encodeURIComponent(customerId)}&limit=1`;
  const response = await supa(query);
  if (!response.ok) throw new Error('Could not find the CREEM customer profile: ' + await response.text());
  return (await response.json())[0] || null;
}

async function finalizeCreemPlanReplacement(userId) {
  const profile = await getProfile(userId);
  if (!profile) throw new Error('Profile missing while finalizing CREEM plan replacement.');
  const field = creemPendingReplacementField();
  const pending = profile[field];
  if (!pending || !pending.requestId || !pending.newSubscriptionId) return false;

  const products = creemProducts();
  const expectedProductId = products[pending.targetPlan];
  if (!expectedProductId || !pending.oldSubscriptionId) throw new Error('Pending plan replacement is missing required subscription details.');

  const isTest = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
  const customerField = isTest ? 'creem_customer_id_test' : 'creem_customer_id';
  const customerId = profile[customerField];
  if (!customerId) throw new Error('CREEM customer is missing while finalizing plan replacement.');

  // Confirm the paid replacement subscription belongs to this customer and is for the chosen product.
  const newSubscription = await creemRequest('/v1/subscriptions?subscription_id=' + encodeURIComponent(pending.newSubscriptionId));
  const newCustomerId = getProductId(newSubscription.customer);
  const newProductId = getSubscriptionPlanId(newSubscription);
  if (newCustomerId && newCustomerId !== customerId) throw new Error('The new subscription customer does not match this BOSONBAY account.');
  if (newProductId !== expectedProductId) throw new Error('The new subscription product does not match the pending plan replacement.');
  if (String(newSubscription.status || '').toLowerCase() !== 'active') throw new Error('The new subscription is not active after successful payment.');

  // Verify the old subscription belongs to the same customer and is one of our configured plans.
  const oldSubscription = await creemRequest('/v1/subscriptions?subscription_id=' + encodeURIComponent(pending.oldSubscriptionId));
  const oldCustomerId = getProductId(oldSubscription.customer);
  const oldProductId = getSubscriptionPlanId(oldSubscription);
  const validProductIds = new Set(Object.values(products).filter(Boolean));
  if (oldCustomerId && oldCustomerId !== customerId) throw new Error('The old subscription belongs to a different CREEM customer.');
  if (!validProductIds.has(oldProductId)) throw new Error('The old subscription is not a recognized BOSONBAY plan.');

  // A subscription.paid event is Creem's confirmation that the new subscription payment succeeded.
  // Creem's product feature delivers the matching credits automatically; do not make a
  // second credits.granted webhook a prerequisite for replacing the old subscription.
  if (!isCreemSubscriptionEnded(oldSubscription)) {
    try {
      const cancelResult = await creemRequest(`/v1/subscriptions/${encodeURIComponent(pending.oldSubscriptionId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ mode: 'immediate' })
      });
      if (!isCreemSubscriptionEnded(cancelResult)) {
        const refreshedOld = await creemRequest('/v1/subscriptions?subscription_id=' + encodeURIComponent(pending.oldSubscriptionId));
        if (!isCreemSubscriptionEnded(refreshedOld)) {
          throw new Error('CREEM has not yet confirmed that the old subscription was cancelled immediately. A webhook retry will check again.');
        }
      }
    } catch (cancelError) {
      // Webhooks may be delivered more than once. Treat a concurrent successful cancel as success.
      const refreshedOld = await creemRequest('/v1/subscriptions?subscription_id=' + encodeURIComponent(pending.oldSubscriptionId));
      if (!isCreemSubscriptionEnded(refreshedOld)) throw cancelError;
    }
  }

  await syncCreemSubscriptionProfile(userId, pending.targetPlan, pending.newSubscriptionId);

  // Clear only the operation we just completed; do not erase a newer replacement request.
  const latest = await getProfile(userId);
  if (latest?.[field]?.requestId === pending.requestId) {
    await savePendingReplacement(userId, null);
  }
  console.log('CREEM plan replacement completed:', userId, pending.oldSubscriptionId, '->', pending.newSubscriptionId);
  return true;
}

function replacementSubscriptionMatchesPending(subscription, pending, customerId) {
  if (!subscription?.id || subscription.id === pending.oldSubscriptionId) return false;
  const products = creemProducts();
  if (getSubscriptionPlanId(subscription) !== products[pending.targetPlan]) return false;

  const subscriptionCustomerId = getProductId(subscription.customer);
  if (subscriptionCustomerId && subscriptionCustomerId !== customerId) return false;

  const metadata = subscription.metadata || {};
  const hasRequestMarker = Boolean(metadata.bosonbay_upgrade_request_id);
  const hasOldSubscriptionMarker = Boolean(metadata.replaces_subscription_id);
  if (hasRequestMarker && metadata.bosonbay_upgrade_request_id !== pending.requestId) return false;
  if (hasOldSubscriptionMarker && String(metadata.replaces_subscription_id) !== String(pending.oldSubscriptionId)) return false;
  if (hasRequestMarker || hasOldSubscriptionMarker) return true;

  // Some Creem subscription payloads may omit checkout metadata. In that case,
  // accept only a newly-created target-plan subscription for this same customer.
  // Allow a 10-minute timestamp tolerance because provider timestamps may be
  // rounded to whole seconds while the pending record stores milliseconds.
  const createdAt = Date.parse(subscription.created_at || '');
  const requestedAt = Date.parse(pending.createdAt || '');
  return Number.isFinite(createdAt)
    && Number.isFinite(requestedAt)
    && createdAt >= requestedAt - 10 * 60 * 1000
    && createdAt <= Date.now() + 5 * 60 * 1000;
}

async function recordReplacementSubscriptionPaid(userId, subscription, plan) {
  const profile = await getProfile(userId);
  const field = creemPendingReplacementField();
  const pending = profile?.[field];
  if (!pending || plan !== pending.targetPlan) return false;

  const isTest = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
  const customerField = isTest ? 'creem_customer_id_test' : 'creem_customer_id';
  const customerId = profile[customerField];
  if (!customerId || !replacementSubscriptionMatchesPending(subscription, pending, customerId)) return false;

  pending.newSubscriptionId = subscription.id;
  pending.subscriptionPaidAt = new Date().toISOString();
  await savePendingReplacement(userId, pending);
  await finalizeCreemPlanReplacement(userId);
  return true;
}

async function reconcilePendingReplacementFromCreem(userId, customerId, subscriptions) {
  const profile = await getProfile(userId);
  const field = creemPendingReplacementField();
  const pending = profile?.[field];
  if (!pending?.requestId || !pending?.oldSubscriptionId || !pending?.targetPlan) return false;

  const oldSubscription = subscriptions.find(item => item.id === pending.oldSubscriptionId)
    || await creemRequest('/v1/subscriptions?subscription_id=' + encodeURIComponent(pending.oldSubscriptionId));
  const oldIsEnded = isCreemSubscriptionEnded(oldSubscription);

  const candidate = subscriptions.find(subscription =>
    String(subscription.status || '').toLowerCase() === 'active'
    && replacementSubscriptionMatchesPending(subscription, pending, customerId)
  );

  // If the old plan was manually cancelled after a successful upgrade, simply
  // finalize the new active plan and clear the stale pending record.
  if (oldIsEnded && !candidate) {
    const currentActive = subscriptions.filter(subscription =>
      String(subscription.status || '').toLowerCase() === 'active'
      && getSubscriptionPlanId(subscription) === creemProducts()[pending.targetPlan]
    );
    if (currentActive.length === 1) {
      await syncCreemSubscriptionProfile(userId, pending.targetPlan, currentActive[0].id);
      const latest = await getProfile(userId);
      if (latest?.[field]?.requestId === pending.requestId) await savePendingReplacement(userId, null);
      console.log('CREEM replacement state reconciled after old subscription was already cancelled:', userId);
      return true;
    }
    return false;
  }

  if (!candidate) return false;

  // The new subscription is active at Creem, which confirms its first payment
  // completed. This endpoint is also called when the app loads the wallet, so it
  // can finish safely if a webhook was delayed or never delivered.
  pending.newSubscriptionId = candidate.id;
  pending.subscriptionPaidAt = pending.subscriptionPaidAt || new Date().toISOString();
  await savePendingReplacement(userId, pending);
  return await finalizeCreemPlanReplacement(userId);
}

async function recordReplacementCreditGrant(grant) {
  const customerId = grant?.customer_id;
  if (!customerId) return false;
  const profile = await getProfileByCreemCustomer(customerId);
  if (!profile) return false;
  const field = creemPendingReplacementField();
  const pending = profile[field];
  if (!pending) return false;

  const isTest = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
  const accountField = isTest ? 'creem_credit_account_id_test' : 'creem_credit_account_id';
  if (grant.account_id !== profile[accountField]) return false;
  if (String(grant.unit_label || '').toLowerCase() !== 'credits') return false;
  if (Number(grant.amount_minor_units) !== Number(pending.expectedCredits)) return false;

  const grantTime = Date.parse(grant.occurred_at || '');
  const requestTime = Date.parse(pending.createdAt || '');
  if (Number.isFinite(grantTime) && Number.isFinite(requestTime) && grantTime < requestTime) return false;

  if (pending.creditsGranted !== true) {
    pending.creditsGranted = true;
    pending.creditGrantId = grant.id || null;
    pending.creditGrantedAt = grant.occurred_at || new Date().toISOString();
    await savePendingReplacement(profile.id, pending);
  }
  // Retry finalization on duplicate credits.granted deliveries if a prior cancellation call failed.
  await finalizeCreemPlanReplacement(profile.id);
  return true;
}

async function getUser(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const response = await fetch(process.env.SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: auth }
  });
  if (!response.ok) return null;
  return response.json();
}

// Webhook: CREEM automatically grants product credits. Never grant purchase credits here.
app.post('/webhooks/creem', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    const secret = process.env.CREEM_WEBHOOK_SECRET || '';
    if (!secret) throw new Error('CREEM_WEBHOOK_SECRET is missing');
    const expected = crypto.createHmac('sha256', secret).update(req.body).digest('hex');
    const received = String(req.headers['creem-signature'] || '');
    if (received.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
      throw new Error('signature does not match');
    }
    event = JSON.parse(req.body.toString());
  } catch (error) {
    console.error('CREEM webhook signature failed:', error.message);
    return res.status(400).send('Invalid signature');
  }

  try {
    console.log('CREEM webhook:', event.eventType);
    const isTest = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
    const isSubscriptionPaid = event.eventType === 'subscription.paid';
    const isSubscriptionActive = event.eventType === 'subscription.active';
    const isSubscriptionUpdate = event.eventType === 'subscription.update';
    const isCheckoutCompleted = event.eventType === 'checkout.completed';
    const isCreditsGranted = event.eventType === 'credits.granted';

    if (isCreditsGranted) {
      // Creem has already added the product credits. Plan replacement is finalized
      // by subscription.paid or by the authenticated /api/credits reconciliation.
      console.log('CREEM credits granted event received.');
      return res.status(200).send('credit grant acknowledged');
    }

    // Legacy scheduled subscription.update events are acknowledged only. The new
    // replacement-checkout flow finalizes on subscription.paid. The authenticated
    // /api/credits route can also reconcile from Creem's current subscription state.
    if (isSubscriptionUpdate) {
      return res.status(200).send('subscription update acknowledged; active plan remains until paid renewal');
    }

    // subscription.active is also emitted after the first payment is collected.
    // Handle it as a second trigger for replacement finalization in case the
    // subscription.paid webhook is delayed or not selected in the Creem webhook.
    // Referral/payment bookkeeping remains exclusive to subscription.paid below.
    if (isSubscriptionPaid || isSubscriptionActive) {
      const subscription = event.object || {};
      const productId = getSubscriptionPlanId(subscription);
      const plan = Object.keys(creemProducts()).find(name => productId && creemProducts()[name] === productId);
      const userId = await resolveSubscriptionUserId(subscription);
      if (!userId) throw new Error('Could not match subscription event to a BOSONBAY user.');
      const isReplacementPayment = plan
        ? await recordReplacementSubscriptionPaid(userId, subscription, plan)
        : false;
      if (plan && !isReplacementPayment) {
        const profile = await getProfile(userId);
        const pending = profile?.[creemPendingReplacementField()];
        // Do not let an old-plan renewal overwrite the profile while a replacement is pending.
        // Any other paid subscription during that pending operation must match the replacement
        // metadata; otherwise fail closed and let CREEM retry rather than silently creating a
        // second active subscription in the app's records.
        if (pending && subscription.id !== pending.oldSubscriptionId) {
          throw new Error('A paid subscription arrived during a pending plan replacement but could not be matched to that replacement request.');
        }
        if (!pending) await syncCreemSubscriptionProfile(userId, plan, subscription.id);
      }

      // Test Mode only updates isolated test-plan fields. It never touches live plans,
      // live payment records, or referral rewards in the shared Supabase project.
      if (isTest) return res.status(200).send(isReplacementPayment ? 'test plan replacement processed' : 'test subscription synced');
      if (isSubscriptionActive && !isSubscriptionPaid) {
        return res.status(200).send(isReplacementPayment ? 'plan replacement processed from subscription.active' : 'subscription active acknowledged');
      }

      const paymentId = subscription.last_transaction_id || subscription.last_transaction?.id || event.id;
      if (paymentId) await recordCreemPaidCustomer(userId, paymentId);
      if (paymentId) {
        try { await rewardCreemReferrer(userId, paymentId); }
        catch (error) { console.error('Referral reward could not be completed; webhook retry may retry it:', error.message); }
      }
      return res.status(200).send('ok');
    }

    if (isTest) {
      console.log('CREEM Test Mode event acknowledged without live billing side effects:', event.eventType);
      return res.status(200).send('test event acknowledged');
    }

    if (!isCheckoutCompleted) return res.status(200).send('ignored');
    const checkout = event.object || {};
    if (checkout.status !== 'completed') return res.status(200).send('ignored');
    if (checkout?.order?.status && checkout.order.status !== 'paid') return res.status(200).send('ignored');
    const productId = getProductId(checkout.product);
    const plan = Object.keys(creemProducts()).find(name => productId && creemProducts()[name] === productId);
    const customer = checkout.customer;
    let userId = checkout.metadata?.user_id || checkout.metadata?.userId || customer?.external_id || null;
    if (!userId && getProductId(customer)) {
      const foundCustomer = await creemRequest('/v1/customers?customer_id=' + encodeURIComponent(getProductId(customer)));
      userId = foundCustomer?.external_id || null;
    }
    if (!userId && customer?.email) {
      const lookup = await supa('/rest/v1/profiles?select=id&email=eq.' + encodeURIComponent(customer.email) + '&limit=1');
      if (!lookup.ok) throw new Error('Could not look up checkout customer: ' + await lookup.text());
      userId = (await lookup.json())[0]?.id || null;
    }
    if (!userId) throw new Error('Could not match checkout to a Supabase user.');
    const paymentId = checkout.order?.transaction || checkout.order?.id || checkout.id || event.id;
    if (paymentId) await recordCreemPaidCustomer(userId, paymentId);
    if (paymentId) {
      try { await rewardCreemReferrer(userId, paymentId); }
      catch (error) { console.error('Referral reward could not be completed; webhook retry may retry it:', error.message); }
    }
    return res.status(200).send('ok');
  } catch (error) {
    console.error('CREEM webhook processing error:', error.message);
    return res.status(500).send('Webhook processing failed; please retry');
  }
});

app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// The browser reads the authoritative CREEM wallet balance through this endpoint.
app.get('/api/credits', async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Please log in' });

    const wallet = await ensureCreemWallet(user);
    const credits = await readCreemBalance(wallet.accountId);

    // The profile plan can lag behind a scheduled Creem plan change because
    // subscription.update is intentionally not treated as a paid renewal.
    // Resolve the current plan from Creem's subscription record instead of
    // showing a stale cached value such as "free" in the account header.
    let plan = wallet.plan || 'free';
    let planSource = 'profile-fallback';
    try {
      let subscriptions = await listCustomerPlanSubscriptions(wallet.customerId);

      // Automatically finish a paid replacement from Creem's live subscription records
      // when the signed-in customer opens/refreshes BOSONBAY, even if a webhook was missed.
      // This does not create a checkout or charge the customer again.
      try {
        const reconciled = await reconcilePendingReplacementFromCreem(user.id, wallet.customerId, subscriptions);
        if (reconciled) {
          subscriptions = await listCustomerPlanSubscriptions(wallet.customerId);
        }
      } catch (replacementError) {
        console.error('Could not reconcile pending CREEM plan replacement:', replacementError.message);
      }

      const runningSubscriptions = subscriptions.filter(subscription =>
        CREEM_RUNNING_SUBSCRIPTION_STATUSES.has(subscription.status)
      );

      if (runningSubscriptions.length === 1) {
        const currentSubscription = runningSubscriptions[0];
        const currentProductId = getSubscriptionPlanId(currentSubscription);
        const matchedPlan = Object.entries(creemProducts()).find(([, id]) => id && id === currentProductId);

        if (matchedPlan) {
          plan = matchedPlan[0];
          planSource = 'creem-subscription';

          // Keep the mode-specific cached profile field in sync as a convenience
          // for other screens. The Creem subscription remains the source of truth.
          try {
            await syncCreemSubscriptionProfile(user.id, plan, currentSubscription.id);
          } catch (syncError) {
            console.error('Could not refresh cached subscription plan:', syncError.message);
          }
        }
      } else if (runningSubscriptions.length > 1) {
        // Do not guess a plan if duplicate live subscriptions exist.
        console.error('Multiple active BOSONBAY subscriptions found for Creem customer:', wallet.customerId);
        planSource = 'multiple-subscriptions';
      }
    } catch (planError) {
      // Keep the wallet visible even if Creem's subscription listing is
      // temporarily unavailable; log this so the stale plan can be diagnosed.
      console.error('Could not resolve current Creem subscription plan:', planError.message);
    }

    res.json({ credits, plan, planSource });
  } catch (error) {
    console.error('Wallet balance error:', error.message);
    res.status(503).json({ error: 'Could not load your CREEM credit balance. Please refresh.' });
  }
});

function buildVideo(body) {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) throw new Error('A video prompt is required');
  if (prompt.length > 20000) throw new Error('Video prompt is too long');

  const duration = Number(body.duration) || 5;
  const requestedResolution = String(body.resolution || '720p').toLowerCase();
  const aspect = ['16:9','9:16','1:1'].includes(body.aspect) ? body.aspect : '16:9';
  const image = typeof body.image === 'string' && /^https:\/\//i.test(body.image) ? body.image : null;
  const credits = (rate, seconds) => Math.ceil(rate * seconds * 125 / 5) * 5;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)));
  const roundUp = (list, value) => list.find(s => s >= value) || list[list.length - 1];

  switch (body.model || 'kling45') {
    case 'kling45': {
      const seconds = clamp(duration, 3, 45);
      const resolution = requestedResolution === '480p' ? '480p' : '1080p';
      const cost = (resolution === '1080p' ? 50 : 15) * seconds;
      if (image) return { endpoint: 'kling/v4.5-preview/image-to-video', cost,
        input: { prompt, start_image_url: image, duration: seconds, resolution } };
      return { endpoint: 'kling/v4.5-preview/text-to-video', cost,
        input: { prompt, duration: seconds, resolution, aspect_ratio: aspect } };
    }
    case 'kling': {
      const seconds = roundUp([5,10], duration);
      if (image) return { endpoint: 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video', cost: credits(0.07, seconds),
        input: { prompt, image_url: image, duration: String(seconds) } };
      return { endpoint: 'fal-ai/kling-video/v2.5-turbo/pro/text-to-video', cost: credits(0.07, seconds),
        input: { prompt, duration: String(seconds), aspect_ratio: aspect } };
    }
    case 'wan': {
      const seconds = roundUp([5,10,15], duration);
      const resolution = requestedResolution === '1080p' ? '1080p' : '720p';
      if (image) return { endpoint: 'wan/v2.6/image-to-video', cost: credits(resolution === '1080p' ? 0.15 : 0.10, seconds),
        input: { prompt, image_url: image, duration: seconds, resolution } };
      return { endpoint: 'wan/v2.6/text-to-video', cost: credits(resolution === '1080p' ? 0.15 : 0.10, seconds),
        input: { prompt, duration: seconds, resolution, aspect_ratio: aspect } };
    }
    case 'veo': {
      const seconds = roundUp([4,6,8], duration);
      const resolution = requestedResolution === '1080p' ? '1080p' : '720p';
      if (image) return { endpoint: 'fal-ai/veo3.1/fast/image-to-video', cost: credits(0.15, seconds),
        input: { prompt, image_url: image, duration: seconds + 's', resolution, aspect_ratio: aspect === '1:1' ? '16:9' : aspect, generate_audio: true } };
      return { endpoint: 'fal-ai/veo3.1/fast', cost: credits(0.15, seconds),
        input: { prompt, duration: seconds + 's', resolution, aspect_ratio: aspect === '1:1' ? '16:9' : aspect, generate_audio: true } };
    }
    case 'kling3':
    case 'kling3pro': {
      const pro = body.model === 'kling3pro';
      const seconds = clamp(duration, 3, 15);
      const endpointBase = pro ? 'fal-ai/kling-video/v3/pro' : 'fal-ai/kling-video/v3/standard';
      const rate = pro ? 0.168 : 0.126;
      const cost = credits(rate, seconds);
      const input = { prompt, duration: String(seconds), generate_audio: true };
      if (image) {
        input.start_image_url = image;
        return { endpoint: endpointBase + '/image-to-video', cost, input };
      }
      input.aspect_ratio = aspect;
      return { endpoint: endpointBase + '/text-to-video', cost, input };
    }
    case 'wan3': {
      const seconds = clamp(duration, 2, 30);
      const resolution = ['480p','720p','1080p'].includes(requestedResolution) ? requestedResolution : '720p';
      const rate = resolution === '1080p' ? 0.20 : resolution === '720p' ? 0.10 : 0.05;
      const input = { prompt, duration: seconds, resolution, aspect_ratio: aspect, audio: true };
      if (image) {
        input.start_image_url = image;
        return { endpoint: 'alibaba/wan-3.0/image-to-video', cost: credits(rate, seconds), input };
      }
      return { endpoint: 'alibaba/wan-3.0/text-to-video', cost: credits(rate, seconds), input };
    }
    case 'omni': {
      if (image) throw new Error('Gemini Omni Flash 1.2 is currently configured for text-to-video only. Remove the reference image or choose another model.');
      const seconds = clamp(duration, 3, 15);
      const resolution = requestedResolution === '360p' ? '360p' : requestedResolution === '1080p' ? '1080p' : '720p';
      const rate = resolution === '1080p' ? 0.1229 : resolution === '720p' ? 0.0819 : 0.0273;
      return { endpoint: 'google/gemini-omni-flash/v1.2/text-to-video', cost: credits(rate, seconds),
        input: { prompt, duration: seconds, resolution, aspect_ratio: aspect === '1:1' ? '16:9' : aspect } };
    }
    case 'pixverse7': {
      const seconds = clamp(duration, 3, 60);
      const resolution = ['480p','720p','1080p','2k'].includes(requestedResolution) ? requestedResolution : '720p';
      const rate = resolution === '2k' ? 0.2664 : resolution === '1080p' ? 0.14208 : resolution === '720p' ? 0.07104 : 0.03552;
      const cost = credits(rate, seconds);
      if (image) return { endpoint: 'pixverse/v7/image-to-video', cost,
        input: { prompt, image_url: image, duration: seconds, resolution, generate_audio_switch: true } };
      return { endpoint: 'pixverse/v7/text-to-video', cost,
        input: { prompt, duration: seconds, resolution, aspect_ratio: aspect, generate_audio_switch: true } };
    }
    default:
      throw new Error('Unsupported video model: ' + String(body.model));
  }
}

// Creates a CREEM checkout linked to the authenticated user and their generation wallet.
app.post('/api/checkout', async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Please log in' });

    const { plan, units } = req.body || {};
    const products = creemProducts();
    const productId = Object.hasOwn(products, plan) ? products[plan] : null;
    if (!productId) return res.status(400).json({ error: 'Unknown plan' });
    if (plan === 'custom' && (!Number.isInteger(units) || units < 10 || units > 100)) {
      return res.status(400).json({ error: 'Custom plans must be between 10 and 100 units.' });
    }
    // Custom's quantity-based Customer Credits delivery has not been configured
    // and verified yet. Block it rather than sell a subscription that may not
    // deliver the correct number of credits.
    if (plan === 'custom') {
      return res.status(409).json({
        error: 'Custom subscriptions are temporarily unavailable while quantity-based credit delivery is being configured. Please choose Pro, Pro Max, or Ultra.'
      });
    }

    const targetUnits = 1;
    const wallet = await ensureCreemWallet(user);
    const subscriptions = await listCustomerPlanSubscriptions(wallet.customerId);
    const runningSubscriptions = subscriptions.filter(subscription =>
      CREEM_RUNNING_SUBSCRIPTION_STATUSES.has(subscription.status)
    );
    const incompleteSubscriptions = subscriptions.filter(subscription => subscription.status === 'incomplete');

    if (runningSubscriptions.length > 1) {
      return res.status(409).json({
        error: 'This account has more than one active BOSONBAY subscription. Cancel the duplicate subscriptions in Creem first; no new subscription was created.'
      });
    }
    if (incompleteSubscriptions.length) {
      return res.status(409).json({
        error: 'A BOSONBAY checkout is already pending for this account. Complete or abandon that checkout before starting another one.'
      });
    }

    if (runningSubscriptions.length === 1) {
      const current = runningSubscriptions[0];
      if (!['active', 'trialing'].includes(current.status)) {
        return res.status(409).json({
          error: `Your existing subscription is ${current.status}. Resolve it in your Creem customer portal before changing plans.`
        });
      }

      // Retrieve the current subscription and identify its BOSONBAY product safely.
      const subscription = await creemRequest('/v1/subscriptions?subscription_id=' + encodeURIComponent(current.id));
      const currentProductId = getSubscriptionPlanId(subscription);
      const currentPlan = Object.keys(products).find(name => products[name] === currentProductId);
      if (!currentPlan) {
        return res.status(409).json({
          error: 'Your current BOSONBAY plan could not be identified safely. No subscription changes were made.'
        });
      }

      if (currentProductId === productId) {
        return res.json({
          updated: false,
          unchanged: true,
          message: `Your account is already subscribed to ${plan === 'promax' ? 'Pro Max' : plan[0].toUpperCase() + plan.slice(1)}.`
        });
      }

      const pendingField = creemPendingReplacementField();
      const profile = await getProfile(user.id);
      const existingPending = profile?.[pendingField] || null;
      if (existingPending) {
        // Never discard a pending replacement automatically: its checkout may still be paid,
        // or a successful payment may be waiting for a webhook retry.
        return res.status(409).json({
          error: 'A plan change is already being processed for this account. Complete the pending checkout, or contact BOSONBAY support if you abandoned it.'
        });
      }

      const requestId = `bosonbay_replace_${user.id}_${crypto.randomUUID()}`;
      const pendingReplacement = {
        requestId,
        oldSubscriptionId: current.id,
        oldPlan: currentPlan,
        targetPlan: plan,
        expectedCredits: PLANS[plan].credits,
        createdAt: new Date().toISOString(),
        newSubscriptionId: null,
        creditsGranted: false,
        creditGrantId: null
      };
      await savePendingReplacement(user.id, pendingReplacement);

      const replacementCheckoutBody = {
        product_id: productId,
        customer: { id: wallet.customerId },
        success_url: (process.env.APP_URL || 'https://www.bosonbay.site').replace(/\/+$/, '') + '/index.html',
        request_id: requestId,
        metadata: {
          user_id: user.id,
          plan,
          bosonbay_upgrade_request_id: requestId,
          replaces_subscription_id: current.id
        }
      };

      let replacementCheckout;
      try {
        replacementCheckout = await creemRequest('/v1/checkouts', {
          method: 'POST',
          body: JSON.stringify(replacementCheckoutBody)
        });
      } catch (checkoutError) {
        // A network/5xx failure may occur after CREEM created the checkout. Keep the
        // pending marker in that ambiguous case so a late payment cannot leave two plans.
        if (checkoutError instanceof CreemApiError && checkoutError.status >= 400 && checkoutError.status < 500) {
          await savePendingReplacement(user.id, null);
        } else {
          console.error('Replacement checkout outcome is uncertain; pending marker retained for safety:', requestId);
        }
        throw checkoutError;
      }
      if (!replacementCheckout.checkout_url) {
        console.error('CREEM replacement checkout response missing checkout_url; pending marker retained:', replacementCheckout);
        return res.status(502).json({ error: 'CREEM did not return a checkout URL. The pending plan change has been retained for safety; contact support before trying again.' });
      }

      const targetPlanLabel = plan === 'promax' ? 'Pro Max' : plan[0].toUpperCase() + plan.slice(1);
      return res.json({
        url: replacementCheckout.checkout_url,
        created: true,
        replacement: true,
        message: `Complete payment for ${targetPlanLabel}. After Creem confirms the new subscription payment, your old subscription will be cancelled immediately. Your unused credits will carry over.`
      });
    }

    // No current BOSONBAY subscription: create the first checkout.
    const body = {
      product_id: productId,
      customer: { id: wallet.customerId },
      success_url: (process.env.APP_URL || 'https://www.bosonbay.site').replace(/\/+$/, '') + '/index.html',
      request_id: `bosonbay_${user.id}_${crypto.randomUUID()}`,
      metadata: { user_id: user.id, plan }
    };
    if (plan === 'custom') body.units = targetUnits;

    const checkout = await creemRequest('/v1/checkouts', {
      method: 'POST',
      body: JSON.stringify(body)
    });
    if (!checkout.checkout_url) {
      console.error('CREEM checkout response missing checkout_url:', checkout);
      return res.status(502).json({ error: 'Checkout failed' });
    }
    return res.json({ url: checkout.checkout_url, created: true });
  } catch (error) {
    console.error('Checkout/subscription change error:', error.message);
    const status = error instanceof CreemApiError && error.status >= 400 && error.status < 500 ? 502 : 500;
    const isTestMode = (process.env.CREEM_API_KEY || '').startsWith('creem_test_');
    // Give useful Creem error details to the authenticated tester in Preview.
    // Keep Production responses generic so provider internals are not exposed.
    const message = isTestMode
      ? `Test checkout/subscription error: ${error.message}`
      : 'Could not start or update your subscription. Please try again.';
    res.status(status).json({ error: message });
  }
});

// Remembers who invited a new user. The reward is paid once after their first successful purchase.
app.post('/referral', async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).send('Please log in');
    const referrer = String(req.body?.referrer || '').toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(referrer)) return res.status(400).send('Bad invite link');
    if (referrer === user.id) return res.status(400).send('You cannot invite yourself');
    if (!(Date.now() - Date.parse(user.created_at) < 7 * 24 * 60 * 60 * 1000)) return res.status(400).send('Invites are for new accounts');

    const profile = await getProfile(user.id);
    if (profile?.plan && profile.plan !== 'free') return res.status(400).send('Already a customer');
    const paid = await supa('/rest/v1/payments?select=payment_id&limit=1&user_id=eq.' + encodeURIComponent(user.id));
    if (!paid.ok) throw new Error(await paid.text());
    if ((await paid.json()).length) return res.status(400).send('Already a customer');
    const creemPaid = await supa('/rest/v1/creem_paid_customers?select=user_id&limit=1&user_id=eq.' + encodeURIComponent(user.id));
    if (!creemPaid.ok) throw new Error(await creemPaid.text());
    if ((await creemPaid.json()).length) return res.status(400).send('Already a customer');

    const insert = await supa('/rest/v1/referrals', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ referred_id: user.id, referrer_id: referrer })
    });
    if (insert.status === 409) return res.status(200).send('already recorded');
    if (!insert.ok) throw new Error(await insert.text());
    res.status(200).send('ok');
  } catch (error) {
    console.error('Referral error:', error.message);
    res.status(500).send('Try again later');
  }
});

const IMAGE_QUALITY_COSTS = {
  zimage: { standard: 1 },
  flux: { standard: 2 },
  seedream: { standard: 6, '4K': 6 },
  nano2: { '0.5K': 7, '1K': 8, '2K': 12, '4K': 16 },
  nano3: { '1K': 15, '2K': 23, '4K': 45, '8K': 100 }
};

async function makeImage(modelName, prompt, width, height, quality) {
  const model = IMAGE_MODELS[modelName];
  if (modelName === 'zimage') {
    const url = 'https://gen.pollinations.ai/image/' + encodeURIComponent(prompt) + '?model=zimage&width=' + width +
      '&height=' + height + '&seed=' + Math.floor(Math.random() * 1000000) + '&nologo=true';
    return fetch(url, { headers: { Authorization: 'Bearer ' + process.env.POLLINATIONS_KEY } });
  }
  const shape = width > height ? 'wide' : width < height ? 'tall' : 'square';
  let input;
  if (modelName.startsWith('nano')) {
    input = {
      prompt,
      aspect_ratio: { wide: '16:9', tall: '9:16', square: '1:1' }[shape],
      resolution: quality,
      output_format: 'jpeg',
      safety_tolerance: '1'
    };
  } else if (modelName === 'seedream') {
    input = {
      prompt,
      image_size: quality === '4K' ? 'auto_4K' : 'auto_2K',
      enable_safety_checker: true
    };
  } else {
    input = {
      prompt,
      image_size: { wide: 'landscape_16_9', tall: 'portrait_16_9', square: 'square_hd' }[shape],
      enable_safety_checker: true
    };
  }
  const result = await fal.subscribe(model.endpoint, { input });
  if (result.data?.has_nsfw_concepts?.[0]) throw new Error('That prompt was blocked by the safety filter.');
  const imageUrl = result.data?.images?.[0]?.url;
  if (!imageUrl) throw new Error('No image was returned');
  return fetch(imageUrl);
}

app.get('/nano', async (req, res) => {
  let charge = null;
  try {
    const modelName = String(req.query.model || 'zimage');
    if (!Object.hasOwn(IMAGE_MODELS, modelName)) return res.status(400).send('Unknown image model');
    const prompt = String(req.query.prompt || '').trim();
    if (!prompt || prompt.length > 4000) return res.status(400).send('Please enter a shorter prompt');
    const quality = String(req.query.quality || (modelName.startsWith('nano') ? '1K' : 'standard'));
    const qualityCost = IMAGE_QUALITY_COSTS[modelName]?.[quality];
    if (qualityCost === undefined) return res.status(400).send('That quality is not supported by this image model');
    const size = req.query.width + 'x' + req.query.height;
    const [width, height] = (['1024x1024', '1024x576', '576x1024'].includes(size) ? size : '1024x1024').split('x').map(Number);

    charge = await chargeCreem(req, res, prompt, qualityCost, `image:${modelName}:${quality}`);
    if (!charge) return;
    console.log('Image', modelName, quality, size, 'charged', charge.cost, charge.user.email);
    const response = await makeImage(modelName, prompt, width, height, quality);
    if (!response.ok) throw new Error('Image service error ' + response.status);
    const buffer = Buffer.from(await response.arrayBuffer());
    res.set('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    res.send(buffer);
  } catch (error) {
    console.error('Image error:', error.message, error.body || '');
    if (charge) {
      const reversed = await reverseCreemCharge(charge);
      if (reversed) await refreshChargeBalance(res, charge);
      else console.error('Image debit needs manual reconciliation:', charge.generationId, charge.debitId);
    }
    if (!res.headersSent) res.status(error.status || 500).send(
      error.status ? error.message : 'Image failed. ' + error.message
    );
  }
});

app.post('/ai-edit', async (req, res) => {
  let charge = null;
  try {
    const { image, prompt } = req.body || {};
    if (typeof image !== 'string' || !image.startsWith('data:image/') || !image.includes(',') || !String(prompt || '').trim()) {
      return res.status(400).send('Add an image and describe the edit');
    }
    if (image.length > 22_000_000) return res.status(413).send('The uploaded image is too large.');
    const cleanPrompt = String(prompt).trim();
    if (cleanPrompt.length > 4000) return res.status(400).send('The edit prompt is too long.');

    charge = await chargeCreem(req, res, cleanPrompt, EDIT_COST, 'image-edit');
    if (!charge) return;
    console.log('AI Edit, charged', charge.cost, charge.user.email);
    const form = new FormData();
    const encoded = image.split(',')[1];
    form.append('image', new Blob([Buffer.from(encoded, 'base64')], { type: 'image/jpeg' }), 'image.jpg');
    form.append('prompt', cleanPrompt);
    form.append('model', 'kontext');
    form.append('size', '1024x1024');
    const response = await fetch('https://gen.pollinations.ai/v1/images/edits', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.POLLINATIONS_KEY },
      body: form
    });
    if (!response.ok) throw new Error('Edit service error ' + response.status);
    const type = response.headers.get('content-type') || '';
    if (type.includes('image')) return res.set('Content-Type', type).send(Buffer.from(await response.arrayBuffer()));
    const item = (await response.json()).data?.[0];
    if (item?.b64_json) return res.set('Content-Type', 'image/png').send(Buffer.from(item.b64_json, 'base64'));
    if (!item?.url) throw new Error('No image was returned');
    const output = await fetch(item.url);
    if (!output.ok) throw new Error('Could not download the edit');
    res.set('Content-Type', output.headers.get('content-type') || 'image/jpeg');
    res.send(Buffer.from(await output.arrayBuffer()));
  } catch (error) {
    console.error('Edit error:', error.message);
    if (charge) {
      const reversed = await reverseCreemCharge(charge);
      if (reversed) await refreshChargeBalance(res, charge);
      else console.error('Edit debit needs manual reconciliation:', charge.generationId, charge.debitId);
    }
    if (!res.headersSent) res.status(error.status || 500).send(error.status ? error.message : 'Edit failed. Your credits will be reconciled if the provider failed.');
  }
});

// Voice audition playback is served from local MP3 files in public/examples.
app.post('/voice-preview', (req, res) => {
  return res.status(410).json({ error: 'Voice previews are served as local MP3 files.' });
});

// Speech uses the same CREEM generation wallet. CREEM requires moderation_id on every debit
// from this wallet, so speech text is screened too, even though the image/video rule is broader.
app.post('/speech', async (req, res) => {
  let charge = null;
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Please enter text to convert to speech.' });
    if (text.length > 5000) return res.status(400).json({ error: 'ElevenLabs v4 supports up to 5,000 characters per request.' });
    const voiceId = typeof req.body?.voiceId === 'string' ? req.body.voiceId.trim() : '';
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(voiceId)) return res.status(400).json({ error: 'A valid ElevenLabs Voice ID is required for this speaker.' });
    const stability = Math.max(0, Math.min(1, Number(req.body?.stability ?? 0.5)));
    const similarity = Math.max(0, Math.min(1, Number(req.body?.similarity ?? 0.75)));
    const creditsToCharge = Math.max(MIN_SPEECH_CREDITS, Math.ceil((SPEECH_CREDITS_PER_1000 * text.length) / 1000));

    charge = await chargeCreem(req, res, text, creditsToCharge, 'speech');
    if (!charge) return;
    console.log('Speech', text.length + ' chars', 'voice', voiceId, 'charged', creditsToCharge, charge.user.email);
    const result = await fal.subscribe('elevenlabs/tts/eleven-v4', {
      input: {
        text,
        voice: voiceId,
        stability,
        similarity_boost: similarity,
        output_format: 'mp3_44100_128',
        apply_text_normalization: 'auto'
      }
    });
    const audioUrl = result.data?.audio?.url || result.data?.audio_url || result.data?.url;
    if (!audioUrl || !/^https:\/\//i.test(audioUrl)) throw new Error('ElevenLabs did not return a valid audio file.');
    res.json({ audioUrl, credits: charge.remaining, charged: creditsToCharge, characters: text.length, voiceId });
  } catch (error) {
    console.error('Fal speech error:', error?.message || error, error?.body || '');
    if (charge) {
      const reversed = await reverseCreemCharge(charge);
      if (!reversed) console.error('Speech debit needs manual reconciliation:', charge.generationId, charge.debitId);
      else await refreshChargeBalance(res, charge);
    }
    if (!res.headersSent) res.status(error.status || 500).json({ error: error?.message || 'Speech generation failed.' });
  }
});

app.post('/generate', async (req, res) => {
  let charge = null;
  try {
    const job = buildVideo(req.body || {});
    const prompt = String(req.body?.prompt || '').trim();
    charge = await chargeCreem(req, res, prompt, job.cost, `video:${req.body.model || 'kling45'}`);
    if (!charge) return;
    console.log('Video', req.body.model || 'kling45', req.body.duration + 's', req.body.resolution,
      req.body.image ? 'image-to-video' : 'text-to-video', 'charged', job.cost, charge.user.email);
    const result = await fal.subscribe(job.endpoint, { input: job.input });
    const videoUrl = result.data?.video?.url || result.data?.video_url || result.data?.url;
    if (!videoUrl) throw new Error('No video URL returned');
    let remaining = charge.remaining;
    if (remaining === null) {
      try { remaining = await readCreemBalance(charge.wallet.accountId); }
      catch (balanceError) { console.error('Video succeeded but balance refresh failed:', balanceError.message); }
    }
    res.json({ videoUrl, ...(remaining !== null ? { credits: remaining } : {}), charged: job.cost });
  } catch (error) {
    console.error('Fal video error:', error.message, error.body || '');
    if (charge) {
      const reversed = await reverseCreemCharge(charge);
      if (!reversed) console.error('Video debit needs manual reconciliation:', charge.generationId, charge.debitId);
      else await refreshChargeBalance(res, charge);
    }
    if (!res.headersSent) res.status(error.status || 500).json({ error: error.message || 'Video generation failed.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('BOSONBAY server listening on port ' + PORT));
export default app;