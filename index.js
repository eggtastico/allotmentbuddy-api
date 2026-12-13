require('dotenv').config();
const path = require('node:path');
const express = require('express');
const { guideKey, createGuideCache, createUserCap } = require('./ai-budget');
const { catalogue, summarisePlots, fetchPlotsByCode } = require('./connector');
const { handleMcp } = require('./mcp');
const { register: registerOauth } = require('./oauth');
const { readByo, callChat, callVision, streamChat, aiErrorReply, sendAiError } = require('./ai-provider');
const { buildBriefing } = require('./assistant-context');

const app = express();
app.use(express.json({ limit: '20mb' }));
// OAuth token/authorize endpoints POST application/x-www-form-urlencoded.
app.use(express.urlencoded({ extended: true }));

// Enable CORS for all origins
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-AI-Provider, X-AI-Key, X-AI-Model');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// OpenRouter API configuration
const OPENROUTER_BASE_URL = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
// Model settings are comma-separated lists, sent as OpenRouter's `models`: it
// tries each in turn, so a free model that is rate-limited or withdrawn falls
// through to the next instead of failing the request.
const modelList = (value, fallback) => (value || fallback).split(',').map((m) => m.trim()).filter(Boolean);
const OPENROUTER_CHAT_MODELS = modelList(process.env.OPENROUTER_CHAT_MODEL,
  'nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free,nvidia/nemotron-3.5-lightning:free');
const OPENROUTER_VISION_MODELS = modelList(process.env.OPENROUTER_VISION_MODEL,
  'nvidia/nemotron-3.5-super-vl:free,google/gemma-4-31b-it:free,nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free');

if (!OPENROUTER_API_KEY) {
  console.error('ERROR: OPENROUTER_API_KEY not set in .env');
  process.exit(1);
}

console.log(`✓ Using OpenRouter with chat models: ${OPENROUTER_CHAT_MODELS.join(' → ')}`);
console.log(`✓ Using OpenRouter with vision models: ${OPENROUTER_VISION_MODELS.join(' → ')}`);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

// Which AI to use for a request: the user's own key (if they sent one) or the
// shared free pool. `kind` picks the right default model list for OpenRouter.
function resolveAi(req, kind) {
  const byo = readByo(req);
  const models = kind === 'vision' ? OPENROUTER_VISION_MODELS : OPENROUTER_CHAT_MODELS;
  if (byo.byo) {
    // Their key. For OpenRouter with no model override, fall back to the free list.
    return { byo: true, provider: byo.provider, key: byo.key, model: byo.model, models: byo.provider === 'openrouter' ? models : undefined };
  }
  // The shared pool falls back to OpenRouter's free-model router when our list
  // is busy (see withFallback in ai-provider.js). 24s an attempt keeps both
  // attempts, and the pause between them, inside nginx's 60s.
  return { byo: false, provider: 'openrouter', key: OPENROUTER_API_KEY, models, fallbackModel: 'openrouter/free', timeoutMs: 24000 };
}

// ── Health check ──────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ── Auth guard ─────────────────────────────────────────────────────────────
// Every request must carry a valid Supabase session token.
// If the token is missing or invalid we reject before touching Gemini at all.
async function requireAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    console.warn('[auth] Missing or invalid Authorization header');
    return res.status(401).json({ error: 'Unauthorised — sign in to use the AI features.' });
  }
  const token = auth.slice(7);
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
      },
    });
    if (!r.ok) {
      return res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });
    }
    req.user = await r.json();
    next();
  } catch (err) {
    console.error('[auth] Check failed:', err.message);
    res.status(500).json({ error: 'Auth check failed.' });
  }
}

// Accept a data URL (data:<mediaType>;base64,<data>) or bare base64 — the
// Allotment Buddy client strips the prefix and sends bare base64. Bare base64
// carries no type, so read it off the file signature. Returns { base64Data,
// mediaType } or { error } with the message to send back at 400.
function decodeInlineImage(imageBase64) {
  if (!imageBase64) return { error: 'No image provided.' };
  const match = imageBase64.match(/^data:([^;]+);base64,(.+)$/);
  const base64Data = match ? match[2] : imageBase64;
  if (!/^[A-Za-z0-9+/]+=*$/.test(base64Data)) {
    return { error: 'Invalid image format. Expected base64 image data.' };
  }
  const sniffed =
    base64Data.startsWith('/9j/') ? 'image/jpeg'
    : base64Data.startsWith('iVBOR') ? 'image/png'
    : base64Data.startsWith('R0lGOD') ? 'image/gif'
    : base64Data.startsWith('UklGR') ? 'image/webp'
    : null;
  const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  const mediaType = allowed.includes(match?.[1]) ? match[1] : sniffed || 'image/jpeg';
  return { base64Data, mediaType };
}

