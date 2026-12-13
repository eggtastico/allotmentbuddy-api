const { test } = require('node:test');
const assert = require('node:assert');
const { readByo, callChat, callVision, sendAiError } = require('./ai-provider');

// Capture the last fetch call and return a canned response.
function stubFetch(response) {
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    return {
      ok: response.ok !== false,
      status: response.status || 200,
      json: async () => response.json,
      text: async () => JSON.stringify(response.json || {}),
    };
  };
  return calls;
}

test('readByo reads a valid key + provider, ignores an unknown provider', () => {
  assert.deepEqual(readByo({ headers: { 'x-ai-provider': 'anthropic', 'x-ai-key': 'sk-x', 'x-ai-model': 'm' } }),
    { byo: true, provider: 'anthropic', key: 'sk-x', model: 'm' });
  assert.deepEqual(readByo({ headers: { 'x-ai-provider': 'cohere', 'x-ai-key': 'k' } }), { byo: false });
  assert.deepEqual(readByo({ headers: {} }), { byo: false });
});

test('callChat → OpenRouter: bearer auth, model list fallback, system prepended', async () => {
  const calls = stubFetch({ json: { choices: [{ message: { content: 'hi there' } }] } });
  const out = await callChat({ provider: 'openrouter', key: 'ork', models: ['a', 'b'] },
    { system: 'SYS', messages: [{ role: 'user', content: 'hello' }], temperature: 0.7 });
  assert.equal(out, 'hi there');
  const c = calls[0];
  assert.match(c.url, /openrouter.*chat\/completions/);
  assert.equal(c.opts.headers.Authorization, 'Bearer ork');
  assert.deepEqual(c.body.models, ['a', 'b']);
  assert.equal(c.body.model, undefined);
  assert.equal(c.body.messages[0].role, 'system');
  assert.equal(c.body.messages[1].content, 'hello');
  assert.equal(c.body.temperature, 0.7);
});

test('callChat → OpenRouter: an explicit model wins over the list', async () => {
  const calls = stubFetch({ json: { choices: [{ message: { content: 'x' } }] } });
  await callChat({ provider: 'openrouter', key: 'k', model: 'premium/model', models: ['free'] },
    { messages: [{ role: 'user', content: 'q' }] });
  assert.equal(calls[0].body.model, 'premium/model');
  assert.equal(calls[0].body.models, undefined);
});

test('callChat → Anthropic: x-api-key, system top-level, content joined', async () => {
  const calls = stubFetch({ json: { content: [{ type: 'text', text: 'one ' }, { type: 'text', text: 'two' }] } });
  const out = await callChat({ provider: 'anthropic', key: 'ak', model: 'claude-x' },
    { system: 'SYS', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] });
  assert.equal(out, 'one two');
  const c = calls[0];
  assert.match(c.url, /api\.anthropic\.com/);
  assert.equal(c.opts.headers['x-api-key'], 'ak');
  assert.ok(c.opts.headers['anthropic-version']);
  assert.equal(c.body.system, 'SYS');
  assert.equal(c.body.model, 'claude-x');
  assert.equal(c.body.messages[1].role, 'assistant');
});

test('callChat → Anthropic: defaults the model when none given', async () => {
  const calls = stubFetch({ json: { content: [{ type: 'text', text: 'ok' }] } });
  await callChat({ provider: 'anthropic', key: 'ak' }, { messages: [{ role: 'user', content: 'q' }] });
  assert.match(calls[0].body.model, /^claude-/);
});

test('callVision → OpenRouter sends a data URL; Anthropic sends a base64 source', async () => {
  let calls = stubFetch({ json: { choices: [{ message: { content: '{}' } }] } });
  await callVision({ provider: 'openrouter', key: 'k', models: ['v'] },
    { prompt: 'what is this', image: { mediaType: 'image/png', base64Data: 'AAAA' } });
  let content = calls[0].body.messages[0].content;
  assert.equal(content[0].text, 'what is this');
  assert.equal(content[1].image_url.url, 'data:image/png;base64,AAAA');

  calls = stubFetch({ json: { content: [{ type: 'text', text: '{}' }] } });
  await callVision({ provider: 'anthropic', key: 'ak' },
    { prompt: 'what is this', image: { mediaType: 'image/png', base64Data: 'AAAA' } });
  content = calls[0].body.messages[0].content;
  assert.equal(content[1].type, 'image');
  assert.deepEqual(content[1].source, { type: 'base64', media_type: 'image/png', data: 'AAAA' });
});

