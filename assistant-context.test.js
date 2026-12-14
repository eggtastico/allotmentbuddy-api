const { test } = require('node:test');
const assert = require('node:assert');
const { buildBriefing, cropsMentioned, monthDay } = require('./assistant-context');

const cat = new Map([
  ['tomato', { id: 'tomato', name: 'Tomato', sowIndoors: 'Feb-Mar', harvest: 'Jul-Oct', daysToHarvest: 80, spacingCm: 60,
    frostHardiness: 'tender', companions: [{ id: 'basil', name: 'Basil' }], enemies: [{ id: 'fennel', name: 'Herb Fennel', reason: 'inhibits growth' }],
    tips: 'Pinch out side shoots.',
    growingFacts: { sowDepthCm: 1, depthNote: 'sow indoors', rowSpacingCm: 60, soilPh: '5.5–7.0', storage: 'Eat fresh or bottle; freezes as sauce.' },
    commonProblems: [
      { name: 'Potato & tomato blight', category: 'disease', symptom: 'Brown patches spread fast.', fix: 'Pull up and bin affected plants.' },
      { name: 'Blossom end rot', category: 'disorder', symptom: 'Sunken patch at the fruit base.', fix: 'Water steadily; remove affected fruit.' },
    ] }],
  ['broad-bean', { id: 'broad-bean', name: 'Broad Bean', sowOutdoors: 'Oct-Nov, Feb-Apr', harvest: 'Jun-Jul', daysToHarvest: 90, spacingCm: 20, frostHardiness: 'hardy' }],
  ['garlic', { id: 'garlic', name: 'Garlic', sowOutdoors: 'Oct-Dec', harvest: 'Jun-Jul', spacingCm: 15 }],
  ['strawberry', { id: 'strawberry', name: 'Strawberry', harvest: 'Jun-Jul' }],
]);

const now = Date.parse('2026-12-13T10:00:00Z');
const plot = {
  name: 'My Allotment',
  settings: { widthM: 10, heightM: 12 },
  beds: [{ id: 'b1', name: 'Tomatoes', x: 0, y: 0, widthCells: 4, heightCells: 2 }],
  plants: [{ id: 'p1', plantId: 'tomato', x: 1, y: 1, quantity: 3, plantedAt: '2026-08-01T00:00:00Z', stage: 'growing' }],
};

