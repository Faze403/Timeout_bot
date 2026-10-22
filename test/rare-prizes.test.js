const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { RULES, DRAW_PRIZES, drawPrize } = require('../src/economy-rules');
const { drawPrizeCounts } = require('../src/draw-sampler');
const { EconomyStore } = require('../src/economy-store');

const ticket = (id) => DRAW_PRIZES.slice(0, DRAW_PRIZES.findIndex((prize) => prize.id === id))
  .reduce((sum, prize) => sum + prize.weight, 0);

test('rare odds are exactly one in one quintillion and one in 80 quintillion tickets as configured', () => {
  const denominator = BigInt(RULES.drawRange) * BigInt(RULES.rarePrizeGate);
  assert.equal(denominator / 80n, 1_000_000_000_000_000_000n);
  assert.equal(denominator, 80_000_000_000_000_000_000n);
  assert.equal(DRAW_PRIZES.find((prize) => prize.id === 'meal').percent, '0.0000000000000001%');
  assert.equal(DRAW_PRIZES.find((prize) => prize.id === 'steam').percent, '0.00000000000000000125%');
});

test('both rare prizes require gate zero and every failed or invalid gate is handled explicitly', () => {
  for (const id of ['meal', 'steam']) {
    assert.equal(drawPrize(ticket(id), (range) => {
      assert.equal(range, RULES.rarePrizeGate);
      return 0;
    }).id, id);
    for (const gate of [1, RULES.rarePrizeGate - 1]) {
      assert.equal(drawPrize(ticket(id), () => gate).id, 'blank');
    }
    for (const gate of [-1, RULES.rarePrizeGate, 0.5, NaN, Infinity]) {
      assert.throws(() => drawPrize(ticket(id), () => gate), /rare prize/);
    }
  }
  assert.equal(drawPrize(ticket('shield'), () => assert.fail('Common prizes need no extra roll.')).id, 'shield');
});

test('small batches independently gate each candidate and move failures to blanks', () => {
  const candidates = ['meal', 'meal', 'steam', 'steam'];
  const gates = [0, 1, 0, RULES.rarePrizeGate - 1];
  const counts = drawPrizeCounts(4, (range) => range === RULES.drawRange
    ? ticket(candidates.shift()) : gates.shift());
  assert.equal(counts.meal, 1);
  assert.equal(counts.steam, 1);
  assert.equal(counts.blank, 2);
  assert.equal(candidates.length, 0);
  assert.equal(gates.length, 0);
});

test('large batches thin both candidate counts and conserve the entire batch including failed gates', () => {
  const count = 20_000;
  let candidateIndex = 0;
  const rareCalls = [];
  const counts = drawPrizeCounts(count, () => assert.fail('Large batches must not iterate tickets.'), (trials, probability) => {
    if (probability === 1 / RULES.rarePrizeGate) {
      rareCalls.push([trials, probability]);
      return rareCalls.length === 1 ? 1 : 0;
    }
    const prize = DRAW_PRIZES[candidateIndex++];
    return prize.id === 'blank' ? count - 9 : prize.id === 'meal' ? 8 : 0;
  });
  assert.deepEqual(rareCalls, [[8, 1 / RULES.rarePrizeGate], [1, 1 / RULES.rarePrizeGate]]);
  assert.equal(counts.meal, 1);
  assert.equal(counts.steam, 0);
  assert.equal(counts.blank, count - 1);
  assert.equal(Object.values(counts).reduce((sum, value) => sum + value, 0), count);
});

test('failed rare gates charge only the draw cost and never create a durable claim', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-rare-prizes-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'economy.json');
  const store = new EconomyStore(file);
  store.adjustPoints('guild', 'member', 'set', 200, 'owner', 'seed');
  for (const id of ['meal', 'steam']) {
    const result = store.draw('guild', 'member', ticket(id), id, new Date(), { randomInteger: () => 1 });
    assert.equal(result.prize, 'blank');
  }
  const restored = new EconomyStore(file);
  assert.equal(restored.getWallet('guild', 'member').balance, 0);
  assert.equal(restored.getPrizes('guild').length, 0);
});
