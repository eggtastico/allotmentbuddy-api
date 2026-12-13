// A minimal Model Context Protocol server over Streamable HTTP, so Claude (and
// any MCP client) can connect to Allotment Buddy. Hand-rolled JSON-RPC rather
// than the SDK, to stay in this CommonJS app.
//
// A client proves who it is in one of two ways, both resolving to the same
// connect code (the secret, revocable in the app):
//   • the code in the URL path — /allotment-mcp/:code (simple clients, ChatGPT);
//   • an OAuth 2.1 bearer token — Authorization: Bearer <code> (Claude's UI).
// With no credential at all we answer 401 + WWW-Authenticate pointing at the
// protected-resource metadata, which is what kicks off Claude's OAuth flow.
// Public tools work once connected; my_plot needs the code.
const { summarisePlots, fetchPlotsByCode, searchCrops, getCrop, companionsFor, catalogue } = require('./connector');
const { PRM_PATH, ORIGIN } = require('./oauth');

const DEFAULT_PROTOCOL = '2025-06-18';
const SERVER_INFO = { name: 'allotment-buddy', version: '1.0.0', title: 'Allotment Buddy' };

const TOOLS = [
  {
    name: 'search_crops',
    description: 'Search Allotment Buddy\'s UK crop reference by name. Returns matching crops with sow and harvest months, spacing and days to harvest.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'A crop name or part of one, e.g. "tomato" or "bean".' } }, required: ['query'] },
  },
  {
    name: 'get_crop',
    description: 'Full reference for one UK crop (sow/harvest, spacing, frost hardiness, companions, enemies, tips).',
    inputSchema: { type: 'object', properties: { crop: { type: 'string', description: 'A crop id (e.g. runner-bean) or name (e.g. Runner Bean).' } }, required: ['crop'] },
  },
  {
    name: 'companions_for',
    description: 'What a crop grows well with and what to keep it apart from, with the reasons.',
    inputSchema: { type: 'object', properties: { crop: { type: 'string', description: 'A crop id or name.' } }, required: ['crop'] },
  },
  {
    name: 'my_plot',
    description: "The connected gardener's own Allotment Buddy plot: beds, the crops in them (named, with a rough status), and what's likely ready to harvest now. Needs a connect code in the connector URL.",
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(name, args, code) {
  const a = args || {};
  if (name === 'search_crops') {
    const hits = searchCrops(a.query);
    return hits.length ? JSON.stringify(hits, null, 2) : `No crops found matching "${a.query}".`;
  }
  if (name === 'get_crop') {
    const crop = getCrop(a.crop);
    return crop ? JSON.stringify(crop, null, 2) : `No crop called "${a.crop}". Try search_crops first.`;
  }
  if (name === 'companions_for') {
    const c = companionsFor(a.crop);
    return c ? JSON.stringify(c, null, 2) : `No crop called "${a.crop}". Try search_crops first.`;
  }
  if (name === 'my_plot') {
    if (!code) return 'No connect code. Add your personal connector URL (You tab → Connect AI in the app) so I can read your plot.';
    const data = await fetchPlotsByCode(code);
    if (!data || !Array.isArray(data.plots)) return 'That connect code is not valid or has been revoked. Generate a fresh one in the app (You tab → Connect AI).';
    return JSON.stringify({ attribution: 'Your Allotment Buddy plot (read-only).', ...summarisePlots(data.plots, catalogue()) }, null, 2);
  }
  throw new Error(`Unknown tool: ${name}`);
}

const rpcError = (id, codeNum, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code: codeNum, message } });
const rpcOk = (id, result) => ({ jsonrpc: '2.0', id, result });

async function handleMessage(msg, code) {
  // Notifications (no id) get no response.
  if (msg == null || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      return rpcOk(id, {
        protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
    }
    if (method === 'tools/list') return rpcOk(id, { tools: TOOLS });
    if (method === 'tools/call') {
      const text = await callTool(params && params.name, params && params.arguments, code);
      return rpcOk(id, { content: [{ type: 'text', text }] });
    }
    if (method === 'ping') return rpcOk(id, {});
    if (isNotification) return null; // e.g. notifications/initialized
    return rpcError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (isNotification) return null;
    // A failed tool call is reported in-band so the model can read it.
    if (method === 'tools/call') {
      return rpcOk(id, { content: [{ type: 'text', text: `Error: ${err.message || 'tool failed'}` }], isError: true });
    }
    return rpcError(id, -32603, err.message || 'Internal error');
  }
}

const challenge = (res) =>
  res.set('WWW-Authenticate', `Bearer resource_metadata="${ORIGIN}${PRM_PATH}/allotment-mcp"`);

/** Express handler for POST/GET /allotment-mcp[/:code]. */
async function handleMcp(req, res) {
  const pathCode = (req.params && req.params.code) ? String(req.params.code).trim() : '';
  const authz = req.headers.authorization || '';
  const bearer = authz.startsWith('Bearer ') ? authz.slice(7).trim() : '';
  const code = pathCode || bearer;
  // No credential at all → 401 with the OAuth pointer, so Claude starts its flow.
  if (!code) {
    challenge(res);
    return res.status(401).json(rpcError((req.body && req.body.id) ?? null, -32001, 'Authentication required. Connect with your Allotment Buddy code.'));
  }
  if (req.method === 'GET') {
    // No server-initiated stream; tell clients to use POST.
    return res.status(405).set('Allow', 'POST').json(rpcError(null, -32000, 'Use POST for MCP messages.'));
  }
  const body = req.body;
  try {
    if (Array.isArray(body)) {
      const out = [];
      for (const m of body) { const r = await handleMessage(m, code); if (r) out.push(r); }
      return out.length ? res.json(out) : res.status(202).end();
    }
    const r = await handleMessage(body, code);
    return r ? res.json(r) : res.status(202).end();
  } catch (err) {
    return res.status(500).json(rpcError(body && body.id, -32603, err.message || 'Internal error'));
  }
}

module.exports = { handleMcp, TOOLS };