// ── AI budget ───────────────────────────────────────────────────────────────
// The free tier allows 50 free-model requests a day across every user and feature (see
// ai-budget.js): grow guides are cached, and each user is capped so no one uses the lot.
const guideCache = createGuideCache(path.join(__dirname, 'data', 'grow-guides.json'), 30 * 24 * 3600_000);
const userCap = createUserCap(Number(process.env.AI_DAILY_PER_USER) || 20);

function spendAi(req, res, next) {
  // A user on their own key doesn't draw from our shared free allowance.
  if (readByo(req).byo) return next();
  if (userCap.take(req.user.id)) return next();
  console.warn(`[ai-budget] ${req.user.id} reached ${userCap.limit} requests today`);
  res.status(429).json({ error: `You’ve used today’s ${userCap.limit} AI requests. They reset at midnight UTC.` });
}

// What's left today, for the app to show before someone asks. OpenRouter's count is cached a
// minute; checking it isn't charged against the free allowance.
let keyStatus = { at: 0, value: null };
app.get('/api/ai-quota', requireAuth, async (req, res) => {
  if (Date.now() - keyStatus.at > 60_000) {
    try {
      const r = await fetch(`${OPENROUTER_BASE_URL}/key`, { headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}` } });
      const free = r.ok ? (await r.json()).data?.free_model_daily_requests : null;
      keyStatus = { at: Date.now(), value: free ?? null };
    } catch { keyStatus = { at: Date.now(), value: null }; }
  }
  res.json({
    shared: keyStatus.value, // { used, limit, remaining } across everyone, or null if unknown
    you: { used: userCap.used(req.user.id), limit: userCap.limit },
  });
});

// ── Bring-your-own-AI key test ───────────────────────────────────────────────
// A quick, cheap round-trip so the setup screen can tell the user their key and
// model work, before they rely on them. Only runs on a user-supplied key.
app.post('/api/byo-test', requireAuth, async (req, res) => {
  const ai = resolveAi(req, 'chat');
  if (!ai.byo) return res.status(400).json({ error: 'No API key provided.' });
  try {
    const reply = await callChat(ai, { messages: [{ role: 'user', content: 'Reply with just the word: OK' }], maxTokens: 16 });
    res.json({ ok: true, provider: ai.provider, sample: String(reply || '').trim().slice(0, 40) });
  } catch (err) {
    console.error('[byo-test]', err.status || '', err.message || err);
    if (err.status) return sendAiError(res, err);
    res.status(502).json({ error: 'Could not reach the AI provider. Check your connection and try again.' });
  }
});

// ── Garden AI chat ─────────────────────────────────────────────────────────
app.post('/api/garden-ai', requireAuth, spendAi, async (req, res) => {
  const { messages, context, plot, extras, stream, intent, image } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'No messages provided.' });
  }

  const now = new Date();
  const monthName = now.toLocaleString('en-GB', { month: 'long' });
  const month = now.getMonth();
  const season =
    month < 2 || month === 11 ? 'winter'
    : month < 5 ? 'spring'
    : month < 8 ? 'summer'
    : 'autumn';

  // The app sends its live plot and what only it knows (weather, frost dates,
  // this week's jobs). That becomes a briefing with reference facts for the
  // crops involved, so answers are about this plot and use the app's own data.
  // Older clients send a one-line context string instead.
  let briefing = null;
  if (plot && typeof plot === 'object') {
    try {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      briefing = buildBriefing({ plot, extras, question: lastUser?.content }, catalogue(), now);
    } catch (err) {
      console.error('[garden-ai] briefing failed:', err.message);
    }
  }

  const situation = briefing
    ? `THE GARDENER'S PLOT, as Allotment Buddy has it right now:

${briefing}

How to use this:
- Treat the plot, weather, frost dates and jobs above as facts. Refer to their actual beds and crops by name.
- For sowing and harvest months, spacing, hardiness and companions, the CROP REFERENCE is correct for this app: use it over your general knowledge. If you go beyond it, say the advice is general.
- If something they ask about isn't in their plot, say so rather than inventing it.`
    : `Current garden context: ${context || 'No context provided.'}
Current date: ${now.toLocaleDateString('en-GB')} (${monthName}, ${season})`;

  const systemPrompt = `You are Allotment Buddy's AI garden assistant — friendly, knowledgeable, and encouraging. You help UK allotment gardeners plan and maintain their gardens.

${situation}

You are an EXPERT in:
- UK allotment gardening and typical UK frost dates
- Companion planting — which plants help or hinder each other
- Crop rotation — 4-year rotation groups (legumes, brassicas, roots/alliums, solanaceae/cucurbits)
- Soil health and organic matter
- Pest and disease management (slugs, carrot fly, blight, etc.)

NUTRIENT & FEEDING ADVICE — always consider:
- Tomatoes: high-potash feed weekly once fruiting starts
- Brassicas: nitrogen-rich feed, lime soil if acidic
- Root veg: avoid high nitrogen (causes forking)
- Legumes: fix their own nitrogen — don't over-feed
- Fruiting plants (peppers, courgettes, aubergines): balanced feed, then high-potash when fruiting
- General: blood fish & bone for planting, comfrey tea as liquid feed, seaweed extract for micronutrients
- Timing: start feeding late spring, increase in summer, reduce in autumn

Guidelines:
- Give practical, specific advice for UK/temperate climate gardening
- Consider the current month and the weather — what should be done NOW
- Keep responses concise but helpful (2–3 paragraphs max); short lists are fine
- Use emojis sparingly for friendliness
- Suggest organic solutions first for pests
- Write things to do as a list, one job per item, starting with the job in bold (e.g. "- **Earth up the potatoes** – they're showing green"), so the gardener can add each one to their tasks${intent === 'week' ? `

THE GARDENER TAPPED "PLAN MY WEEK". Reply with:
- One opening line on what the week's weather means for the plot (name the days).
- Then a numbered list of 4–8 jobs for the next 7 days, most important first. Each item: the job in bold, which bed or crop, and the best day given the forecast. Draw on their beds, the app's jobs and alerts, this month's guide, their seed packets (anything to sow now) and their logged problems.
- Nothing else: no preamble, no sign-off.` : ''}`;

  // A photo with the latest message ("what's wrong with this courgette?") goes
  // to the vision models, alongside the same plot briefing.
  let photo = null;
  if (image) {
    photo = decodeInlineImage(image);
    if (photo.error) return res.status(400).json({ error: photo.error });
  }
  let modelMessages = messages;
  if (photo) {
    const lastUser = messages.map((m) => m.role).lastIndexOf('user');
    modelMessages = messages.map((m, i) => (i !== lastUser ? m : {
      role: 'user',
      content: [
        { type: 'text', text: `${m.content}\n\n(Photo attached: look at it closely before answering.)` },
        { type: 'image_url', image_url: { url: `data:${photo.mediaType};base64,${photo.base64Data}` } },
      ],
    }));
  }

  let ai;
  try {
    ai = resolveAi(req, photo ? 'vision' : 'chat');
  } catch (err) {
    if (err.status) return sendAiError(res, err);
    return res.status(500).json({ error: err.message || 'AI request failed.' });
  }
  console.log(`[garden-ai] ${ai.byo ? ai.provider + ' (own key)' : 'free pool'}, ${messages.length} messages${briefing ? ', plot briefing' : ''}${photo ? ', photo' : ''}${stream ? ', streamed' : ''}`);
  // The free models reason before answering, and that counts against the cap:
  // a two-paragraph reply took ~1,050 tokens in all, so 1000 cut it off.
  const args = { system: systemPrompt + (photo ? `

THE GARDENER HAS SENT A PHOTO with their latest message. Say briefly what you can see first. If it shows a plant problem, give the most likely cause and how sure you are, checking COMMON PROBLEMS TO WATCH and their logged problems first, then what to do, organic-first. Relate it to their beds and crops where you can. If the photo is too unclear to judge, say what a clearer one would need to show.` : ''), messages: modelMessages, temperature: 0.7, maxTokens: 4000 };
  // On the free models the chat skips its thinking step. With it, the first word
  // took ~20s, long enough that people gave up; without it, about 1s. The
  // briefing carries the facts it would have reasoned towards. A user's own key
  // keeps whatever their model does.
  if (!ai.byo) ai = { ...ai, reasoning: { enabled: false } };

  if (stream === true) {
    // NDJSON, one object per line: {"t":"..."} pieces, then {"done":true}, or
    // {"error":"..."} if it fails. The free models can think for 20s or more
    // before their first word, so the stream opens at once and an empty {}
    // goes out every 15s: nginx drops a connection that is quiet for 60s.
    const cancel = new AbortController();
    res.on('close', () => { if (!res.writableEnded) cancel.abort(); });
    res.status(200).set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no', // nginx: pass each line on as it comes
    });
    res.flushHeaders();
    const line = (o) => res.write(`${JSON.stringify(o)}\n`);
    const beat = setInterval(() => line({}), 15000);
    try {
      const reply = await streamChat(ai, args, (t) => line({ t }), cancel.signal);
      if (!reply) line({ t: 'Sorry, I could not generate a response.' });
      res.end(`${JSON.stringify({ done: true })}\n`);
      console.log(`[garden-ai] ✓ streamed ${reply ? reply.length : 0} chars`);
    } catch (err) {
      if (err.cancelled) return console.log('[garden-ai] client went away');
      console.error('[garden-ai] Error:', err.status || '', err.message || err);
      res.end(`${JSON.stringify({ error: err.status ? aiErrorReply(err).error : 'AI request failed.' })}\n`);
    } finally {
      clearInterval(beat);
    }
    return;
  }

  try {
    const reply = await callChat(ai, args) || 'Sorry, I could not generate a response.';
    console.log('[garden-ai] ✓ Response generated');
    res.json({ reply });
  } catch (err) {
    console.error('[garden-ai] Error:', err.status || '', err.message || err);
    if (err.status) return sendAiError(res, err);
    res.status(500).json({ error: err.message || 'AI request failed.' });
  }
});

// ── Grow guide ─────────────────────────────────────────────────────────────
app.post('/api/grow-guide', requireAuth, (req, res, next) => {
  const { plants } = req.body;
  if (!plants) return res.status(400).json({ error: 'No plants provided.' });
  // The same plants get the same guide: answer from the cache without spending a
  // request. A user on their own key skips the shared cache and always runs fresh.
  if (!readByo(req).byo) {
    const cached = guideCache.get(guideKey(plants));
    if (cached) return res.json({ reply: cached, cached: true });
  }
  next();
}, spendAi, async (req, res) => {
  const { plants } = req.body;

  const systemPrompt = `You are an expert UK allotment gardening advisor. The user has selected plants they want to grow. Create a comprehensive, personalised growing guide.

For each plant, provide:
1. **When to start** — exact months for sowing indoors, transplanting, and direct sowing
2. **Where to plant** — sun requirements, spacing, and plot position tips
3. **Companion planting** — what to grow nearby and what to avoid
4. **Key care tips** — watering, feeding, common pests
5. **Expected harvest** — when and how to harvest

Then provide an **Overall Plan**:
- A month-by-month timeline showing what to do when
- Crop rotation advice if relevant
- Layout suggestions for how to arrange them on a plot

Keep it practical, specific to UK climate, and encouraging. Use markdown formatting with headers and bullet points. Use emojis sparingly.`;

  try {
    const ai = resolveAi(req, 'chat');
    console.log(`[grow-guide] ${ai.byo ? ai.provider + ' (own key)' : 'free pool'}`);
    const content = await callChat(ai, {
      system: systemPrompt,
      messages: [{ role: 'user', content: `I want to grow these plants on my UK allotment:\n\n${plants}\n\nPlease create a comprehensive growing guide with timings, companions, and layout suggestions.` }],
    });
    const reply = content || 'Sorry, I could not generate a guide.';
    // Only the shared pool populates the shared cache; a user's own output stays theirs.
    if (content && !ai.byo) guideCache.set(guideKey(plants), content);
    console.log('[grow-guide] ✓ Response generated');
    res.json({ reply });
  } catch (err) {
    console.error('[grow-guide] Error:', err.status || '', err.message || err);
    if (err.status) return sendAiError(res, err);
    res.status(500).json({ error: err.message || 'AI request failed.' });
  }
});

// ── Watering guide ─────────────────────────────────────────────────────────
app.post('/api/watering-guide', requireAuth, spendAi, async (req, res) => {
  const { weatherData, plants, forecast } = req.body;
  if (!weatherData || !plants) return res.status(400).json({ error: 'Missing required data.' });

  // Format plants array into readable text (capped: the prompt has to stay small)
  const plantsText = Array.isArray(plants)
    ? plants.slice(0, 60).map((p) => `${p.emoji} ${p.name}${p.count > 1 ? ` ×${p.count}` : ''} (${p.category}, ${p.location}${p.selfWatering ? ', self-watering' : ''})`).join('\n')
    : plants;

  // v2 sends no humidity, and v1 no forecast, so each line only when present.
  const has = (v) => v !== undefined && v !== null && v !== '';
  const weatherText = [
    `- Temperature: ${weatherData.temperature}°C`,
    has(weatherData.humidity) && `- Humidity: ${weatherData.humidity}%`,
    has(weatherData.windSpeed) && `- Wind: ${weatherData.windSpeed} km/h`,
    `- Conditions: ${weatherData.conditions}`,
  ].filter(Boolean).join('\n');
  const forecastText = Array.isArray(forecast) && forecast.length
    ? `\n\nFORECAST:\n${forecast.slice(0, 7).map((d) => `- ${d.date}: ${d.condition}, ${d.min}–${d.max}°C, ${d.precip}% chance of rain`).join('\n')}`
    : '';

  const systemPrompt = `You are Allotment Buddy's AI watering advisor. Analyze weather data and garden plants to give specific, actionable watering recommendations.

You MUST respond with valid JSON matching this exact structure:
{
  "summary": "Brief overall watering advice for today (1-2 sentences)",
  "overallStatus": "water" | "skip" | "reduce" | "extra",
  "plants": [
    {
      "name": "Plant name",
      "emoji": "🌱",
      "recommendation": "skip" | "light" | "normal" | "heavy",
      "reason": "Short reason why",
      "nextWaterDays": 1
    }
  ],
  "tips": ["Tip 1", "Tip 2"],
  "forecast": "Brief 3-day watering outlook based on forecast"
}

Guidelines:
- Plants inside structures are INDOOR — they don't get rain
- Outdoor plants get natural rainfall
- If it's raining or rain is forecast, outdoor plants may not need watering
- Hot weather (>25°C) = more water needed
- Cool/humid weather (<15°C, >70% humidity) = less water needed
- Be specific: mention each plant by name with its emoji
- Return recommendations for ALL plants listed`;

  const userPrompt = `Current weather & garden data:

WEATHER:
${weatherText}${forecastText}

PLANTS IN GARDEN:
${plantsText}

Analyze this data and provide watering recommendations for EACH plant listed above.`;

  try {
    const ai = resolveAi(req, 'chat');
    console.log(`[watering-guide] ${ai.byo ? ai.provider + ' (own key)' : 'free pool'}`);
    const content = await callChat(ai, { system: systemPrompt, messages: [{ role: 'user', content: userPrompt }] }) || '{}';

    // Models often wrap the JSON in a ```json fence or a line of preamble.
    let parsed;
    try {
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : content);
    } catch {
      parsed = { summary: content, overallStatus: 'water', plants: [], tips: [], forecast: '' };
    }

    console.log('[watering-guide] ✓ Response generated');
    res.json(parsed);
  } catch (err) {
    console.error('[watering-guide] Error:', err.status || '', err.message || err);
    if (err.status) return sendAiError(res, err);
    res.status(500).json({ error: err.message || 'AI request failed.' });
  }
});

