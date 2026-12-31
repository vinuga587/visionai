import 'dotenv/config';
import express from 'express';
import { fal } from '@fal-ai/client';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
fal.config({ credentials: process.env.FAL_KEY });

// Image prices in credits (100 credits = $1). Change them here AND in index.html.
const IMAGE_MODELS = {
  zimage:   { cost: 1 }, // Pollinations, about $0.004
  flux:     { cost: 2, endpoint: 'fal-ai/flux/schnell' }, // about $0.003 per megapixel
  seedream: { cost: 6, endpoint: 'fal-ai/bytedance/seedream/v4/text-to-image' }, // about $0.03
  nano3:    { cost: 15, endpoint: 'google/nano-banana-3' }, // about $0.04 to $0.07
  nano2:    { cost: 8, endpoint: 'fal-ai/nano-banana-2' } // about $0.08
};
const EDIT_COST = 5;
const REFERRAL_CREDITS = 50; // given to the inviter when an invited friend first pays
// Speech retail pricing: 15 credits per 1,000 billable characters.
// At 100 credits = $1, users pay $0.15 per 1,000 characters.
// Based on the supplied $0.08 provider cost, this leaves $0.07 gross contribution before fees/taxes.
const SPEECH_CREDITS_PER_1000 = 15;
const MIN_SPEECH_CREDITS = 15;
const PLANS = {
  pro: { plan: 'pro', credits: 1000 },
  promax: { plan: 'promax', credits: 3000 },
  ultra: { plan: 'ultra', credits: 7000 }
};
function creemProducts() {
  return {
    pro: process.env.CREEM_PRODUCT_PRO,
    promax: process.env.CREEM_PRODUCT_PROMAX,
    ultra: process.env.CREEM_PRODUCT_ULTRA,
    custom: process.env.CREEM_PRODUCT_CUSTOM
  };
}

async function supa(pathname, options = {}) {
  return fetch(process.env.SUPABASE_URL + pathname, {
    ...options,
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
}

// Creem calls this after every successful subscription payment (first one and renewals).
app.post('/webhooks/creem', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    const expected = crypto.createHmac('sha256', process.env.CREEM_WEBHOOK_SECRET).update(req.body).digest('hex');
    const received = String(req.headers['creem-signature'] || '');
    if (received.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
      throw new Error('signature does not match');
    }
    event = JSON.parse(req.body.toString());
  } catch (e) {
    console.error('Webhook signature failed:', e.message);
    return res.status(400).send('Invalid signature');
  }
  try {
    console.log('Creem webhook:', event.eventType);
    if (event.eventType !== 'subscription.paid') return res.status(200).send('ignored');
    const sub = event.object || {};
    const tx = sub.last_transaction || {};
    const paymentId = sub.last_transaction_id || tx.id;
    const productId = typeof sub.product === 'string' ? sub.product : sub.product?.id;

    // Credits come from the product that was paid for, never from anything the browser sent.
    const plan = Object.keys(creemProducts()).find(name => productId && creemProducts()[name] === productId);
    let credits = PLANS[plan]?.credits;
    if (plan === 'custom') {
      const units = Number(sub.items?.[0]?.units);
      if (Number.isInteger(units) && units >= 10 && units <= 100) credits = units * 1000;
    }
    // 1 cent = 1 credit on every plan, so never grant more than the price.
    if (!paymentId || !credits || !(tx.amount >= credits)) {
      console.error('Cannot match payment', paymentId, 'product', productId, 'amount', tx.amount);
      return res.status(500).send('unknown payment');
    }

    const email = sub.customer?.email;
    let userId = sub.metadata?.user_id;
    if (!userId && email) {
      const r = await supa('/rest/v1/profiles?select=id&email=eq.' + encodeURIComponent(email));
      if (!r.ok) throw new Error('user lookup failed: ' + await r.text());
      userId = (await r.json())?.[0]?.id;
    }
    if (!userId) { console.error('No user found for payment', paymentId); return res.status(500).send('no user'); }
    const granted = await rpc('grant_payment', { p_payment_id: paymentId, p_user: userId, p_email: email || null, p_plan: plan, p_credits: credits });
    if (!granted) { console.log('Duplicate payment, skipping', paymentId); return res.status(200).send('duplicate'); }
    console.log('Granted', credits, 'credits, plan', plan, 'to', email);
    // A referral problem must never affect the buyer's purchase.
    try { await rpc('reward_referrer', { p_referred: userId, p_credits: REFERRAL_CREDITS }); }
    catch (e) { console.error('Referral reward failed', paymentId, e.message); }
    res.status(200).send('ok');
  } catch (err) {
    console.error('Webhook error:', err.message);
    res.status(500).send('error, please retry');
  }
});

