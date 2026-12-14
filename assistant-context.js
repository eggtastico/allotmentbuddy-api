// What the garden assistant is told about the gardener's plot, and the crop facts
// it should rely on. The app sends its live plot plus what only it knows
// (weather, frost dates, this week's jobs); this turns that into a compact
// plain-text briefing. Plain text rather than JSON: it is shorter, and free
// models read it more reliably.
//
// Grounding: the crops in the plot, plus any the gardener names in their latest
// message, get their reference facts from the plant catalogue, so sowing months,
// spacing and companions come from Allotment Buddy's own data rather than the
// model's memory.
const { summarisePlots } = require('./connector');

const MAX_REFERENCE_CROPS = 18;
const MAX_LIST = 12;

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const list = (xs, n = MAX_LIST) => (Array.isArray(xs) ? xs.filter(Boolean).slice(0, n) : []);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "04-17" → "17 Apr"; anything else passes through. */
function monthDay(md) {
  const m = /^(\d{2})-(\d{2})$/.exec(String(md || ''));
  return m ? `${Number(m[2])} ${MONTHS[Number(m[1]) - 1]}` : md;
}

/** Catalogue records for crop names or ids that appear in free text. */
function cropsMentioned(text, cat) {
  const t = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ')} `;
  if (t.trim() === '') return [];
  const hits = [];
  for (const rec of cat.values()) {
    const name = rec.name.toLowerCase();
    const forms = new Set([name, rec.id.replace(/-/g, ' ')]);
    // plurals: tomato → tomatoes, bean → beans, strawberry → strawberries
    for (const f of [...forms]) {
      forms.add(`${f}s`);
      forms.add(`${f}es`);
      if (f.endsWith('y')) forms.add(`${f.slice(0, -1)}ies`);
    }
    if ([...forms].some((f) => f.length > 2 && t.includes(` ${f} `))) hits.push(rec);
  }
  return hits;
}

/** One reference line per crop: the facts the assistant should treat as true. */
function referenceLine(rec) {
  const parts = [];
  if (rec.sowIndoors) parts.push(`sow indoors ${rec.sowIndoors}`);
  if (rec.sowOutdoors) parts.push(`sow outdoors ${rec.sowOutdoors}`);
  if (rec.harvest) parts.push(`harvest ${rec.harvest}`);
  if (rec.daysToHarvest) parts.push(`~${rec.daysToHarvest} days to harvest`);
  if (rec.spacingCm) parts.push(`spacing ${rec.spacingCm}cm`);
  if (rec.frostHardiness) parts.push(rec.frostHardiness);
  if (rec.sunPreference) parts.push(`sun: ${rec.sunPreference}`);
  if (rec.rotationGroupLabel) parts.push(`rotation: ${rec.rotationGroupLabel}`);
  const gf = rec.growingFacts;
  if (gf) {
    if (gf.sowDepthCm != null) parts.push(`sow ${gf.sowDepthCm === 0 ? 'at surface' : `${gf.sowDepthCm}cm deep`}`);
    if (gf.rowSpacingCm != null) parts.push(`rows ${gf.rowSpacingCm}cm apart`);
    if (gf.soilPh) parts.push(`pH ${gf.soilPh}`);
    if (gf.storage) parts.push(`store: ${clip(gf.storage, 120)}`);
  }
  if (Array.isArray(rec.commonProblems) && rec.commonProblems.length) {
    parts.push(`watch for ${rec.commonProblems.slice(0, 4).map((x) => x.name).join(', ')}`);
  }
  const good = list(rec.companions, 6).map((c) => c.name);
  if (good.length) parts.push(`grows well with ${good.join(', ')}`);
  const bad = list(rec.enemies, 4).map((e) => (e.reason ? `${e.name} (${clip(e.reason, 70)})` : e.name));
  if (bad.length) parts.push(`keep away from ${bad.join('; ')}`);
  if (rec.tips) parts.push(`tip: ${clip(rec.tips, 160)}`);
  return `- ${rec.name}: ${parts.join('; ')}`;
}

