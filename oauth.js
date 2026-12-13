// OAuth 2.1 (authorization code + PKCE) for the MCP connector, so Claude's
// "add custom connector" flow — which expects OAuth — can sign a user in.
//
// It's a thin wrapper over the connect-code model: the authorize page asks the
// user to paste their Allotment Buddy connect code, and the access token we issue
// IS that code. So nothing new to store long-term, and revoking the code in the
// app instantly revokes the token (the MCP server resolves the code on every call).
//
// Endpoints (all proxied to this service by nginx):
//   GET  /.well-known/oauth-authorization-server         (RFC 8414)
//   GET  /.well-known/oauth-protected-resource[/allotment-mcp]  (RFC 9728)
//   POST /oauth/register                                 (RFC 7591 dynamic client reg)
//   GET  /oauth/authorize    → the connect-code page
//   POST /oauth/authorize    → validate, mint auth code, redirect back
//   POST /oauth/token        → exchange auth code (+ PKCE) for the access token
const crypto = require('node:crypto');
const { fetchPlotsByCode } = require('./connector');

const ORIGIN = process.env.PUBLIC_ORIGIN || 'https://appsabaloo.com';
const RESOURCE = `${ORIGIN}/allotment-mcp`;
const PRM_PATH = '/.well-known/oauth-protected-resource';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const rand = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// Short-lived auth codes, and a lenient registry of dynamically-registered clients.
const authCodes = new Map(); // code -> { connectCode, challenge, redirectUri, clientId, exp }
const clients = new Map();    // client_id -> { redirectUris, name }
const CODE_TTL = 5 * 60 * 1000;

function sweep() {
  const now = Date.now();
  for (const [k, v] of authCodes) if (v.exp < now) authCodes.delete(k);
}