test('the briefing says what is where, what is ready, and the live conditions', () => {
  const text = buildBriefing({
    plot,
    extras: {
      location: 'Leeds', weather: { temp: 6, condition: 'Drizzle', wind: 12 },
      forecast: [{ date: '2026-12-14', condition: 'Rain', min: 2, max: 7, precip: 80 }],
      frost: { last: '04-28', first: '10-30' },
      tasks: ['Net the brassicas'], alerts: ['Frost tonight: cover tender plants'],
    },
    question: 'What should I do this week?',
  }, cat, now);
  assert.match(text, /PLOT: "My Allotment", 10m × 12m, 1 beds, 1 plantings/);
  assert.match(text, /LOCATION: Leeds/);
  assert.match(text, /WEATHER NOW: 6°C, Drizzle, wind 12 km\/h/);
  assert.match(text, /2026-12-14 Rain 2–7°C rain 80%/);
  assert.match(text, /last spring frost about 28 Apr, first autumn frost about 30 Oct/);
  assert.match(text, /- Tomatoes: Tomato ×3 \(likely ready to harvest, in since 2026-08-01\)/);
  assert.match(text, /LIKELY READY TO HARVEST: Tomato/);
  assert.match(text, /THIS WEEK'S JOBS \(from the app\): Net the brassicas/);
  assert.match(text, /TODAY'S ALERTS: Frost tonight/);
});

test('crops in the plot are grounded with their reference facts', () => {
  const text = buildBriefing({ plot, question: '' }, cat, now);
  assert.match(text, /CROP REFERENCE/);
  assert.match(text, /- Tomato: sow indoors Feb-Mar; harvest Jul-Oct; ~80 days to harvest; spacing 60cm; tender; sow 1cm deep; rows 60cm apart; pH 5\.5–7\.0; store: Eat fresh or bottle; freezes as sauce\.; watch for Potato & tomato blight, Blossom end rot; grows well with Basil; keep away from Herb Fennel \(inhibits growth\); tip: Pinch out side shoots\./);
});

test('crops named in the question are grounded too, plurals included, and listed first', () => {
  const text = buildBriefing({ plot, question: 'Can I still plant garlic and broad beans?' }, cat, now);
  const ref = text.slice(text.indexOf('CROP REFERENCE'));
  const order = ['Garlic', 'Broad Bean', 'Tomato'].map((n) => ref.indexOf(`- ${n}:`));
  assert.ok(order.every((i) => i > 0), 'all three grounded');
  assert.ok(order[0] < order[2] && order[1] < order[2], 'asked-about crops come before plot crops');
});

test('cropsMentioned matches whole words and plural forms only', () => {
  const names = (t) => cropsMentioned(t, cat).map((r) => r.id).sort();
  assert.deepEqual(names('strawberries and tomatoes'), ['strawberry', 'tomato']);
  assert.deepEqual(names('Garlic!'), ['garlic']);
  assert.deepEqual(names('tomatillo'), []);
  assert.deepEqual(names(''), []);
});

test('an empty plot and missing extras still give a sensible briefing', () => {
  const text = buildBriefing({ plot: { name: 'New', settings: {}, beds: [], plants: [] } }, cat, now);
  assert.match(text, /nothing planted yet/);
  assert.match(text, /LOCATION: not set/);
  assert.doesNotMatch(text, /CROP REFERENCE/);
  assert.equal(monthDay('11-05'), '5 Nov');
});

test("the month-by-month guide is included when the app sends it", () => {
  const text = buildBriefing({
    plot: { name: 'Plot', settings: {}, beds: [], plants: [] },
    extras: { monthGuide: { name: 'December', summary: 'Winter brassicas at their peak.', jobs: ['Pull leeks and roots', 'Prune apple and pear trees'] } },
    question: '',
  }, cat, now);
  assert.match(text, /THIS MONTH ON THE PLOT — December/);
  assert.match(text, /Winter brassicas at their peak\./);
  assert.match(text, /Typical jobs this month: Pull leeks and roots; Prune apple and pear trees/);
});

test('crop reference carries growing facts and a watch-for list', () => {
  const text = buildBriefing({ plot, question: '' }, cat, now);
  assert.match(text, /sow 1cm deep; rows 60cm apart; pH 5\.5–7\.0; store: Eat fresh/);
  assert.match(text, /watch for Potato & tomato blight, Blossom end rot/);
});

test('a deduped problems-to-watch block gives the organic-first fixes', () => {
  const text = buildBriefing({ plot, question: '' }, cat, now);
  assert.match(text, /COMMON PROBLEMS TO WATCH \(Allotment Buddy's organic-first fixes; check these first\):/);
  assert.match(text, /- Potato & tomato blight \(disease\): Pull up and bin affected plants\./);
  assert.match(text, /- Blossom end rot \(disorder\): Water steadily; remove affected fruit\./);
});

test('no problems block when crops carry none', () => {
  const text = buildBriefing({ plot: { name: 'P', settings: {}, beds: [], plants: [{ id: 'x', plantId: 'strawberry' }] }, question: '' }, cat, now);
  assert.doesNotMatch(text, /COMMON PROBLEMS TO WATCH/);
});

test("the gardener's records: seeds by use-by, past seasons, harvests, problems and notes", () => {
  const withHistory = { ...plot, beds: [{ ...plot.beds[0], rotationHistory: [{ year: 2025, group: 'legumes' }, { year: 2026, group: 'solanaceae' }] }] };
  const text = buildBriefing({
    plot: withHistory,
    extras: {
      records: {
        seeds: [
          { name: 'Broad Bean', variety: 'Aquadulce', qty: 1, expiry: '2026-06-30' },
          { name: 'Garlic', qty: 2, expiry: '2027-03-01' },
          { name: 'Mystery packet' },
        ],
        harvests: [{ crop: 'Tomato', times: 6, kg: 4.2, quality: 3, last: '2026-09-20', note: 'split after heavy rain' }],
        pests: [{ date: '2026-08-02', problem: 'Blight', crop: 'Tomato', severity: 'high', resolved: false, treatment: 'removed leaves' }],
        journal: [{ date: '2026-11-30', title: 'Dug in manure', notes: 'Bed 1 only' }],
      },
    },
    question: 'What can I sow?',
  }, cat, now);
  assert.match(text, /SEED PACKETS THEY HAVE \(soonest to expire first\):/);
  assert.match(text, /- Broad Bean 'Aquadulce' ×1, EXPIRED 2026-06-30/);
  assert.match(text, /- Garlic ×2, use by 2027-03-01 \(soon\)/);
  assert.match(text, /- Mystery packet, no use-by date/);
  assert.match(text, /PAST SEASONS[^\n]*\n- Tomatoes: 2026 solanaceae, 2025 legumes/);
  assert.match(text, /- Tomato: 6 picks, 4\.2 kg, quality 3\/5, last 2026-09-20 — "split after heavy rain"/);
  assert.match(text, /- 2026-08-02: Blight on Tomato \(high, ongoing\); treated with removed leaves/);
  assert.match(text, /- 2026-11-30: Dug in manure — Bed 1 only/);
  // Crops they hold seed for are grounded in the crop reference too.
  assert.match(text, /- Broad Bean: sow outdoors Oct-Nov, Feb-Apr/);
  assert.match(text, /- Garlic: sow outdoors Oct-Dec/);
});

test('no records, no record sections', () => {
  const text = buildBriefing({ plot, extras: {}, question: '' }, cat, now);
  assert.doesNotMatch(text, /SEED PACKETS|PAST SEASONS|HARVESTS LOGGED|PROBLEMS THEY LOGGED|JOURNAL/);
});

test('a tender crop placed outdoors in winter is briefed as next season’s plan, not a growing crop', () => {
  const winter = {
    ...plot,
    beds: [
      { id: 'b1', name: 'Tomatoes', x: 0, y: 0, widthCells: 4, heightCells: 2 },
      { id: 'b2', name: 'Greenhouse bed', x: 6, y: 0, widthCells: 2, heightCells: 2 },
      { id: 'b3', name: 'Beans', x: 0, y: 4, widthCells: 4, heightCells: 2 },
    ],
    plants: [
      { id: 'p1', plantId: 'tomato', x: 1, y: 1, quantity: 3, plantedAt: '2026-12-13T09:00:00Z', stage: 'growing' },
      { id: 'p2', plantId: 'tomato', x: 7, y: 1, quantity: 1, plantedAt: '2026-12-13T09:00:00Z', stage: 'growing' },
      { id: 'p3', plantId: 'broad-bean', x: 1, y: 5, quantity: 6, plantedAt: '2026-11-20T09:00:00Z', stage: 'growing' },
    ],
  };
  const text = buildBriefing({ plot: winter, extras: { frost: { last: '04-17', first: '10-28' } } }, cat, now);
  assert.match(text, /- Tomatoes: Tomato ×3 \(placed 2026-12-13, .*PLANNED FOR NEXT SEASON/);
  assert.doesNotMatch(text, /- Greenhouse bed: .*PLANNED/, 'under cover it may well be growing');
  assert.doesNotMatch(text, /- Beans: .*PLANNED/, 'broad beans are hardy and sown in autumn');
  assert.match(text, /NOTE: crops marked PLANNED FOR NEXT SEASON/);

  const summer = buildBriefing({ plot }, cat, now);
  assert.doesNotMatch(summer, /PLANNED FOR NEXT SEASON/, 'planted in August, it is a real crop');
});

test('sowings that failed to come up are in the briefing; ones that came up are not', () => {
  const withGerm = { ...plot, settings: { ...plot.settings, germination: [
    { plantId: 'parsnip', sown: '2026-04-02', result: 'none', at: '2026-05-10T10:00:00Z', placedIds: ['a'] },
    { plantId: 'carrot', sown: '2026-04-02', result: 'patchy', at: '2026-05-01T10:00:00Z', placedIds: ['b'] },
    { plantId: 'beetroot', sown: '2026-04-02', result: 'up', at: '2026-04-20T10:00:00Z', placedIds: ['c'] },
  ] } };
  const text = buildBriefing({ plot: withGerm }, cat, now);
  assert.match(text, /SOWINGS THAT STRUGGLED \(2 of the last 3 they answered about\):/);
  assert.match(text, /- parsnip sown 2026-04-02: did not come up/);
  assert.match(text, /- carrot sown 2026-04-02: came up patchy/);
  assert.doesNotMatch(text, /beetroot sown/);
  assert.doesNotMatch(buildBriefing({ plot }, cat, now), /SOWINGS THAT STRUGGLED/);
});

test('a tender crop put out a few weeks early, or in a bed marked as covered, is taken as growing', () => {
  const april = { ...plot, plants: [{ id: 'p1', plantId: 'tomato', x: 1, y: 1, quantity: 3, plantedAt: '2027-04-01T09:00:00Z', stage: 'seedling' }] };
  assert.doesNotMatch(buildBriefing({ plot: april, extras: { frost: { last: '04-17', first: '10-28' } } }, cat, Date.parse('2027-04-05T10:00:00Z')), /PLANNED/);
  const covered = { ...plot, beds: [{ ...plot.beds[0], coverType: 'polytunnel' }], plants: [{ ...plot.plants[0], plantedAt: '2026-12-13T09:00:00Z' }] };
  assert.doesNotMatch(buildBriefing({ plot: covered }, cat, now), /PLANNED/);
});
