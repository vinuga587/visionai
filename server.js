import 'dotenv/config';
import express from 'express';
import { fal } from '@fal-ai/client';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
fal.config({ credentials: process.env.FAL_KEY });

app.get('/nano', async (req, res) => {
  try {
    const prompt = req.query.prompt;
    const width = req.query.width || 1024;
    const height = req.query.height || 1024;
    const seed = Math.floor(Math.random() * 1000000);
    const url = 'https://gen.pollinations.ai/image/' + encodeURIComponent(prompt) +
      '?model=zimage&width=' + width + '&height=' + height + '&seed=' + seed + '&nologo=true';
    console.log('Z-Image:', width + 'x' + height, prompt);
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + process.env.POLLINATIONS_KEY } });
    if (!response.ok) { const text = await response.text(); console.error(response.status, text); return res.status(response.status).send(text); }
    const buffer = Buffer.from(await response.arrayBuffer());
    res.set('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    res.send(buffer);
  } catch (err) { console.error(err); res.status(500).send(err.message); }
});

app.post('/ai-edit', async (req, res) => {
  try {
    const { image, prompt, originalPrompt } = req.body;
    console.log('AI Edit:', prompt);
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
    if (!response.ok) { const text = await response.text(); console.error(response.status, text); return res.status(response.status).send(text); }
    res.set('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (err) { console.error(err); res.status(500).send(err.message); }
});

app.post('/generate', async (req, res) => {
  try {
    const prompt = req.body.prompt;
    console.log('Pro Video (fal):', prompt);
    const result = await fal.subscribe('fal-ai/ltx-video-13b-distilled', {
      input: { prompt: prompt }
    });
    console.log(JSON.stringify(result.data, null, 2));
    const videoUrl = result.data.video?.url || result.data.video_url || result.data.url;
    if (!videoUrl) throw new Error('No video URL returned');
    res.json({ videoUrl: videoUrl });
  } catch (err) {
    console.error('Fal error:', err.message, err.body || '');
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Open http://localhost:' + PORT));
export default app;