app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

function buildVideo(body) {
  const p = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!p) throw new Error('A video prompt is required');
  if (p.length > 20000) throw new Error('Video prompt is too long');

  const d = Number(body.duration) || 5;
  const requestedResolution = String(body.resolution || '720p').toLowerCase();
  const ar = ['16:9','9:16','1:1'].includes(body.aspect) ? body.aspect : '16:9';
  const img = typeof body.image === 'string' && /^https:\/\//i.test(body.image) ? body.image : null;
  const credits = (rate, secs) => Math.ceil(rate * secs * 125 / 5) * 5;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)));
  const roundUp = (list, value) => list.find(s => s >= value) || list[list.length - 1];

  switch (body.model || 'kling45') {
    case 'kling45': {
      const secs = clamp(d, 3, 45);
      const r = requestedResolution === '480p' ? '480p' : '1080p';
      const cost = (r === '1080p' ? 50 : 15) * secs;
      if (img) return { endpoint: 'kling/v4.5-preview/image-to-video', cost,
        input: { prompt: p, start_image_url: img, duration: secs, resolution: r } };
      return { endpoint: 'kling/v4.5-preview/text-to-video', cost,
        input: { prompt: p, duration: secs, resolution: r, aspect_ratio: ar } };
    }
    case 'kling': {
      const secs = roundUp([5,10], d);
      if (img) return { endpoint: 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video', cost: credits(0.07, secs),
        input: { prompt: p, image_url: img, duration: String(secs) } };
      return { endpoint: 'fal-ai/kling-video/v2.5-turbo/pro/text-to-video', cost: credits(0.07, secs),
        input: { prompt: p, duration: String(secs), aspect_ratio: ar } };
    }
    case 'wan': {
      const secs = roundUp([5,10,15], d);
      const r = requestedResolution === '1080p' ? '1080p' : '720p';
      if (img) return { endpoint: 'wan/v2.6/image-to-video', cost: credits(r === '1080p' ? 0.15 : 0.10, secs),
        input: { prompt: p, image_url: img, duration: secs, resolution: r } };
      return { endpoint: 'wan/v2.6/text-to-video', cost: credits(r === '1080p' ? 0.15 : 0.10, secs),
        input: { prompt: p, duration: secs, resolution: r, aspect_ratio: ar } };
    }
    case 'veo': {
      const secs = roundUp([4,6,8], d);
      const r = requestedResolution === '1080p' ? '1080p' : '720p';
      if (img) return { endpoint: 'fal-ai/veo3.1/fast/image-to-video', cost: credits(0.15, secs),
        input: { prompt: p, image_url: img, duration: secs + 's', resolution: r, aspect_ratio: ar === '1:1' ? '16:9' : ar, generate_audio: true } };
      return { endpoint: 'fal-ai/veo3.1/fast', cost: credits(0.15, secs),
        input: { prompt: p, duration: secs + 's', resolution: r, aspect_ratio: ar === '1:1' ? '16:9' : ar, generate_audio: true } };
    }
    case 'kling3':
    case 'kling3pro': {
      const pro = body.model === 'kling3pro';
      const secs = clamp(d, 3, 15);
      const endpointBase = pro ? 'fal-ai/kling-video/v3/pro' : 'fal-ai/kling-video/v3/standard';
      const rate = pro ? 0.168 : 0.126; // Native audio enabled.
      const cost = credits(rate, secs);
      const input = { prompt: p, duration: String(secs), generate_audio: true };
      if (img) {
        input.start_image_url = img;
        return { endpoint: endpointBase + '/image-to-video', cost, input };
      }
      input.aspect_ratio = ar;
      return { endpoint: endpointBase + '/text-to-video', cost, input };
    }
    case 'wan3': {
      const secs = clamp(d, 2, 30);
      const r = ['480p','720p','1080p'].includes(requestedResolution) ? requestedResolution : '720p';
      const rate = r === '1080p' ? 0.20 : r === '720p' ? 0.10 : 0.05;
      const input = { prompt: p, duration: secs, resolution: r, aspect_ratio: ar, audio: true };
      if (img) {
        input.start_image_url = img;
        return { endpoint: 'alibaba/wan-3.0/image-to-video', cost: credits(rate, secs), input };
      }
      return { endpoint: 'alibaba/wan-3.0/text-to-video', cost: credits(rate, secs), input };
    }
    case 'omni': {
      if (img) throw new Error('Gemini Omni Flash 1.2 is currently configured for text-to-video only. Remove the reference image or choose another model.');
      const secs = clamp(d, 3, 15);
      const r = requestedResolution === '360p' ? '360p' : requestedResolution === '1080p' ? '1080p' : '720p';
      const rate = r === '1080p' ? 0.1229 : r === '720p' ? 0.0819 : 0.0273;
      return { endpoint: 'google/gemini-omni-flash/v1.2/text-to-video', cost: credits(rate, secs),
        input: { prompt: p, duration: secs, resolution: r, aspect_ratio: ar === '1:1' ? '16:9' : ar } };
    }
    case 'pixverse7': {
      const secs = clamp(d, 3, 60);
      const r = ['480p','720p','1080p','2k'].includes(requestedResolution) ? requestedResolution : '720p';
      const rate = r === '2k' ? 0.2664 : r === '1080p' ? 0.14208 : r === '720p' ? 0.07104 : 0.03552;
      const cost = credits(rate, secs);
      if (img) return { endpoint: 'pixverse/v7/image-to-video', cost,
        input: { prompt: p, image_url: img, duration: secs, resolution: r, generate_audio_switch: true } };
      return { endpoint: 'pixverse/v7/text-to-video', cost,
        input: { prompt: p, duration: secs, resolution: r, aspect_ratio: ar, generate_audio_switch: true } };
    }
    default:
      throw new Error('Unsupported video model: ' + String(body.model));
  }
}