// ── Seed pack scanner ──────────────────────────────────────────────────────
app.post('/api/scan-seed-pack', requireAuth, spendAi, async (req, res) => {
  const { imageBase64 } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'No image provided.' });

  // Accept a data URL (data:<mediaType>;base64,<data>) or bare base64 — the
  // Allotment Buddy client strips the prefix and sends bare base64.
  const match = imageBase64.match(/^data:([^;]+);base64,(.+)$/);
  const base64Data = match ? match[2] : imageBase64;
  if (!/^[A-Za-z0-9+/]+=*$/.test(base64Data)) {
    return res.status(400).json({ error: 'Invalid image format. Expected base64 image data.' });
  }

  // Bare base64 carries no type, so read it off the file signature.
  const sniffed =
    base64Data.startsWith('/9j/') ? 'image/jpeg'
    : base64Data.startsWith('iVBOR') ? 'image/png'
    : base64Data.startsWith('R0lGOD') ? 'image/gif'
    : base64Data.startsWith('UklGR') ? 'image/webp'
    : null;
  const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  const mediaType = allowed.includes(match?.[1]) ? match[1] : sniffed || 'image/jpeg';

  try {
    const prompt = `You are analyzing a seed packet image. Extract all growing information visible and return ONLY a JSON object with these fields (omit any you cannot find):
{
  "plant_name": "string — common name",
  "variety": "string — cultivar/variety name",
  "sow_indoors": "string — e.g. Feb-Apr",
  "sow_outdoors": "string — e.g. Apr-Jun",
  "harvest": "string — e.g. Jul-Oct",
  "spacing_cm": number,
  "days_to_harvest": number,
  "depth_cm": number,
  "tips": "string — key growing tip from the packet",
  "sun_preference": "full-sun" | "partial-shade" | "full-shade" | "any",
  "difficulty": "easy" | "moderate" | "challenging"
}
Return only valid JSON, no markdown, no explanation.`;

    const ai = resolveAi(req, 'vision');
    console.log(`[scan-seed-pack] ${ai.byo ? ai.provider + ' (own key)' : 'free pool'}`);
    // The free vision models reason before answering; at 500 they spent the
    // whole budget thinking and returned no JSON at all.
    const text = (await callVision(ai, { prompt, image: { mediaType, base64Data }, maxTokens: 4000 })).trim() || '{}';
    let extracted = {};
    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      extracted = jsonMatch ? JSON.parse(jsonMatch[0]) : { plant_name: 'Unknown' };
    } catch {
      extracted = { plant_name: 'Unknown' };
    }
    console.log('[scan-seed-pack] ✓ Successfully extracted seed info:', extracted.plant_name || 'Unknown plant');
    res.json({ extracted });
  } catch (err) {
    console.error('[scan-seed-pack] Error:', err.status || '', err.message || err);
    if (err.status) return sendAiError(res, err);
    res.status(500).json({ error: err.message || 'Scan failed.' });
  }
});

