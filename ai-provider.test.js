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
