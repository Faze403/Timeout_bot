const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { ECONOMY_COMMANDS } = require('../src/economy-ui');
const { RULES, DRAW_PRIZES } = require('../src/economy-rules');
const { drawPrizeCounts } = require('../src/draw-sampler');
const { createHarness } = require('../test-support/bot-harness');

const clock = new Date('2026-10-15T04:00:00Z');
function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-multi-draw-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  return { store, filePath, ...createHarness({ economyStore: store, now: () => clock, ...options }) };
}
function seed(store, amount, userId = 'member') {
  store.adjustPoints('guild', userId, 'set', amount, 'owner', `seed-${userId}`, clock);
}
function button(harness, start, cancel = false, userId = start.user.id) {
  const click = harness.createInteraction('뽑기', { userId });
  click.isChatInputCommand = () => false;
  click.isButton = () => true;
  click.customId = start.replies[0].components[0].components[cancel ? 1 : 0].data.custom_id;
  return click;
}

test('draw command keeps affordable integer counts and gambling is no longer registered', () => {
  const draw = ECONOMY_COMMANDS.find((command) => command.name === '뽑기').toJSON();
  assert.equal(draw.options[0].name, '연차');
  assert.equal(draw.options[0].min_value, 1);
  assert.equal(draw.options[0].max_value, Math.floor(Number.MAX_SAFE_INTEGER / RULES.drawCost));
  assert.ok(!draw.options[0].required);
  assert.equal(ECONOMY_COMMANDS.some((command) => command.name === '도박'), false);
});

test('mixed multi-draw commits all rewards and grouped durable claims together, including draws after timeouts', (t) => {
  const { store, filePath } = setup(t);
  seed(store, 1000);
  const tickets = [0, 760_000, 760_001, 776_000, 788_000, 796_000, 799_200, 799_201, 799_999, 799_999];
  let calls = 0;
  const result = store.drawMany('guild', 'member', tickets.length, 'batch', clock, {
    randomInteger(range) {
      if (range === RULES.rarePrizeGate) return 0;
      assert.equal(range, RULES.drawRange);
      return tickets[calls++];
    },
  });
  assert.equal(calls, 10);
  assert.equal(result.cost, 1000);
  assert.equal(result.payout, 1700);
  assert.equal(result.balance, 1700);
  assert.deepEqual(result.counts, { blank: 1, loss10: 0, loss20: 0, loss50: 0, loss100: 0,
    meal: 0, steal: 0, robbed: 0, 'random-timeout': 0,
    timeout: 2, small: 1, big: 1, consolation: 1, shield: 2, steam: 2 });
  const restored = new EconomyStore(filePath);
  assert.equal(restored.getWallet('guild', 'member').shields, 2);
  assert.equal(restored.getWallet('guild', 'member').receipts.at(-1).count, 10);
  const claims = restored.getPrizes('guild');
  assert.equal(claims.length, 2);
  assert.ok(claims.every((prize) => prize.quantity === 2));
  const timeout = claims.find((prize) => prize.type === 'timeout');
  assert.equal(timeout.endsAt, clock.getTime() + RULES.prizeTimeoutMs);
  assert.equal(timeout.cost, 200);
  assert.throws(() => restored.drawMany('guild', 'member', 1, 'blocked', clock), /타임아웃/);
  assert.equal(restored.settlePrize('guild', timeout.id, 'refunded', 'owner', clock).balance, 1900);
  assert.throws(() => restored.settlePrize('guild', timeout.id, 'refunded', 'owner', clock), /이미 처리/);
  assert.throws(() => restored.drawMany('guild', 'member', 10, 'batch', clock), /이미 처리/);
});

test('invalid or unaffordable counts never roll, debit or save a partial batch', (t) => {
  const { store } = setup(t);
  seed(store, 100);
  const snapshot = structuredClone(store.data);
  for (const count of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => store.drawMany('guild', 'member', count, `bad-${count}`, clock), /연차/);
  }
  assert.throws(() => store.drawMany('guild', 'member', 2, 'poor', clock, {
    randomInteger() { assert.fail('The entire cost must be affordable before rolling.'); },
  }), /부족.*최대 1연차/);
  assert.deepEqual(store.data, snapshot);
});