// ── Pest / disease photo identifier ─────────────────────────────────────────
app.post('/api/identify-pest', requireAuth, spendAi, async (req, res) => {
  const img = decodeInlineImage(req.body.imageBase64);
  if (img.error) return res.status(400).json({ error: img.error });
  const { base64Data, mediaType } = img;

  try {
    const prompt = `You are a UK allotment and kitchen-garden expert looking at a close-up photo of a plant that may have a problem. Identify the single most likely cause of what you can see — a pest, a disease, or a nutrient/environmental disorder. Return ONLY a JSON object with these fields (omit any you genuinely cannot judge):
{
  "name": "string — the common name, e.g. Tomato blight, Cabbage white caterpillars, Powdery mildew",
  "category": "pest" | "disease" | "disorder" | "unknown",
  "confidence": "high" | "medium" | "low",
  "affected": "string — the plant and/or part affected, if you can tell",
  "severity": "low" | "medium" | "high",
  "symptoms": "string — the visible signs that point to this, one or two sentences",
  "treatment": "string — what to do now, organic and cultural controls first; no pesticide brand names",
  "prevention": "string — how to avoid it next season, one or two sentences"
}
If the photo is too unclear or shows a healthy plant, set "category" to "unknown", "name" to "Unknown", and use "symptoms" to say what a clearer photo would need to show. This is general guidance, not a lab diagnosis. Return only valid JSON, no markdown, no explanation.`;

    const ai = resolveAi(req, 'vision');
    console.log(`[identify-pest] ${ai.byo ? ai.provider + ' (own key)' : 'free pool'}`);
    // Match scan-seed-pack: the free vision models reason before answering and
    // a tight cap leaves no room for the JSON.
    const text = (await callVision(ai, { prompt, image: { mediaType, base64Data }, maxTokens: 4000 })).trim() || '{}';
    let diagnosis = {};
    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      diagnosis = jsonMatch ? JSON.parse(jsonMatch[0]) : { name: 'Unknown', category: 'unknown' };
    } catch {
      diagnosis = { name: 'Unknown', category: 'unknown' };
    }
    console.log('[identify-pest] ✓ Identified:', diagnosis.name || 'Unknown');
    res.json({ diagnosis });
  } catch (err) {
    console.error('[identify-pest] Error:', err.status || '', err.message || err);
    if (err.status) return sendAiError(res, err);
    res.status(500).json({ error: err.message || 'Identification failed.' });
  }
});

