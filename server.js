import 'dotenv/config';
import express from 'express';
import { fal } from '@fal-ai/client';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
fal.config({ credentials: process.env.FAL_KEY });

const DAILY_IMAGE_LIMIT = 10;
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
const CREEM_PRODUCTS = {
  'prod_2rJHzoJP7ezU7u6JvYLnkv': PLANS.pro,
  'prod_7Yiqs2VGisNEc4mdn8bWHb': PLANS.promax,
  'prod_2INjNlRS956I8EbXQHqTjg': PLANS.ultra,
  'prod_6RIWsUHUbBZtA9pQIZjY7n': { plan: 'custom', creditsPerUnit: 1000 }
};
const CREEM_API_BASE = process.env.CREEM_API_URL || 'https://api.creem.io';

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

// Create a Creem checkout only for the authenticated Supabase user.
app.post('/api/creem/checkout', express.json(), async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Please log in first.' });
    const plan = String(req.body?.plan || '').toLowerCase();
    const productIds = {
      pro: 'prod_2rJHzoJP7ezU7u6JvYLnkv',
      promax: 'prod_7Yiqs2VGisNEc4mdn8bWHb',
      ultra: 'prod_2INjNlRS956I8EbXQHqTjg',
      custom: 'prod_6RIWsUHUbBZtA9pQIZjY7n'
    };
    const productId = productIds[plan];
    if (!productId) return res.status(400).json({ error: 'Invalid plan.' });

    let units = 1;
    let credits = plan === 'pro' ? 1000 : plan === 'promax' ? 3000 : plan === 'ultra' ? 7000 : 0;
    if (plan === 'custom') {
      units = Number(req.body?.units);
      if (!Number.isInteger(units) || units < 10 || units > 100) {
        return res.status(400).json({ error: 'Custom plan must be between $100 and $1,000 in $10 steps.' });
      }
      credits = units * 1000;
    }
    if (!process.env.CREEM_API_KEY) return res.status(500).json({ error: 'Creem is not configured on the server.' });

    const checkoutResponse = await fetch(CREEM_API_BASE + '/v1/checkouts', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.CREEM_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        product_id: productId,
        units,
        customer: { email: user.email },
        success_url: 'https://visionai-vert.vercel.app/index.html?payment=success',
        metadata: { user_id: user.id, plan, credits: String(credits) }
      })
    });
    const checkout = await checkoutResponse.json().catch(() => ({}));
    if (!checkoutResponse.ok || !checkout.checkout_url) {
      console.error('Creem checkout creation failed:', checkout);
      return res.status(502).json({ error: 'Could not create checkout. Please try again.' });
    }
    return res.json({ checkout_url: checkout.checkout_url });
  } catch (err) {
    console.error('Creem checkout error:', err.message);
    return res.status(500).json({ error: 'Checkout could not be started.' });
  }
});