test('multi-draw disk errors preserve balances, shields and claims in memory and on disk', (t) => {
  const { store, filePath } = setup(t);
  seed(store, 1000);
  const snapshot = structuredClone(store.data);
  const save = store.save;
  store.save = () => { throw new Error('Disk full'); };
  assert.throws(() => store.drawMany('guild', 'member', 10, 'failed', clock, { randomInteger: () => 799_999 }), /Disk full/);
  assert.deepEqual(store.data, snapshot);
  assert.deepEqual(new EconomyStore(filePath).data, snapshot);
  store.save = save;
});

test('owner multi-draw converts every timeout and Steam reward to points', (t) => {
  const { store } = setup(t);
  seed(store, 1000, 'owner');
  let index = 0;
  const result = store.drawMany('guild', 'owner', 10, 'batch', clock, {
    ownerId: 'owner', randomInteger: (range) => range === RULES.rarePrizeGate ? 0 : index++ < 5 ? 760_000 : 799_999,
  });
  assert.equal(result.balance, 51_000);
  assert.equal(result.counts.timeout, 5);
  assert.equal(result.counts.steam, 5);
  assert.equal(store.getPrizes('guild').length, 0);
});

test('a whole maximum-size wallet can be drawn without per-ticket storage or iteration', { timeout: 10_000 }, (t) => {
  const { store, filePath } = setup(t);
  seed(store, Number.MAX_SAFE_INTEGER);
  const count = Math.floor(Number.MAX_SAFE_INTEGER / RULES.drawCost);
  const counts = drawPrizeCounts(count);
  assert.equal(Object.values(counts).reduce((sum, value) => sum + value, 0), count);
  assert.ok(Object.values(counts).every((value) => Number.isSafeInteger(value) && value >= 0));
  assert.deepEqual(Object.keys(counts), DRAW_PRIZES.map((prize) => prize.id));
  const result = store.drawMany('guild', 'member', count, 'huge', clock);
  assert.equal(result.count, count);
  assert.equal(result.cost, count * RULES.drawCost);
  assert.ok(Number.isSafeInteger(result.balance));
  assert.ok(fs.statSync(filePath).size < 10_000);
  assert.equal(new EconomyStore(filePath).getWallet('guild', 'member').balance, result.balance);
});

test('10, 90 and 1001 draws confirm total costs, publish one summary and consume repeated clicks only once', async (t) => {
  for (const count of [10, 90, 1001]) {
    await t.test(`${count} draws`, async (subtest) => {
      const harness = setup(subtest, { economyRoll: 776_000 });
      seed(harness.store, count * RULES.drawCost);
      const start = harness.createInteraction('뽑기', { count });
      await harness.interact(start);
      assert.match(start.replies[0].content, new RegExp(`${count.toLocaleString('ko-KR')}연차`));
      assert.equal(harness.store.getWallet('guild', 'member').balance, count * 100);
      const first = button(harness, start);
      const second = button(harness, start);
      await Promise.all([harness.interact(first), harness.interact(second)]);
      const results = first.deliveries.filter((delivery) => !delivery.ephemeral);
      assert.equal(results.length, 1);
      assert.match(results[0].payload.content, /연차 결과/);
      assert.ok(results[0].payload.content.length < 2000);
      assert.equal(harness.store.getWallet('guild', 'member').balance, count * 200);
      assert.equal(harness.store.getWallet('guild', 'member').receipts.filter((receipt) => receipt.type === 'draw').length, 1);
      assert.match(second.replies[0].content, /이미 사용/);
    });
  }
});

test('count errors and balances spent after confirmation remain private and never partially charge', async (t) => {
  const harness = setup(t);
  seed(harness.store, 1000);
  for (const count of [0, -1, 0.5, 11, Number.MAX_SAFE_INTEGER]) {
    const start = harness.createInteraction('뽑기', { count });
    await harness.interact(start);
    assert.ok(start.deliveries.every((delivery) => delivery.ephemeral));
    assert.equal(start.replies[0].components.length, 0);
    assert.equal(harness.store.getWallet('guild', 'member').balance, 1000);
  }
  const start = harness.createInteraction('뽑기', { count: 10 });
  await harness.interact(start);
  harness.store.gamble('guild', 'member', 100, 0, 1, 'spend', clock);
  const click = button(harness, start);
  await harness.interact(click);
  assert.match(click.replies.at(-1).content, /뽑기 포인트가 부족/);
  assert.ok(click.deliveries.every((delivery) => delivery.ephemeral));
  assert.equal(harness.store.getWallet('guild', 'member').balance, 900);
});