// ── Barcode Lookup ────────────────────────────────────────────────────────
app.post('/api/lookup-barcode', requireAuth, async (req, res) => {
  const { barcode } = req.body;
  if (!barcode) return res.status(400).json({ error: 'No barcode provided.' });
  // Barcode goes straight into a URL path — keep it to digits so it can't traverse.
  if (!/^\d{6,14}$/.test(String(barcode))) {
    return res.status(400).json({ error: 'Invalid barcode.' });
  }

  try {
    console.log('[lookup-barcode] Looking up barcode:', barcode);

    // Query Open Food Facts API
    const url = `https://world.openfoodfacts.org/api/v0/product/${barcode}.json`;
    const response = await fetch(url);

    if (!response.ok) {
      console.log('[lookup-barcode] Barcode not found in database');
      return res.json({ found: false, message: 'Barcode not found. Please enter details manually.' });
    }

    const data = await response.json();

    if (!data.product) {
      console.log('[lookup-barcode] No product data returned');
      return res.json({ found: false, message: 'No product information found.' });
    }

    const product = data.product;
    const extracted = {
      plant_name: product.product_name || product.brands || 'Unknown',
      image_url: product.image_front_url || product.image_url || null,
      manufacturer: product.brands || '',
      description: product.generic_name || '',
    };

    console.log('[lookup-barcode] ✓ Found product:', extracted.plant_name);
    res.json({ found: true, extracted });
  } catch (err) {
    console.error('[lookup-barcode] Error:', err.message);
    res.status(500).json({ error: 'Lookup failed. Please try again.' });
  }
});