async function getUser(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: auth }
  });
  if (!r.ok) return null;
  return await r.json();
}

async function rpc(name, body) {
  const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(name + ' failed: ' + await r.text());
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

// Takes credits before generating. Returns { user, cost } or null (after replying).
async function chargeImage(req, res, cost) {
  const user = await getUser(req);
  if (!user) { res.status(401).send('Please log in'); return null; }
  const left = await rpc('spend_credits', { p_user: user.id, p_amount: cost });
  if (left === null) { res.status(402).send('Not enough credits. This costs ' + cost + (cost === 1 ? ' credit.' : ' credits.')); return null; }
  res.set('X-Credits-Left', String(left));
  return { user, cost };
}

async function refundCharge(charge) {
  try { await rpc('add_credits', { p_user: charge.user.id, p_amount: charge.cost }); }
  catch (e) { console.error('Image refund failed', charge.user.id, charge.cost, e.message); }
}

// Creates a Creem checkout for the logged-in user. Called by pricing.html.
app.post('/api/checkout', async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Please log in' });

    const { plan, units } = req.body || {};
    const products = creemProducts();
    const productId = Object.hasOwn(products, plan) ? products[plan] : null;
    if (!productId) return res.status(400).json({ error: 'Unknown plan' });

    const body = {
      product_id: productId,
      customer: { email: user.email },
      success_url: 'https://' + req.get('host') + '/index.html',
      metadata: { user_id: user.id, plan }
    };
    if (plan === 'custom') {
      if (!Number.isInteger(units) || units < 10 || units > 100) return res.status(400).json({ error: 'Invalid amount' });
      body.units = units;
    }

    const key = process.env.CREEM_API_KEY || '';
    const base = key.startsWith('creem_test_') ? 'https://test-api.creem.io' : 'https://api.creem.io';
    const r = await fetch(base + '/v1/checkouts', {
      method: 'POST',
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const checkout = await r.json();
    if (!r.ok || !checkout.checkout_url) {
      console.error('Creem error', r.status, checkout);
      return res.status(502).json({ error: 'Checkout failed' });
    }
    res.json({ url: checkout.checkout_url });
  } catch (err) {
    console.error('Checkout error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// Remembers who invited a new user. The reward is paid later, by the payment webhook.
app.post('/referral', async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).send('Please log in');
    const referrer = String(req.body?.referrer || '').toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(referrer)) return res.status(400).send('Bad invite link');
    if (referrer === user.id) return res.status(400).send('You cannot invite yourself');
    // Only new accounts count, so existing customers cannot be claimed.
    if (!(Date.now() - Date.parse(user.created_at) < 7 * 24 * 60 * 60 * 1000)) return res.status(400).send('Invites are for new accounts');
    const paid = await supa('/rest/v1/payments?select=payment_id&limit=1&user_id=eq.' + user.id);
    if (!paid.ok) throw new Error(await paid.text());
    if ((await paid.json()).length) return res.status(400).send('Already a customer');
    const ins = await supa('/rest/v1/referrals', { method: 'POST', body: JSON.stringify({ referred_id: user.id, referrer_id: referrer }) });
    if (ins.status === 409) return res.status(200).send('already recorded');
    if (!ins.ok) throw new Error(await ins.text());
    res.status(200).send('ok');
  } catch (err) {
    console.error('Referral error:', err.message);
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
    // Fixed aspect ratios and provider-supported quality tiers only.
    const size = req.query.width + 'x' + req.query.height;
    const [width, height] = (['1024x1024', '1024x576', '576x1024'].includes(size) ? size : '1024x1024').split('x').map(Number);
    charge = await chargeImage(req, res, qualityCost);
    if (!charge) return;
    console.log('Image', modelName, quality, size, 'charged', charge.cost, charge.user.email);
    const response = await makeImage(modelName, prompt, width, height, quality);
    if (!response.ok) throw new Error('Image service error ' + response.status);
    const buffer = Buffer.from(await response.arrayBuffer());
    res.set('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    res.send(buffer);
  } catch (err) {
    console.error('Image error:', err.message, err.body || '');
    if (charge) { await refundCharge(charge); res.removeHeader('X-Credits-Left'); }
    if (!res.headersSent) res.status(500).send('Image failed, your credits were returned. ' + err.message);
  }
});

app.post('/ai-edit', async (req, res) => {
  let charge = null;
  try {
    const { image, prompt } = req.body || {};
    if (typeof image !== 'string' || !image.includes(',') || !String(prompt || '').trim()) return res.status(400).send('Add an image and describe the edit');
    charge = await chargeImage(req, res, EDIT_COST);
    if (!charge) return;
    console.log('AI Edit, charged', charge.cost, charge.user.email);
    const form = new FormData();
    form.append('image', new Blob([Buffer.from(image.split(',')[1], 'base64')], { type: 'image/jpeg' }), 'image.jpg');
    form.append('prompt', prompt);
    form.append('model', 'kontext');
    form.append('size', '1024x1024');
    const response = await fetch('https://gen.pollinations.ai/v1/images/edits', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.POLLINATIONS_KEY },
      body: form
    });
    if (!response.ok) throw new Error('Edit service error ' + response.status);
    const type = response.headers.get('content-type') || '';
    if (type.includes('image')) { res.set('Content-Type', type); return res.send(Buffer.from(await response.arrayBuffer())); }
    const item = (await response.json()).data?.[0];
    if (item?.b64_json) { res.set('Content-Type', 'image/png'); return res.send(Buffer.from(item.b64_json, 'base64')); }
    if (!item?.url) throw new Error('No image was returned');
    const out = await fetch(item.url);
    if (!out.ok) throw new Error('Could not download the edit');
    res.set('Content-Type', out.headers.get('content-type') || 'image/jpeg');
    res.send(Buffer.from(await out.arrayBuffer()));
  } catch (err) {
    console.error('Edit error:', err.message);
    if (charge) { await refundCharge(charge); res.removeHeader('X-Credits-Left'); }
    if (!res.headersSent) res.status(500).send('Edit failed, your credits were returned.');
  }
});


