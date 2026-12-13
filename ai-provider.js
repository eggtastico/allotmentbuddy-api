// One place that knows how to talk to an AI provider, so every feature can run
// on either the shared free pool (our OpenRouter key) or a user's own key.
//
// A request carries the user's choice in headers (set by the app when "bring
// your own AI" is on):
//   X-AI-Provider: openrouter | anthropic
//   X-AI-Key:      their API key (used for this request only, never stored/logged)
//   X-AI-Model:    optional model id override
// With no key header we fall back to the shared free models.
const OR_BASE = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
const ANTHROPIC_BASE = 'https://api.anthropic.com/v1';
const ANTHROPIC_VERSION = '2023-06-01';
// Sensible defaults when a user brings an Anthropic key but names no model.
const ANTHROPIC_DEFAULT = 'claude-sonnet-5-5';

/** Read the bring-your-own-AI choice off the request headers. */
function readByo(req) {
  const provider = String(req.headers['x-ai-provider'] || '').toLowerCase();
  const key = String(req.headers['x-ai-key'] || '').trim();
  const model = String(req.headers['x-ai-model'] || '').trim();
  if (key && (provider === 'openrouter' || provider === 'anthropic')) {
    return { byo: true, provider, key, model: model || undefined };
  }
  return { byo: false };
}

/** An upstream error with a status and a user-facing message. */
function providerError(status, bodyText, byo) {
  let detail = '';
  try { detail = JSON.parse(bodyText)?.error?.message || JSON.parse(bodyText)?.error || ''; } catch { /* plain text */ }
  const e = new Error(detail || `AI provider error (${status})`);
  e.status = status;
  e.byo = byo;
  return e;
}

// How long one call to a provider may take, start to finish. Free models now and
// then hang rather than fail; without a limit the request waits until nginx cuts
// it off at 60s, and the fallback never runs. The shared pool sets a shorter
// limit (ai.timeoutMs) so both attempts fit inside nginx's 60s.
const DEFAULT_TIMEOUT_MS = 55000;

/** POST JSON to a provider and return the parsed reply, or throw with a status. */
async function post(ai, url, headers, body) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ai.timeoutMs || DEFAULT_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw providerError(r.status, text, ai.byo);
    return JSON.parse(text);
  } catch (err) {
    if (err.name === 'AbortError') {
      const e = new Error('The AI model took too long to answer.');
      e.status = 504;
      e.byo = ai.byo;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A chat completion. `ai` is a resolved config:
 *   { provider, key, model?, models? }  (models = OpenRouter fallback list)
 * `messages` is [{ role:'user'|'assistant', content:string }]. Returns the text.
 */
async function chatOnce(ai, { system, messages, maxTokens = 4000, temperature }) {
  if (ai.provider === 'anthropic') {
    const data = await post(ai, `${ANTHROPIC_BASE}/messages`, { 'x-api-key': ai.key, 'anthropic-version': ANTHROPIC_VERSION }, {
      model: ai.model || ANTHROPIC_DEFAULT,
      max_tokens: maxTokens,
      ...(system ? { system } : {}),
      ...(temperature != null ? { temperature } : {}),
      messages: messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
    });
    return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('') || '';
  }
  // OpenRouter (shared or BYO)
  const data = await post(ai, `${OR_BASE}/chat/completions`, { Authorization: `Bearer ${ai.key}` }, {
    ...(ai.model ? { model: ai.model } : { models: ai.models }),
    messages: system ? [{ role: 'system', content: system }, ...messages] : messages,
    ...(temperature != null ? { temperature } : {}),
    max_tokens: maxTokens,
  });
  return data.choices?.[0]?.message?.content || '';
}

/**
 * A vision completion: one text prompt plus one inline image.
 * `image` is { mediaType, base64Data }. Returns the text.
 */
async function visionOnce(ai, { prompt, image, maxTokens = 4000 }) {
  if (ai.provider === 'anthropic') {
    const data = await post(ai, `${ANTHROPIC_BASE}/messages`, { 'x-api-key': ai.key, 'anthropic-version': ANTHROPIC_VERSION }, {
      model: ai.model || ANTHROPIC_DEFAULT,
      max_tokens: maxTokens,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64Data } },
        ],
      }],
    });
    return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('') || '';
  }
  const data = await post(ai, `${OR_BASE}/chat/completions`, { Authorization: `Bearer ${ai.key}` }, {
    ...(ai.model ? { model: ai.model } : { models: ai.models }),
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.base64Data}` } },
      ],
    }],
    max_tokens: maxTokens,
  });
  return data.choices?.[0]?.message?.content || '';
}

// Free models are often briefly rate-limited upstream, or a reasoning model
// spends its whole budget thinking and returns nothing. When the config names a
// fallback (the free pool does: OpenRouter's free-model router, which draws on
// every free model, not just our list), wait a moment and try that once.
const RETRYABLE = new Set([429, 502, 503, 504]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withFallback(once, ai, args) {
  let result;
  try {
    result = await once(ai, args);
  } catch (err) {
    if (!ai.fallbackModel || !RETRYABLE.has(err.status)) throw err;
    await pause(1500);
    return once({ ...ai, model: ai.fallbackModel, models: undefined }, args);
  }
  if (!result && ai.fallbackModel) return once({ ...ai, model: ai.fallbackModel, models: undefined }, args);
  return result;
}

/** A chat completion, with one fallback attempt when the config allows it. */
const callChat = (ai, args) => withFallback(chatOnce, ai, args);
/** A vision completion, with one fallback attempt when the config allows it. */
const callVision = (ai, args) => withFallback(visionOnce, ai, args);

/** Translate a provider error into an Express response. */
function sendAiError(res, err) {
  const byo = err.byo;
  if (err.status === 401 || err.status === 403) {
    return res.status(401).json({ error: byo ? 'Your AI key was rejected. Check it in the app under AI engine.' : 'The AI service rejected our request.' });
  }
  if (err.status === 429) {
    return res.status(429).json({ error: byo ? 'Your AI key is rate-limited or out of credit. Try later or top it up.' : 'The free AI models are busy or today’s limit has been reached. Try again later.' });
  }
  if (err.status === 504) {
    return res.status(503).json({ error: byo ? 'Your AI provider took too long to answer. Try again.' : 'The free AI is slow right now. Try again in a minute.' });
  }
  if (err.status === 400 || err.status === 404) {
    return res.status(400).json({ error: byo ? `Your AI provider refused that request${err.message ? ': ' + err.message : ''}. Check your model name in AI engine.` : 'The AI request was refused.' });
  }
  return res.status(502).json({ error: byo ? 'Could not reach your AI provider right now. Try again.' : 'The AI service is unavailable right now. Try again later.' });
}

module.exports = { readByo, callChat, callVision, sendAiError, ANTHROPIC_DEFAULT };