// ── AI connector: a user's own plot, via their personal connect code ─────────
// The code is not a Supabase session — it resolves to the owner's plots through
// the ab_plot_by_connect_token security-definer function (see connector.js,
// fetchPlotsByCode). So this path has its own guard, separate from requireAuth.
async function requireConnectCode(req, res, next) {
  const auth = req.headers.authorization || '';
  const code = (auth.startsWith('Bearer ') ? auth.slice(7) : (req.query.code || '')).trim();
  if (!code) {
    return res.status(401).json({ error: 'Add your Allotment Buddy connect code — generate one in the app, on the You tab.' });
  }
  try {
    const data = await fetchPlotsByCode(code);
    if (!data || !Array.isArray(data.plots)) {
      return res.status(401).json({ error: 'That connect code is not valid, or it has been revoked. Generate a fresh one in the app.' });
    }
    req.plots = data.plots;
    next();
  } catch (err) {
    console.error('[connector] code check failed:', err.message);
    res.status(502).json({ error: 'Could not reach Allotment Buddy right now. Please try again.' });
  }
}

// Confirm a code works and name the plots it reaches (handy while setting up).
app.get('/api/connector/ping', requireConnectCode, (req, res) => {
  res.json({ ok: true, plots: req.plots.map((p) => p.name || 'My plot') });
});