// ── The gardener's own records ──────────────────────────────────────────────
// What they've got and what has happened: seed packets, what each bed grew in
// past seasons, harvests, problems and journal notes. Lets the assistant answer
// "what can I sow from what I've got?" or "why did the beans do badly?".
// A tender crop "planted" outdoors well before the last frost can't really be
// growing there: people lay out next season's beds over the winter, and the app
// dates each planting the day it's placed. Said plainly in the briefing, or the
// model plans watering and bean poles for December. Placed within six weeks of
// the last frost it may really be out early, so it's taken at its word, as the
// app does (lib/tasks plantingStart). Frost dates are "MM-DD"; without them, the
// app's own fallback.
const UNDER_COVER = /greenhouse|polytunnel|poly-tunnel|cold ?frame|cloche|conservatory|windowsill|indoors?/i;
const PLAN_AHEAD_DAYS = 42;
function plannedNotGrowing(rec, plantedIso, bedName, frost, coveredBeds = new Set()) {
  if (!rec || !plantedIso || !['tender', 'half-hardy'].includes(rec.frostHardiness)) return false;
  if (UNDER_COVER.test(bedName || '') || coveredBeds.has(bedName)) return false;
  const last = (frost && frost.last) || '04-17';
  const first = (frost && frost.first) || '11-05';
  const md = plantedIso.slice(5, 10);
  if (!(md < last || md > first)) return false; // placed outside the frost season
  const placed = Date.parse(`${plantedIso.slice(0, 10)}T00:00:00Z`);
  const y = Number(plantedIso.slice(0, 4));
  let lastFrost = Date.parse(`${y}-${last}T00:00:00Z`);
  if (lastFrost < placed) lastFrost = Date.parse(`${y + 1}-${last}T00:00:00Z`);
  return (lastFrost - placed) / 86400000 > PLAN_AHEAD_DAYS;
}

const DAY_MS = 86400000;
const pretty = (g) => String(g || '').replace(/[-_]/g, ' ');

function recordLines(plot, records, now) {
  const out = [];
  const r = records && typeof records === 'object' ? records : {};

  const seeds = list(r.seeds, 30);
  if (seeds.length) {
    out.push('');
    out.push('SEED PACKETS THEY HAVE (soonest to expire first):');
    for (const sd of seeds) {
      const expiry = sd.expiry ? Date.parse(sd.expiry) : NaN;
      const when = Number.isFinite(expiry)
        ? (expiry < now ? `EXPIRED ${sd.expiry}` : `use by ${sd.expiry}${expiry - now < 180 * DAY_MS ? ' (soon)' : ''}`)
        : 'no use-by date';
      out.push(`- ${clip(sd.name, 40)}${sd.variety ? ` '${clip(sd.variety, 40)}'` : ''}${sd.qty ? ` ×${sd.qty}` : ''}, ${when}`);
    }
  }

  // Answers to the app's "did they come up?": the failures, so advice can allow for a crop
  // that struggles here (old seed, cold soil, slugs) rather than assume it will come up.
  const germ = Array.isArray(plot.settings && plot.settings.germination) ? plot.settings.germination : [];
  const failed = germ.filter((g) => g && (g.result === 'none' || g.result === 'patchy')).slice(0, 8);
  if (failed.length) {
    out.push('');
    out.push(`SOWINGS THAT STRUGGLED (${failed.length} of the last ${Math.min(germ.length, 200)} they answered about):`);
    for (const g of failed) out.push(`- ${pretty(g.plantId)} sown ${clip(g.sown, 10)}: ${g.result === 'none' ? 'did not come up' : 'came up patchy'}`);
  }

  const past = [];
  for (const b of Array.isArray(plot.beds) ? plot.beds : []) {
    const h = Array.isArray(b.rotationHistory) ? b.rotationHistory : [];
    if (!h.length) continue;
    const years = [...h].sort((a, c) => c.year - a.year).slice(0, 4).map((e) => `${e.year} ${pretty(e.group)}`);
    past.push(`- ${clip(b.name || 'Unnamed bed', 50)}: ${years.join(', ')}`);
  }
  if (past.length) {
    out.push('');
    out.push('PAST SEASONS (crop family each bed grew; use for rotation):');
    out.push(...past.slice(0, 30));
  }

  const harvests = list(r.harvests, 15);
  if (harvests.length) {
    out.push('');
    out.push('HARVESTS LOGGED (last 12 months, per crop):');
    for (const h of harvests) {
      const bits = [`${h.times} pick${h.times === 1 ? '' : 's'}`];
      if (h.kg) bits.push(`${h.kg} kg`);
      if (h.count) bits.push(`${h.count} items`);
      if (h.quality) bits.push(`quality ${h.quality}/5`);
      if (h.last) bits.push(`last ${h.last}`);
      out.push(`- ${clip(h.crop, 40)}: ${bits.join(', ')}${h.note ? ` — "${clip(h.note, 100)}"` : ''}`);
    }
  }

  const pests = list(r.pests, 10);
  if (pests.length) {
    out.push('');
    out.push('PROBLEMS THEY LOGGED (newest first):');
    for (const pl of pests) {
      out.push(`- ${pl.date}: ${clip(pl.problem, 50)}${pl.crop ? ` on ${clip(pl.crop, 30)}` : ''} (${pl.severity}${pl.resolved ? ', resolved' : ', ongoing'})${pl.treatment ? `; treated with ${clip(pl.treatment, 60)}` : ''}${pl.note ? ` — "${clip(pl.note, 90)}"` : ''}`);
    }
  }

  const notes = list(r.journal, 6);
  if (notes.length) {
    out.push('');
    out.push('JOURNAL (their latest notes):');
    for (const j of notes) out.push(`- ${j.date ? `${j.date}: ` : ''}${clip(j.title, 60)}${j.notes ? ` — ${clip(j.notes, 160)}` : ''}`);
  }
  return out;
}

