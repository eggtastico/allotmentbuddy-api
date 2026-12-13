// AI connector: lets ChatGPT or Claude read a user's OWN plot, with a personal
// connect code (not a login) they generate in the app. The code resolves to the
// owner's plots through a security-definer SQL function (ab_plot_by_connect_token)
// called with the anon key — no service-role key lives here. The raw plot is then
// enriched with crop names and a simple status from the built plant catalogue, so
// the assistant gets "3 Tomato, likely ready to harvest in Bed 2" rather than ids.

const fs = require('node:fs');

const DAY = 86400000;

// ── Plant catalogue (the same JSON the connector serves publicly) ─────────────
// Read from disk and cached; if it isn't there, crops fall back to their id.
const CATALOGUE_PATH = process.env.PLANTS_JSON
  || '/home/ubuntu/projects/allotmentbuddy-v2/dist/data/plants.json';
let catalogueCache = null; // Map<id, record>
let catalogueMtime = 0;

function catalogue() {
  try {
    const mtime = fs.statSync(CATALOGUE_PATH).mtimeMs;
    if (catalogueCache && mtime === catalogueMtime) return catalogueCache;
    const parsed = JSON.parse(fs.readFileSync(CATALOGUE_PATH, 'utf8'));
    catalogueCache = new Map((parsed.plants || []).map((p) => [p.id, p]));
    catalogueMtime = mtime;
    return catalogueCache;
  } catch {
    return catalogueCache || new Map();
  }
}

// ── Pure plot summarising (unit-tested; pass the catalogue in) ────────────────

/** The bed a placed plant sits in, by grid geometry — mirrors the app's bedOfPlant. */
function bedOfPlant(beds, pl) {
  return beds.find(
    (b) => (b.parentId ?? null) === (pl.parentId ?? null)
      && pl.x >= b.x && pl.x < b.x + b.widthCells
      && pl.y >= b.y && pl.y < b.y + b.heightCells,
  );
}

function bedLabel(beds, b) {
  if (!b) return 'Unplaced';
  const own = b.name || 'Unnamed bed';
  const parent = b.parentId ? beds.find((x) => x.id === b.parentId) : null;
  return parent ? `${parent.name || 'Unnamed'} › ${own}` : own;
}

/** A plain-language status from how long a crop has been in and its days-to-harvest. */
function cropStatus(cat, plantedAt, stage, now) {
  if (stage === 'harvested') return 'harvested';
  const planted = Date.parse(plantedAt);
  if (!planted) return 'growing';
  const days = (now - planted) / DAY;
  const dth = cat && cat.daysToHarvest;
  if (dth && days >= dth) return 'likely ready to harvest';
  if (dth && days >= dth * 0.85) return 'nearly ready';
  if (days <= 14) return 'recently planted';
  return 'growing';
}

/** Turn the raw plots from the DB into an assistant-friendly summary. */
function summarisePlots(plots, cat, now = Date.now()) {
  const ready = new Set();
  const out = (plots || []).map((plot) => {
    const beds = Array.isArray(plot.beds) ? plot.beds : [];
    const plants = Array.isArray(plot.plants) ? plot.plants : [];
    const settings = plot.settings || {};
    // group: bed label → crop id → { qty, earliestPlanted }
    const byBed = new Map();
    for (const pl of plants) {
      const label = bedLabel(beds, bedOfPlant(beds, pl));
      if (!byBed.has(label)) byBed.set(label, new Map());
      const crops = byBed.get(label);
      const prev = crops.get(pl.plantId) || { qty: 0, planted: Infinity, stage: pl.stage };
      crops.set(pl.plantId, {
        qty: prev.qty + (pl.quantity ?? 1),
        planted: Math.min(prev.planted, Date.parse(pl.plantedAt) || Infinity),
        stage: pl.stage === 'harvested' ? prev.stage : pl.stage, // a live planting wins
      });
    }
    const bedList = [...byBed.entries()].map(([label, crops]) => ({
      bed: label,
      crops: [...crops.entries()].map(([id, c]) => {
        const rec = cat.get(id);
        const name = rec ? rec.name : id;
        const plantedIso = Number.isFinite(c.planted) ? new Date(c.planted).toISOString().slice(0, 10) : undefined;
        const status = cropStatus(rec, plantedIso ? `${plantedIso}T00:00:00Z` : undefined, c.stage, now);
        if (status === 'likely ready to harvest') ready.add(name);
        return {
          crop: name,
          quantity: c.qty,
          status,
          ...(plantedIso ? { plantedFrom: plantedIso } : {}),
          ...(rec && (rec.sowOutdoors || rec.sowIndoors) ? { sow: rec.sowOutdoors || rec.sowIndoors } : {}),
          ...(rec && rec.harvest ? { harvest: rec.harvest } : {}),
        };
      }),
    }));
    return {
      name: plot.name || 'My plot',
      ...(settings.widthM && settings.heightM ? { size: `${settings.widthM}m × ${settings.heightM}m` } : {}),
      ...(settings.location && settings.location.address ? { location: settings.location.address } : {}),
      cropCount: plants.length,
      bedCount: beds.length,
      beds: bedList,
    };
  });
  return { plots: out, readyToHarvest: [...ready] };
}

// ── Shared data access (used by the REST endpoints and the MCP connector) ─────

/** Resolve a connect code to its owner's plots via the security-definer RPC. */
async function fetchPlotsByCode(code) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  const r = await fetch(`${url}/rest/v1/rpc/ab_plot_by_connect_token`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_token: code }),
  });
  if (!r.ok) throw new Error(`rpc ${r.status}`);
  return r.json(); // { plots: [...] } for a valid code, or null for an unknown one
}

const compact = (p) => ({
  id: p.id, name: p.name, category: p.category,
  ...(p.sowOutdoors || p.sowIndoors ? { sow: p.sowOutdoors || p.sowIndoors } : {}),
  ...(p.harvest ? { harvest: p.harvest } : {}),
  ...(p.daysToHarvest ? { daysToHarvest: p.daysToHarvest } : {}),
  ...(p.spacingCm ? { spacingCm: p.spacingCm } : {}),
});

/** Crops whose name or id contains the query (case-insensitive). */
function searchCrops(query, limit = 12) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const out = [];
  for (const p of catalogue().values()) {
    if (p.name.toLowerCase().includes(q) || p.id.includes(q)) out.push(compact(p));
    if (out.length >= limit) break;
  }
  return out;
}

/** One crop's full record, by id (exact) or name (case-insensitive). */
function getCrop(crop) {
  const cat = catalogue();
  const key = String(crop || '').trim().toLowerCase();
  if (cat.has(key)) return cat.get(key);
  for (const p of cat.values()) if (p.name.toLowerCase() === key) return p;
  return null;
}

/** A crop's companions and enemies (with reasons), or null if unknown. */
function companionsFor(crop) {
  const p = getCrop(crop);
  if (!p) return null;
  return { crop: p.name, companions: p.companions || [], enemies: p.enemies || [] };
}

module.exports = {
  catalogue, bedOfPlant, bedLabel, cropStatus, summarisePlots, CATALOGUE_PATH,
  fetchPlotsByCode, searchCrops, getCrop, companionsFor,
};