// The user's own plot(s), read-only: beds, crops (named, with a rough status),
// and the crops likely ready to harvest now.
app.get('/api/connector/plot', requireConnectCode, (req, res) => {
  res.json({
    attribution: 'Your Allotment Buddy plot (https://appsabaloo.com/allotment/). Read-only; a rough guide, not a record.',
    ...summarisePlots(req.plots, catalogue()),
  });
});

// ── MCP connector (Claude & other MCP clients) ───────────────────────────────
// One Streamable-HTTP endpoint; the connect code rides in the URL path. Public
// tools work without one, my_plot needs it. Served under nginx /allotment-mcp/.
app.all('/allotment-mcp/:code', handleMcp);
app.all('/allotment-mcp', handleMcp);

// OAuth 2.1 (+ PKCE) so Claude's connector UI can sign a user in with their
// connect code. Discovery (.well-known), dynamic registration, authorize, token.
registerOauth(app);

// ── Error handling ────────────────────────────────────────────────────────
process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL] Unhandled Promise rejection:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('[FATAL] Uncaught exception:', error);
  process.exit(1);
});

// ── Start ──────────────────────────────────────────────────────────────────
const PORT = 3001;
const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`Allotment API listening on 127.0.0.1:${PORT} (nginx only)`);
});

// Keep-alive to prevent crashes
server.keepAliveTimeout = 65000;