/**
 * The briefing text. `plot` is { name, settings, beds, plants } as the app holds it;
 * `extras` is what only the app knows; `question` is the latest user message.
 */
function buildBriefing({ plot, extras = {}, question = '' }, cat, now = Date.now()) {
  const lines = [];
  const today = new Date(now);
  lines.push(`TODAY: ${today.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' })}`);

  const s = summarisePlots([plot], cat, now);
  const p = s.plots[0];
  lines.push(`PLOT: "${clip(p.name, 60)}"${p.size ? `, ${p.size}` : ''}, ${p.bedCount} beds, ${p.cropCount} plantings`);
  const where = extras.location || p.location;
  lines.push(where ? `LOCATION: ${clip(where, 100)}` : 'LOCATION: not set (assume southern England)');

  if (extras.weather) {
    const w = extras.weather;
    lines.push(`WEATHER NOW: ${w.temp}°C, ${clip(w.condition, 40)}${w.wind != null ? `, wind ${w.wind} km/h` : ''}`);
  }
  const days = list(extras.forecast, 4);
  if (days.length) {
    lines.push(`NEXT DAYS: ${days.map((d) => `${d.date} ${clip(d.condition, 24)} ${d.min}–${d.max}°C rain ${d.precip}%`).join(' | ')}`);
  }
  if (extras.frost && (extras.frost.last || extras.frost.first)) {
    lines.push(`FROST (this plot): last spring frost about ${monthDay(extras.frost.last) || 'n/a'}, first autumn frost about ${monthDay(extras.frost.first) || 'n/a'}`);
  }

  lines.push('BEDS AND CROPS:');
  if (!p.beds.length) lines.push('- (nothing planted yet)');
  const byName = new Map([...cat.values()].map((r) => [r.name, r]));
  // Beds the app marks as under glass or a cover (their names may not say so).
  const coveredBeds = new Set((Array.isArray(plot.beds) ? plot.beds : []).filter((b) => b && b.coverType && b.coverType !== 'outdoor').map((b) => b.name).filter(Boolean));
  let planned = false;
  for (const b of p.beds.slice(0, 40)) {
    const crops = b.crops.map((c) => {
      if (plannedNotGrowing(byName.get(c.crop), c.plantedFrom, b.bed, extras.frost, coveredBeds)) {
        planned = true;
        return `${c.crop} ×${c.quantity} (placed ${c.plantedFrom}, in the frost season and not frost-hardy: PLANNED FOR NEXT SEASON, not growing yet)`;
      }
      return `${c.crop} ×${c.quantity} (${c.status}${c.plantedFrom ? `, in since ${c.plantedFrom}` : ''})`;
    });
    lines.push(`- ${clip(b.bed, 50)}: ${crops.join(', ')}`);
  }
  if (planned) {
    lines.push('NOTE: crops marked PLANNED FOR NEXT SEASON are a layout for the coming year, not plants in the ground. Give no care jobs for them (watering in, supports, feeding, pest checks) and ignore app jobs about them. If useful, say when they can really be sown or go out, from the sowing months in the crop reference below; never suggest sowing them earlier than that.');
  }
  if (s.readyToHarvest.length) lines.push(`LIKELY READY TO HARVEST: ${s.readyToHarvest.join(', ')}`);

  const jobs = list(extras.tasks).map((t) => clip(t, 90));
  if (jobs.length) lines.push(`THIS WEEK'S JOBS (from the app): ${jobs.join('; ')}`);
  const alerts = list(extras.alerts, 6).map((a) => clip(a, 110));
  if (alerts.length) lines.push(`TODAY'S ALERTS: ${alerts.join('; ')}`);

  lines.push(...recordLines(plot, extras.records, now));

  // Allotment Buddy's month-by-month guide — the general rhythm of a UK plot this
  // month. Check this first for seasonal advice, then tailor it to the beds above.
  const mg = extras.monthGuide;
  if (mg && (mg.summary || (Array.isArray(mg.jobs) && mg.jobs.length))) {
    lines.push('');
    lines.push(`THIS MONTH ON THE PLOT — ${mg.name || ''} (Allotment Buddy's month-by-month guide; check this first):`.trim());
    if (mg.summary) lines.push(clip(mg.summary, 240));
    const mj = list(mg.jobs, 10).map((t) => clip(t, 120));
    if (mj.length) lines.push(`Typical jobs this month: ${mj.join('; ')}`);
  }

  // Grounding: crops in the plot first, then any named in the question.
  const ids = new Set();
  const ref = [];
  const add = (rec) => { if (rec && !ids.has(rec.id) && ref.length < MAX_REFERENCE_CROPS) { ids.add(rec.id); ref.push(rec); } };
  for (const rec of cropsMentioned(question, cat)) add(rec);
  for (const pl of Array.isArray(plot.plants) ? plot.plants : []) add(cat.get(pl.plantId));
  // Then crops they hold seed for, so "what can I sow?" is answered from the app's dates.
  const seedNames = list(extras.records && extras.records.seeds, 30).map((sd) => sd.name).join(', ');
  for (const rec of cropsMentioned(seedNames, cat)) add(rec);
  if (ref.length) {
    lines.push('');
    lines.push('CROP REFERENCE (Allotment Buddy\'s own data — treat as correct):');
    for (const rec of ref) lines.push(referenceLine(rec));
  }

  // Deduped problems across the crops above, with Allotment Buddy's organic-first
  // fixes — so the assistant checks these before improvising a remedy.
  const seen = new Set();
  const probs = [];
  for (const rec of ref) {
    for (const pr of Array.isArray(rec.commonProblems) ? rec.commonProblems : []) {
      if (pr && pr.name && !seen.has(pr.name) && probs.length < 12) { seen.add(pr.name); probs.push(pr); }
    }
  }
  if (probs.length) {
    lines.push('');
    lines.push('COMMON PROBLEMS TO WATCH (Allotment Buddy\'s organic-first fixes; check these first):');
    for (const pr of probs) lines.push(`- ${pr.name}${pr.category ? ` (${pr.category})` : ''}: ${clip(pr.fix || '', 140)}`);
  }
  return lines.join('\n');
}

module.exports = { buildBriefing, cropsMentioned, referenceLine, monthDay, plannedNotGrowing };