// Creem sends subscription.paid for the first charge and every monthly renewal.
// Verify the raw request body before reading or acting on the event.
app.post('/webhooks/creem', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const secret = process.env.CREEM_WEBHOOK_SECRET;
    const received = String(req.headers['creem-signature'] || '').trim();
    if (!secret || !received || !Buffer.isBuffer(req.body)) {
      return res.status(400).send('Missing webhook signature configuration');
    }
    const expected = crypto.createHmac('sha256', secret).update(req.body).digest('hex');
    const a = Buffer.from(received, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(400).send('Invalid signature');
    }

    const event = JSON.parse(req.body.toString('utf8'));
    console.log('Creem webhook:', event.eventType);
    if (event.eventType !== 'subscription.paid') return res.status(200).send('ignored');

    const subscription = event.object || {};
    const productId = typeof subscription.product === 'string'
      ? subscription.product
      : subscription.product?.id;
    const planInfo = CREEM_PRODUCTS[productId];
    if (!planInfo) {
      console.error('Unknown Creem product:', productId);
      return res.status(400).send('Unknown product');
    }

    const units = Number(subscription.items?.[0]?.units || 1);
    let credits = planInfo.credits;
    if (planInfo.plan === 'custom') {
      if (!Number.isInteger(units) || units < 10 || units > 100) {
        return res.status(400).send('Invalid custom units');
      }
      credits = units * planInfo.creditsPerUnit;
    }

    const paymentId = subscription.last_transaction_id || subscription.last_transaction?.id;
    const email = subscription.customer?.email || null;
    let userId = subscription.metadata?.user_id || subscription.metadata?.userId;
    if (!paymentId) return res.status(400).send('Missing transaction ID');
    if (!userId && email) {
      const lookup = await supa('/rest/v1/profiles?select=id&email=eq.' + encodeURIComponent(email));
      if (!lookup.ok) throw new Error('user lookup failed: ' + await lookup.text());
      const rows = await lookup.json();
      userId = rows?.[0]?.id;
    }
    if (!userId) {
      console.error('No VisionAI user found for Creem transaction', paymentId, email);
      return res.status(500).send('No matching user');
    }

    const granted = await rpc('grant_payment', {
      p_payment_id: paymentId,
      p_user: userId,
      p_email: email,
      p_plan: planInfo.plan,
      p_credits: credits
    });
    if (!granted) return res.status(200).send('duplicate');

    console.log('Granted', credits, 'credits for Creem plan', planInfo.plan, 'to', email);
    try { await rpc('reward_referrer', { p_referred: userId, p_credits: REFERRAL_CREDITS }); }
    catch (err) { console.error('Referral reward failed:', err.message); }
    return res.status(200).send('ok');
  } catch (err) {
    console.error('Creem webhook error:', err.message);
    return res.status(500).send('Webhook processing failed');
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

async function checkImageLimit(req, res) {
  const user = await getUser(req);
  if (!user) { res.status(401).send('Please log in'); return null; }
  const left = await rpc('use_daily_image', { p_user: user.id, p_limit: DAILY_IMAGE_LIMIT });
  if (left === null) {
    res.status(429).send('Daily limit reached: ' + DAILY_IMAGE_LIMIT + ' free images per day. Resets tomorrow, or upgrade for unlimited.');
    return null;
  }
  res.set('X-Images-Left', String(left));
  return user;
}

async function refundImage(user) {
  try { await rpc('refund_daily_image', { p_user: user.id }); }
  catch (e) { console.error('Image refund failed', e.message); }
}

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

app.get('/nano', async (req, res) => {
  let user = null;
  try {
    user = await checkImageLimit(req, res);
    if (!user) return;
    const prompt = req.query.prompt;
    const width = req.query.width || 1024;
    const height = req.query.height || 1024;
    const seed = Math.floor(Math.random() * 1000000);
    const url = 'https://gen.pollinations.ai/image/' + encodeURIComponent(prompt) +
      '?model=zimage&width=' + width + '&height=' + height + '&seed=' + seed + '&nologo=true';
    console.log('Z-Image:', width + 'x' + height, prompt, user.email);
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + process.env.POLLINATIONS_KEY } });
    if (!response.ok) {
      const text = await response.text();
      console.error(response.status, text);
      await refundImage(user);
      return res.status(response.status).send(text);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    res.set('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    res.send(buffer);
  } catch (err) {
    console.error(err);
    if (user) await refundImage(user);
    if (!res.headersSent) res.status(500).send(err.message);
  }
});

app.post('/ai-edit', async (req, res) => {
  let user = null;
  try {
    user = await checkImageLimit(req, res);
    if (!user) return;
    const { image, prompt, originalPrompt } = req.body;
    console.log('AI Edit:', prompt, user.email);
    try {
      const buffer = Buffer.from(image.split(',')[1], 'base64');
      const form = new FormData();
      form.append('image', new Blob([buffer], { type: 'image/jpeg' }), 'image.jpg');
      form.append('prompt', prompt);
      form.append('model', 'kontext');
      form.append('size', '1024x1024');
      const response = await fetch('https://gen.pollinations.ai/v1/images/edits', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.POLLINATIONS_KEY },
        body: form
      });
      if (response.ok) {
        const type = response.headers.get('content-type') || '';
        if (type.includes('image')) {
          res.set('Content-Type', type);
          return res.send(Buffer.from(await response.arrayBuffer()));
        }
        const data = await response.json();
        const item = data.data?.[0];
        if (item?.b64_json) { res.set('Content-Type', 'image/png'); return res.send(Buffer.from(item.b64_json, 'base64')); }
        if (item?.url) {
          const imgRes = await fetch(item.url);
          res.set('Content-Type', imgRes.headers.get('content-type') || 'image/jpeg');
          return res.send(Buffer.from(await imgRes.arrayBuffer()));
        }
      } else {
        console.log('Kontext failed, using free remix:', response.status, await response.text());
      }
    } catch (e) { console.log('Kontext error, using free remix:', e.message); }
    const remixPrompt = (originalPrompt || '') + ', ' + prompt + ', highly detailed, cinematic lighting, sharp focus';
    const seed = Math.floor(Math.random() * 1000000);
    const url = 'https://gen.pollinations.ai/image/' + encodeURIComponent(remixPrompt) +
      '?model=zimage&width=1024&height=1024&seed=' + seed + '&nologo=true';
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + process.env.POLLINATIONS_KEY } });
    if (!response.ok) {
      const text = await response.text();
      console.error(response.status, text);
      await refundImage(user);
      return res.status(response.status).send(text);
    }
    res.set('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err);
    if (user) await refundImage(user);
    if (!res.headersSent) res.status(500).send(err.message);
  }
});


// Voice audition playback is served from static files in public/examples.
// This endpoint intentionally never calls fal.ai, so previews are free for both
// VisionAI users and the platform owner.
app.post('/voice-preview', (req, res) => {
  return res.status(410).json({
    error: 'Voice previews are now served as local MP3 files. No API generation is needed.'
  });
});

// ElevenLabs v4 text-to-speech generation. Actual speech generation uses VisionAI credits.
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