// Voice audition playback is served from static files in public/examples.
// This endpoint intentionally never calls fal.ai, so previews are free for both
// BosonBay users and the platform owner.
app.post('/voice-preview', (req, res) => {
  return res.status(410).json({
    error: 'Voice previews are now served as local MP3 files. No API generation is needed.'
  });
});

// ElevenLabs v4 text-to-speech generation. Actual speech generation uses BosonBay credits.
app.post('/speech', async (req, res) => {
  let user = null;
  let charged = false;
  let creditsToCharge = 0;
  try {
    user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Please log in to generate speech.' });

    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Please enter text to convert to speech.' });
    if (text.length > 5000) return res.status(400).json({ error: 'ElevenLabs v4 supports up to 5,000 characters per request.' });

    const voiceId = typeof req.body?.voiceId === 'string' ? req.body.voiceId.trim() : '';
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(voiceId)) {
      return res.status(400).json({ error: 'A valid ElevenLabs Voice ID is required for this speaker.' });
    }

    const stability = Math.max(0, Math.min(1, Number(req.body?.stability ?? 0.5)));
    const similarity = Math.max(0, Math.min(1, Number(req.body?.similarity ?? 0.75)));

    // Charge at the same retail rate shown in the frontend: 15 credits per 1,000 characters.
    // Round up to whole credits, with a 15-credit minimum for very short scripts.
    creditsToCharge = Math.max(MIN_SPEECH_CREDITS, Math.ceil((SPEECH_CREDITS_PER_1000 * text.length) / 1000));
    const remaining = await rpc('spend_credits', {
      p_user: user.id,
      p_amount: creditsToCharge
    });
    if (remaining === null) {
      return res.status(402).json({ error: 'Not enough credits. This speech costs ' + creditsToCharge + ' credits.' });
    }
    charged = true;

    console.log('Speech eleven', text.length + ' chars', 'voice', voiceId, 'charged', creditsToCharge, 'remaining', remaining, user.email);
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
    if (!audioUrl || !/^https:\/\//i.test(audioUrl)) {
      throw new Error('ElevenLabs did not return a valid audio file.');
    }
    res.json({ audioUrl, credits: remaining, charged: creditsToCharge, characters: text.length, voiceId });
  } catch (err) {
    console.error('Fal speech error:', err?.message || err, err?.body || '');
    if (charged && user && creditsToCharge) {
      try {
        await rpc('add_credits', { p_user: user.id, p_amount: creditsToCharge });
        console.log('Speech credits refunded', user.email, creditsToCharge);
      } catch (refundError) {
        console.error('Speech refund failed:', refundError?.message || refundError);
      }
    }
    if (!res.headersSent) res.status(500).json({ error: err?.message || 'Speech generation failed.' });
  }
});

app.post('/generate', async (req, res) => {
  let user = null, charged = false, job = null;
  try {
    user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Please log in to generate video' });
    job = buildVideo(req.body);
    const remaining = await rpc('spend_credits', { p_user: user.id, p_amount: job.cost });
    if (remaining === null) return res.status(402).json({ error: 'Not enough credits. This video costs ' + job.cost + ' credits.' });
    charged = true;
    console.log('Video', req.body.model || 'kling45', req.body.duration + 's', req.body.resolution, req.body.image ? 'image-to-video' : 'text-to-video', 'charged', job.cost, 'remaining', remaining, user.email);
    const result = await fal.subscribe(job.endpoint, { input: job.input });
    const videoUrl = result.data.video?.url || result.data.video_url || result.data.url;
    if (!videoUrl) throw new Error('No video URL returned');
    res.json({ videoUrl: videoUrl, credits: remaining });
  } catch (err) {
    console.error('Fal error:', err.message, err.body || '');
    if (charged && user && job) {
      try { await rpc('add_credits', { p_user: user.id, p_amount: job.cost }); console.log('Refunded', user.email); }
      catch (e) { console.error('Refund failed', e.message); }
    }
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Open http://localhost:' + PORT));
export default app;