const isHttpsUri = (u) => { try { return new URL(u).protocol === 'https:'; } catch { return false; } };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function authorizePage(params, error) {
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource', 'response_type']
    .map((k) => (params[k] != null ? `<input type="hidden" name="${k}" value="${esc(params[k])}" />` : ''))
    .join('');
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Connect Allotment Buddy</title>
<style>
  :root{color-scheme:light dark;}
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f1f3ec;color:#16231b;margin:0;
    display:grid;place-items:center;min-height:100vh;padding:20px;}
  @media(prefers-color-scheme:dark){body{background:#141c17;color:#e8eee8;}.card{background:#1b251f !important;border-color:rgba(255,255,255,.1) !important;}.code input{background:#141c17 !important;color:#e8eee8 !important;}}
  .card{background:#fff;border:1px solid rgba(22,35,27,.12);border-radius:18px;padding:26px 24px;max-width:420px;width:100%;box-shadow:0 10px 40px rgba(0,0,0,.12);}
  h1{font-size:20px;margin:0 0 6px;}
  p{font-size:14px;line-height:1.5;color:#56635a;margin:0 0 16px;}
  @media(prefers-color-scheme:dark){p{color:#9daaa1;}}
  label{display:block;font-size:13px;font-weight:600;margin:0 0 6px;}
  .code input{width:100%;box-sizing:border-box;font-family:ui-monospace,Menlo,monospace;font-size:14px;padding:11px 12px;
    border:1px solid rgba(22,35,27,.2);border-radius:10px;background:#f7f8f4;}
  button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:999px;background:#357a51;color:#fff;font-size:15px;font-weight:600;cursor:pointer;}
  .err{background:rgba(194,96,58,.12);color:#9e4626;border-radius:10px;padding:9px 12px;font-size:13px;margin:0 0 14px;}
  .muted{font-size:12px;color:#869471;margin-top:14px;}
  a{color:#357a51;}
</style></head><body>
<form class="card" method="post" action="/oauth/authorize">
  <h1>🌿 Connect your plot</h1>
  <p>Paste your Allotment Buddy <b>connect code</b> to let Claude read your plot. Get one in the app: <b>You → Connect AI → Generate</b>. It's read-only and you can revoke it any time.</p>
  ${error ? `<div class="err">${esc(error)}</div>` : ''}
  <div class="code"><label for="cc">Connect code</label>
  <input id="cc" name="connect_code" placeholder="abk_…" autocomplete="off" autocapitalize="off" spellcheck="false" required /></div>
  ${hidden}
  <button type="submit">Connect to Claude</button>
  <p class="muted">Don't have a code yet? Open <a href="${ORIGIN}/allotment/connect.html" target="_blank" rel="noopener">the setup guide</a>.</p>
</form></body></html>`;
}

function register(app) {
  // ── Discovery ──────────────────────────────────────────────────────────────
  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    res.json({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['plot'],
    });
  });
  const prm = (req, res) => res.json({ resource: RESOURCE, authorization_servers: [ORIGIN] });
  app.get(PRM_PATH, prm);
  app.get(`${PRM_PATH}/allotment-mcp`, prm);

  // ── Dynamic client registration ─────────────────────────────────────────────
  app.post('/oauth/register', (req, res) => {
    const body = req.body || {};
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter(isHttpsUri) : [];
    const clientId = `abmcp_${rand(16)}`;
    clients.set(clientId, { redirectUris, name: body.client_name || 'MCP client' });
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    });
  });

  // ── Authorize ────────────────────────────────────────────────────────────────
  app.get('/oauth/authorize', (req, res) => {
    const q = req.query;
    if (q.response_type !== 'code' || !q.code_challenge || q.code_challenge_method !== 'S256' || !isHttpsUri(q.redirect_uri || '')) {
      return res.status(400).send('Invalid authorization request.');
    }
    res.set('Content-Type', 'text/html; charset=utf-8').send(authorizePage(q));
  });

  app.post('/oauth/authorize', async (req, res) => {
    const b = req.body || {};
    if (b.response_type !== 'code' || !b.code_challenge || !isHttpsUri(b.redirect_uri || '')) {
      return res.status(400).send('Invalid authorization request.');
    }
    const code = String(b.connect_code || '').trim();
    let valid = false;
    try { const d = await fetchPlotsByCode(code); valid = !!(d && Array.isArray(d.plots)); } catch { valid = false; }
    if (!valid) {
      return res.status(200).set('Content-Type', 'text/html; charset=utf-8')
        .send(authorizePage(b, 'That connect code isn’t valid or has been revoked. Check it, or generate a new one in the app.'));
    }
    sweep();
    const authCode = rand(24);
    authCodes.set(authCode, {
      connectCode: code, challenge: b.code_challenge, redirectUri: b.redirect_uri, clientId: b.client_id, exp: Date.now() + CODE_TTL,
    });
    const url = new URL(b.redirect_uri);
    url.searchParams.set('code', authCode);
    if (b.state) url.searchParams.set('state', b.state);
    res.redirect(302, url.toString());
  });

  // ── Token ────────────────────────────────────────────────────────────────────
  app.post('/oauth/token', (req, res) => {
    const b = req.body || {};
    res.set('Cache-Control', 'no-store');
    if (b.grant_type !== 'authorization_code') return res.status(400).json({ error: 'unsupported_grant_type' });
    const entry = authCodes.get(b.code);
    if (!entry || entry.exp < Date.now()) return res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code is invalid or expired.' });
    authCodes.delete(b.code); // single use
    if (entry.redirectUri !== b.redirect_uri) return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch.' });
    const challenge = b64url(crypto.createHash('sha256').update(String(b.code_verifier || '')).digest());
    if (challenge !== entry.challenge) return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
    // The access token IS the connect code: revoking the code revokes this token.
    res.json({ access_token: entry.connectCode, token_type: 'Bearer', scope: 'plot' });
  });
}

module.exports = { register, ORIGIN, RESOURCE, PRM_PATH };
