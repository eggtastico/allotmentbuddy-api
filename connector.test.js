const { test } = require('node:test');
const assert = require('node:assert');
const { cropStatus, summarisePlots, bedOfPlant } = require('./connector');

const DAY = 86400000;
const now = Date.parse('2026-07-01T00:00:00Z');
const cat = new Map([
  ['tomato', { id: 'tomato', name: 'Tomato', daysToHarvest: 80, sowOutdoors: 'May', harvest: 'Jul-Oct' }],
  ['carrot', { id: 'carrot', name: 'Carrot', daysToHarvest: 70, sowOutdoors: 'Mar-Jul', harvest: 'Jun-Oct' }],
]);
const iso = (daysAgo) => new Date(now - daysAgo * DAY).toISOString();

test('cropStatus reads days-to-harvest against time in the ground', () => {
  assert.equal(cropStatus(cat.get('tomato'), iso(90), 'established', now), 'likely ready to harvest');
  assert.equal(cropStatus(cat.get('tomato'), iso(72), 'established', now), 'nearly ready'); // 72 >= 80*0.85
  assert.equal(cropStatus(cat.get('tomato'), iso(5), 'established', now), 'recently planted');
  assert.equal(cropStatus(cat.get('tomato'), iso(40), 'established', now), 'growing');
  assert.equal(cropStatus(cat.get('tomato'), iso(90), 'harvested', now), 'harvested');
  assert.equal(cropStatus(undefined, iso(90), 'established', now), 'growing'); // unknown crop, no dth
});

test('bedOfPlant matches by parent and grid rectangle', () => {
  const beds = [{ id: 'b1', name: 'Bed 1', x: 0, y: 0, widthCells: 4, heightCells: 4 }];
  assert.equal(bedOfPlant(beds, { x: 1, y: 1 }).id, 'b1');
  assert.equal(bedOfPlant(beds, { x: 9, y: 9 }), undefined);
});

test('summarisePlots groups by bed and crop, counts quantity, flags ready crops', () => {
  const plots = [{
    name: 'Home plot',
    settings: { widthM: 5, heightM: 3, location: { address: 'Leeds' } },
    beds: [{ id: 'b1', name: 'Bed 1', x: 0, y: 0, widthCells: 10, heightCells: 10 }],
    plants: [
      { plantId: 'tomato', x: 1, y: 1, plantedAt: iso(90), stage: 'established', quantity: 2 },
      { plantId: 'tomato', x: 2, y: 2, plantedAt: iso(90), stage: 'established' }, // qty defaults 1
      { plantId: 'carrot', x: 3, y: 3, plantedAt: iso(5), stage: 'young', quantity: 10 },
    ],
  }];
  const { plots: out, readyToHarvest } = summarisePlots(plots, cat, now);
  assert.equal(out.length, 1);
  assert.equal(out[0].size, '5m × 3m');
  assert.equal(out[0].location, 'Leeds');
  assert.equal(out[0].cropCount, 3);
  const bed = out[0].beds.find((b) => b.bed === 'Bed 1');
  const tom = bed.crops.find((c) => c.crop === 'Tomato');
  assert.equal(tom.quantity, 3); // 2 + 1
  assert.equal(tom.status, 'likely ready to harvest');
  const car = bed.crops.find((c) => c.crop === 'Carrot');
  assert.equal(car.quantity, 10);
  assert.equal(car.status, 'recently planted');
  assert.deepEqual(readyToHarvest, ['Tomato']);
});

test('summarisePlots falls back to the id when a crop is not in the catalogue', () => {
  const plots = [{
    name: 'x', settings: {},
    beds: [{ id: 'b1', name: 'B', x: 0, y: 0, widthCells: 5, heightCells: 5 }],
    plants: [{ plantId: 'mystery-herb', x: 1, y: 1, plantedAt: iso(3), stage: 'young' }],
  }];
  const { plots: out } = summarisePlots(plots, cat, now);
  assert.equal(out[0].beds[0].crops[0].crop, 'mystery-herb');
});