test('batch cancellation and other-user clicks preserve the entire cost', async (t) => {
  const harness = setup(t);
  seed(harness.store, 9000);
  const start = harness.createInteraction('뽑기', { count: 90 });
  await harness.interact(start);
  const stolen = button(harness, start, false, 'other');
  await harness.interact(stolen);
  assert.match(stolen.replies[0].content, /본인만/);
  await harness.interact(button(harness, start, true));
  assert.equal(harness.store.getWallet('guild', 'member').balance, 9000);
});

test('many timeout wins apply only one 24-hour timeout and keep every draw result', async (t) => {
  const harness = setup(t, { economyRoll: 760_000 });
  seed(harness.store, 9000);
  const start = harness.createInteraction('뽑기', { count: 90 });
  await harness.interact(start);
  const click = button(harness, start);
  await harness.interact(click);
  assert.equal(harness.calls.timeouts.length, 1);
  assert.equal(harness.calls.timeouts[0].endsAt, clock.getTime() + RULES.prizeTimeoutMs);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 0);
  assert.equal(harness.store.getPrizes('guild')[0].quantity, 90);
  assert.equal(harness.store.getPrizes('guild')[0].status, 'fulfilled');
  assert.match(click.replies.at(-1).content, /시간은 중첩되지 않습니다/);
});

test('failed batch timeouts refund only their combined draw costs once', async (t) => {
  const harness = setup(t, { economyRoll: 760_000, timeoutError: new Error('Missing Permissions') });
  seed(harness.store, 1000);
  const start = harness.createInteraction('뽑기', { count: 10 });
  await harness.interact(start);
  const click = button(harness, start);
  await harness.interact(click);
  assert.match(click.replies.at(-1).content, /1,000P 환불/);
  const prize = harness.store.getPrizes('guild')[0];
  assert.equal(new EconomyStore(harness.filePath).getPrizes('guild')[0].cost, 1000);
  const refund = harness.createInteraction('경품', { userId: 'owner', subcommand: '처리', prizeId: prize.id, prizeAction: 'refunded' });
  await harness.interact(refund);
  assert.match(refund.replies[0].content, /1,000P를 환불/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 1000);
});

test('grouped Steam rewards retain quantities in public results and private wallet details', async (t) => {
  const harness = setup(t, { economyRoll: 799_999 });
  seed(harness.store, 1000);
  const start = harness.createInteraction('뽑기', { count: 10 });
  await harness.interact(start);
  const click = button(harness, start);
  await harness.interact(click);
  assert.match(click.replies.at(-1).content, /게임권 \*\*10장/);
  const wallet = harness.createInteraction('포인트');
  await harness.interact(wallet);
  assert.match(wallet.replies[0].content, /지급 대기 10건/);
  const prize = harness.store.getPrizes('guild')[0];
  harness.store.settlePrize('guild', prize.id, 'fulfilled', 'owner', clock);
  const fulfilled = harness.createInteraction('포인트');
  await harness.interact(fulfilled);
  assert.match(fulfilled.replies[0].content, /지급 완료 10건/);
});

test('maximum bets settle exactly and balance overflow is rejected for both outcomes before any change', (t) => {
  const { store, filePath } = setup(t);
  const amount = RULES.maximumBet;
  seed(store, amount);
  const win = store.gamble('guild', 'member', amount, 0, 0, 'maximum-win', clock);
  assert.equal(win.balance, amount * 2);
  assert.equal(win.payout, amount * 2);
  seed(store, amount, 'loser');
  assert.equal(store.gamble('guild', 'loser', amount, 0, 1, 'maximum-loss', clock).balance, 0);
  assert.equal(new EconomyStore(filePath).getWallet('guild', 'member').balance, amount * 2);
  seed(store, Number.MAX_SAFE_INTEGER, 'full');
  const before = store.getWallet('guild', 'full');
  for (const outcome of [0, 1]) {
    assert.throws(() => store.gamble('guild', 'full', 10, 0, outcome, `overflow-${outcome}`, clock), /당첨 후 잔액/);
    assert.deepEqual(store.getWallet('guild', 'full'), before);
  }
  seed(store, Number.MAX_SAFE_INTEGER - 10, 'boundary');
  assert.equal(store.gamble('guild', 'boundary', 10, 0, 0, 'boundary-win', clock).balance, Number.MAX_SAFE_INTEGER);
});