// A fetch stub that answers each call from a list of canned responses in turn.
function stubSequence(responses) {
  const calls = [];
  global.fetch = async (url, opts) => {
    const r = responses[Math.min(calls.length, responses.length - 1)];
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: r.ok !== false, status: r.status || 200, json: async () => r.json, text: async () => JSON.stringify(r.json || {}) };
  };
  return calls;
}

test('a busy free pool retries once on the fallback router', async () => {
  const calls = stubSequence([
    { ok: false, status: 429, json: { error: { message: 'rate-limited upstream' } } },
    { json: { choices: [{ message: { content: 'from the router' } }] } },
  ]);
  const out = await callChat({ provider: 'openrouter', key: 'k', models: ['a', 'b'], fallbackModel: 'openrouter/free' },
    { messages: [{ role: 'user', content: 'q' }] });
  assert.equal(out, 'from the router');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body.models, ['a', 'b']);
  assert.equal(calls[1].body.model, 'openrouter/free');
  assert.equal(calls[1].body.models, undefined);
});

test('an empty answer also falls back; a bad request and a BYO config do not', async () => {
  let calls = stubSequence([
    { json: { choices: [{ message: { content: '' } }] } },
    { json: { choices: [{ message: { content: 'second try' } }] } },
  ]);
  assert.equal(await callChat({ provider: 'openrouter', key: 'k', models: ['a'], fallbackModel: 'openrouter/free' },
    { messages: [{ role: 'user', content: 'q' }] }), 'second try');
  assert.equal(calls.length, 2);

  calls = stubSequence([{ ok: false, status: 400, json: { error: { message: 'bad' } } }]);
  await assert.rejects(() => callChat({ provider: 'openrouter', key: 'k', models: ['a'], fallbackModel: 'openrouter/free' },
    { messages: [{ role: 'user', content: 'q' }] }));
  assert.equal(calls.length, 1);

  calls = stubSequence([{ ok: false, status: 429, json: {} }]);
  await assert.rejects(() => callChat({ provider: 'openrouter', key: 'theirs', model: 'm', byo: true },
    { messages: [{ role: 'user', content: 'q' }] }));
  assert.equal(calls.length, 1);
});

test('a model that hangs is abandoned at the time limit and the fallback answers', async () => {
  const calls = [];
  global.fetch = (url, opts) => {
    calls.push(JSON.parse(opts.body));
    if (calls.length === 1) {
      // First model never answers until aborted.
      return new Promise((_, reject) => opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
      }));
    }
    return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'rescued' } }] }) });
  };
  const out = await callChat({ provider: 'openrouter', key: 'k', models: ['slow'], fallbackModel: 'openrouter/free', timeoutMs: 50 },
    { messages: [{ role: 'user', content: 'q' }] });
  assert.equal(out, 'rescued');
  assert.equal(calls[1].model, 'openrouter/free');

  // With no fallback, a hang surfaces as a 504 that sendAiError turns into a clear message.
  global.fetch = (url, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => {
    const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
  }));
  let caught;
  await callChat({ provider: 'openrouter', key: 'k', models: ['slow'], timeoutMs: 50 }, { messages: [{ role: 'user', content: 'q' }] })
    .catch((e) => { caught = e; });
  assert.equal(caught.status, 504);
  let status, payload;
  sendAiError({ status(s) { status = s; return this; }, json(p) { payload = p; } }, caught);
  assert.equal(status, 503);
  assert.match(payload.error, /slow/);
});

test('a non-ok response throws with the status, and sendAiError maps it', async () => {
  stubFetch({ ok: false, status: 401, json: { error: { message: 'bad key' } } });
  await assert.rejects(
    () => callChat({ provider: 'anthropic', key: 'nope', byo: true }, { messages: [{ role: 'user', content: 'q' }] }),
    (e) => e.status === 401 && e.byo === true,
  );
  // sendAiError: a BYO 401 becomes a 401 telling the user to check their key.
  let status, payload;
  const res = { status(s) { status = s; return this; }, json(p) { payload = p; } };
  sendAiError(res, { status: 401, byo: true });
  assert.equal(status, 401);
  assert.match(payload.error, /key/i);
});
