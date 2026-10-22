const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Collection } = require('discord.js');
const { createEconomyHandler } = require('../src/economy-ui');
const { EconomyStore } = require('../src/economy-store');
const { RULES, DRAW_PRIZES } = require('../src/economy-rules');
const { percentage } = require('../src/draw-events');
const { distributeTargets } = require('../src/draw-sampler');
const { createHarness } = require('../test-support/bot-harness');

const clock = new Date('2026-10-15T04:00:00Z');
const ticket = (id) => DRAW_PRIZES.slice(0, DRAW_PRIZES.findIndex((prize) => prize.id === id))
  .reduce((sum, prize) => sum + prize.weight, 0);
const counts = (overrides) => ({ ...Object.fromEntries(DRAW_PRIZES.map((prize) => [prize.id, 0])), ...overrides });
function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-draw-events-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  return { store, filePath, ...createHarness({ economyStore: store, now: () => clock, ...options }) };
}
function seed(store, userId, amount) {
  store.adjustPoints('guild', userId, 'set', amount, 'owner', `seed-${userId}-${amount}`, clock);
}
async function draw(harness, { userId = 'member', count = 1, configure } = {}) {
  const start = harness.createInteraction('뽑기', { userId, count });
  await harness.interact(start);
  const click = harness.createInteraction('뽑기', { userId });
  click.customId = start.replies[0].components[0].components[0].data.custom_id;
  click.isChatInputCommand = () => false;
  click.isButton = () => true;
  if (configure) configure(click);
  await harness.interact(click);
  return { start, click };
}

test('displayed probabilities include the rare gate and transfer failed rare candidates to blanks', () => {
  assert.equal(DRAW_PRIZES.reduce((sum, prize) => sum + prize.weight, 0), 800_000);
  assert.equal(DRAW_PRIZES.reduce((sum, prize) => sum + Number(prize.percent.slice(0, -1)), 0), 100);
  assert.equal(DRAW_PRIZES.find((prize) => prize.id === 'blank').percent, '70.01012499999999989875%');
  assert.equal(DRAW_PRIZES.find((prize) => prize.id === 'meal').weight, 80);
  for (const prize of DRAW_PRIZES) {
    const rareWeight = DRAW_PRIZES.filter((entry) => entry.rare).reduce((sum, entry) => sum + entry.weight, 0);
    const probability = prize.rare ? prize.weight / RULES.drawRange / RULES.rarePrizeGate
      : prize.id === 'blank' ? (prize.weight + rareWeight * (1 - 1 / RULES.rarePrizeGate)) / RULES.drawRange
        : prize.weight / RULES.drawRange;
    assert.ok(Math.abs(probability * 100 - Number(prize.percent.slice(0, -1))) < 1e-12);
  }
  assert.equal(percentage(Number.MAX_SAFE_INTEGER, 20), Number(BigInt(Number.MAX_SAFE_INTEGER) / 5n));
});

test('all four point losses use the post-cost balance, round down and persist exact deltas', (t) => {
  const { store, filePath } = setup(t);
  for (const [id, expected] of [['loss10', 901], ['loss20', 801], ['loss50', 501], ['loss100', 0]]) {
    seed(store, id, 1101);
    const result = store.draw('guild', id, ticket(id), `draw-${id}`, clock, { ownerId: id });
    assert.equal(result.balance, expected);
    assert.equal(result.ownerReplacement, false);
    assert.equal(result.net, expected - 1101);
    assert.equal(result.events[0].amount, 1001 - expected);
    assert.equal(new EconomyStore(filePath).getWallet('guild', id).balance, expected);
  }
});

test('stealing selects only other current members with points and commits both receipts', (t) => {
  const { store, filePath } = setup(t);
  seed(store, 'member', 1100);
  seed(store, 'other', 1003);
  seed(store, 'departed', 9000);
  const result = store.draw('guild', 'member', ticket('steal'), 'steal', clock, {
    memberIds: ['member', 'other', 'other', 'zero'], randomInteger: () => 0,
  });
  assert.equal(result.balance, 1200);
  assert.equal(result.events[0].targets[0].userId, 'other');
  assert.equal(store.getWallet('guild', 'other').balance, 803);
  assert.equal(store.getWallet('guild', 'departed').balance, 9000);
  const receipt = new EconomyStore(filePath).getWallet('guild', 'other').receipts.at(-1);
  assert.equal(receipt.type, 'draw-steal');
  assert.equal(receipt.delta, -200);
  assert.equal(receipt.counterpartyId, 'member');
  assert.throws(() => store.draw('guild', 'member', ticket('steal'), 'steal', clock), /이미 처리/);
});

test('being robbed gives 20% of the drawer balance to another member even with no wallet', (t) => {
  const { store } = setup(t);
  seed(store, 'member', 1103);
  const result = store.draw('guild', 'member', ticket('robbed'), 'robbed', clock, {
    memberIds: ['member', 'new'], randomInteger: () => 0,
  });
  assert.equal(result.balance, 803);
  assert.equal(store.getWallet('guild', 'new').balance, 200);
  assert.equal(store.getWallet('guild', 'new').receipts.at(-1).type, 'draw-robbed');
});

test('mixed batches apply documented losses then transfers, preserving each counterpart receipt balance', (t) => {
  const { store, filePath } = setup(t);
  seed(store, 'member', 1000);
  seed(store, 'other', 1000);
  const result = store.drawMany('guild', 'member', 2, 'mixed', clock, {
    drawnCounts: counts({ steal: 1, robbed: 1 }), memberIds: ['other'], randomInteger: () => 0,
  });
  assert.equal(result.balance, 800);
  assert.equal(result.net, -200);
  const receipts = new EconomyStore(filePath).getWallet('guild', 'other').receipts.slice(-2);
  assert.deepEqual(receipts.map(({ delta, balance }) => ({ delta, balance })), [
    { delta: -200, balance: 800 }, { delta: 200, balance: 1000 },
  ]);
  seed(store, 'losses', 1500);
  const loss = store.drawMany('guild', 'losses', 4, 'losses', clock, {
    drawnCounts: counts({ loss10: 2, loss20: 1, loss50: 1 }),
  });
  assert.equal(loss.balance, 357); // 1100 → 990 → 891 → 713 → 357.
});

test('missing targets and fractional-point effects are explicit no-ops after paying for the draw', (t) => {
  const { store } = setup(t);
  seed(store, 'member', 304);
  for (const id of ['steal', 'robbed', 'random-timeout']) {
    const result = store.draw('guild', 'member', ticket(id), id, clock);
    assert.equal(result.events[0]?.noEffect ?? result.randomTimeoutNoTarget, 1);
  }
  assert.equal(store.getWallet('guild', 'member').balance, 4);
  seed(store, 'small', 104);
  const small = store.draw('guild', 'small', ticket('robbed'), 'small', clock, { memberIds: ['new'] });
  assert.equal(small.events[0].amount, 0);
  assert.equal(small.balance, 4);
});

test('failed saves and overflowing transfers preserve both wallets and all claims', (t) => {
  const { store, filePath } = setup(t);
  seed(store, 'member', 1000);
  seed(store, 'other', 1000);
  const snapshot = structuredClone(store.data);
  const save = store.save;
  store.save = () => { throw new Error('Disk full'); };
  assert.throws(() => store.drawMany('guild', 'member', 3, 'failed', clock, {
    drawnCounts: counts({ meal: 1, steal: 1, robbed: 1 }), memberIds: ['other'], randomInteger: () => 0,
  }), /Disk full/);
  assert.deepEqual(store.data, snapshot);
  assert.deepEqual(new EconomyStore(filePath).data, snapshot);
  store.save = save;
  seed(store, 'other', Number.MAX_SAFE_INTEGER);
  const full = structuredClone(store.data);
  assert.throws(() => store.draw('guild', 'member', ticket('robbed'), 'overflow', clock, {
    memberIds: ['other'], randomInteger: () => 0,
  }), /저장 가능한 범위/);
  assert.deepEqual(store.data, full);
});

test('maximum-size event batches remain bounded by point balances rather than ticket count', { timeout: 10_000 }, (t) => {
  const { store, filePath } = setup(t);
  seed(store, 'member', Number.MAX_SAFE_INTEGER);
  seed(store, 'other', 1000);
  seed(store, 'dust', 4);
  const count = Math.floor(Number.MAX_SAFE_INTEGER / RULES.drawCost);
  let calls = 0;
  const result = store.drawMany('guild', 'member', count, 'huge', clock, {
    drawnCounts: counts({ steal: count }), memberIds: ['other', 'dust'], randomInteger() { calls += 1; return 0; },
  });
  assert.equal(result.events[0].amount, 996);
  assert.equal(result.balance, 1087);
  assert.ok(calls < 100);
  assert.ok(fs.statSync(filePath).size < 10_000);
  const distributed = distributeTargets(count, ['a', 'b', 'c']);
  assert.equal([...distributed.values()].reduce((sum, value) => sum + value, 0), count);
  assert.ok([...distributed.values()].every(Number.isSafeInteger));
});

test('meal obligations survive restart, including for owners, and only allow fulfilled settlement', (t) => {
  const { store, filePath } = setup(t);
  seed(store, 'owner', 300);
  const result = store.drawMany('guild', 'owner', 3, 'meal', clock, {
    ownerId: 'owner', drawnCounts: counts({ meal: 3 }),
  });
  const restored = new EconomyStore(filePath);
  const [meal] = restored.getPrizes('guild');
  assert.equal(meal.quantity, 3);
  assert.equal(meal.id, result.prizeIds.meal);
  assert.throws(() => restored.settlePrize('guild', meal.id, 'refunded', 'owner', clock), /지원하지/);
  restored.settlePrize('guild', meal.id, 'fulfilled', 'owner', clock);
  assert.equal(new EconomyStore(filePath).getPrizes('guild')[0].status, 'fulfilled');
  assert.throws(() => restored.settlePrize('guild', meal.id, 'fulfilled', 'owner', clock), /이미 처리/);
});

test('random timeout tickets use the selected other member, group repeats, and never reward points or stats', async (t) => {
  const harness = setup(t, { economyRoll: ticket('random-timeout') });
  seed(harness.store, 'member', 200);
  const { start, click } = await draw(harness, { count: 2, configure(interaction) {
    const base = interaction.guild.members;
    base.list = async () => new Collection([
      ['member', { id: 'member', user: { bot: false }, moderatable: true }],
      ['bot', { id: 'bot', user: { bot: true }, moderatable: true }],
      ['owner', { id: 'owner', user: { bot: false }, moderatable: true }],
      ['admin', { id: 'admin', user: { bot: false }, moderatable: false }],
      ['other', { id: 'other', user: { bot: false }, moderatable: true }],
    ]);
  } });
  assert.equal(harness.calls.timeouts.length, 1);
  assert.equal(harness.calls.timeouts[0].userId, 'other');
  assert.equal(harness.calls.timeouts[0].endsAt, clock.getTime() + 60_000);
  assert.equal(harness.calls.records.length, 0);
  const [prize] = new EconomyStore(harness.filePath).getPrizes('guild');
  assert.equal(prize.targetId, 'other');
  assert.equal(prize.quantity, 2);
  assert.equal(prize.status, 'fulfilled');
  assert.equal(harness.store.getWallet('guild', 'other').balance, 0);
  assert.match(click.replies.at(-1).content, /<@other>/);
  assert.ok(start.replies[0].content.length <= 2000);
});

test('failed random timeouts recover the original target and deadline, and refunds go to the drawer once', async (t) => {
  const harness = setup(t, { economyRoll: ticket('random-timeout'), timeoutError: new Error('Missing Permissions') });
  seed(harness.store, 'member', 200);
  const { click } = await draw(harness, { count: 2 });
  const [pending] = new EconomyStore(harness.filePath).getPrizes('guild', { pendingOnly: true });
  assert.equal(pending.type, 'random-timeout');
  assert.equal(pending.cost, 200);
  assert.equal(click.deliveries.at(-1).ephemeral, true);
  const recover = harness.createInteraction('경품', { userId: 'owner', subcommand: '처리', prizeId: pending.id, prizeAction: 'retry' });
  const applied = [];
  recover.guild.members.fetch = async ({ user }) => ({ id: user, moderatable: true,
    async disableCommunicationUntil(endsAt) { applied.push({ user, endsAt }); } });
  await harness.interact(recover);
  assert.deepEqual(applied, [{ user: 'other', endsAt: clock.getTime() + 60_000 }]);
  assert.equal(harness.store.getPrizes('guild')[0].status, 'fulfilled');
  assert.equal(harness.store.getWallet('guild', 'member').balance, 0);

  const other = setup(t, { economyRoll: ticket('random-timeout'), timeoutError: new Error('Missing Permissions') });
  seed(other.store, 'member', 100);
  await draw(other);
  const [refundable] = other.store.getPrizes('guild');
  assert.equal(other.store.settlePrize('guild', refundable.id, 'refunded', 'owner', clock).balance, 100);
  assert.equal(other.store.getWallet('guild', 'other').balance, 0);
  assert.throws(() => other.store.settlePrize('guild', refundable.id, 'refunded', 'owner', clock), /이미 처리/);
});

test('new probability descriptions, meal records and affected-member history are visible in the appropriate replies', async (t) => {
  for (const id of ['loss10', 'loss20', 'loss50', 'loss100', 'meal', 'steal', 'robbed']) {
    await t.test(id, async (subtest) => {
      const harness = setup(subtest, { economyRoll: ticket(id) });
      seed(harness.store, 'member', 1100);
      seed(harness.store, 'other', 1000);
      const { start, click } = await draw(harness);
      assert.equal(harness.calls.errors.length, 0);
      assert.ok(start.replies[0].content.length <= 2000);
      assert.equal(click.deliveries.at(-1).ephemeral, false);
      assert.match(click.replies.at(-1).content, new RegExp(DRAW_PRIZES.find((prize) => prize.id === id).name));
      const wallet = harness.createInteraction('포인트', { userId: id === 'steal' ? 'other' : id === 'robbed' ? 'owner' : 'member' });
      await harness.interact(wallet);
      assert.equal(wallet.deliveries.at(-1).ephemeral, true);
      if (id === 'meal') {
        assert.match(click.replies.at(-1).content, /뽑은 분이 앵무새에게 식사를 사드려야/);
        assert.match(wallet.replies.at(-1).content, /식사권.*이행 대기 1건/);
        const [meal] = harness.store.getPrizes('guild');
        const settle = harness.createInteraction('경품', { userId: 'owner', subcommand: '처리', prizeId: meal.id, prizeAction: 'fulfilled' });
        await harness.interact(settle);
        assert.match(settle.replies.at(-1).content, /식사권 1장 이행 완료/);
      }
      if (id === 'steal' || id === 'robbed') assert.match(wallet.replies.at(-1).content, /뽑기로 포인트/);
    });
  }
});

test('member-list failures never charge points or publish a result', async (t) => {
  const harness = setup(t, { economyRoll: ticket('steal') });
  seed(harness.store, 'member', 1000);
  const before = structuredClone(harness.store.data);
  const { click } = await draw(harness, { configure(interaction) {
    interaction.guild.members.list = async () => { throw new Error('Missing intent'); };
  } });
  assert.match(click.replies.at(-1).content, /Server Members Intent/);
  assert.ok(click.deliveries.every((entry) => entry.ephemeral));
  assert.deepEqual(harness.store.data, before);
});

test('opposing random theft draws serialize without deadlock or lost points', async (t) => {
  const harness = setup(t, { economyRoll: ticket('steal') });
  seed(harness.store, 'member', 1000);
  seed(harness.store, 'other', 1000);
  await Promise.all([draw(harness), draw(harness, { userId: 'other' })]);
  assert.equal(harness.calls.errors.length, 0);
  assert.equal(harness.store.getWallet('guild', 'member').balance + harness.store.getWallet('guild', 'other').balance, 1800);
  assert.equal(harness.store.getWallet('guild', 'member').receipts.filter((receipt) => receipt.type === 'draw').length, 1);
  assert.equal(harness.store.getWallet('guild', 'other').receipts.filter((receipt) => receipt.type === 'draw').length, 1);
});

test('random-timeout recovery after restart preserves longer moderation and expires original deadlines', async (t) => {
  for (const expired of [false, true]) {
    const { store, filePath } = setup(t);
    seed(store, 'member', 100);
    store.draw('guild', 'member', ticket('random-timeout'), 'timeout', clock, { timeoutMemberIds: ['other'] });
    const restored = new EconomyStore(filePath);
    let fetches = 0;
    await createEconomyHandler(restored, { now: () => new Date(clock.getTime() + (expired ? 61_000 : 0)) })
      .recoverTimeoutPrizes({ id: 'guild', members: { async fetch({ user }) {
        fetches += 1;
        assert.equal(user, 'other');
        return { communicationDisabledUntilTimestamp: clock.getTime() + 120_000,
          async disableCommunicationUntil() { assert.fail('An existing longer timeout must be preserved.'); } };
      } } });
    assert.equal(fetches, expired ? 0 : 1);
    assert.equal(new EconomyStore(filePath).getPrizes('guild')[0].status, expired ? 'expired' : 'fulfilled');
  }
});

test('no eligible random-timeout target produces an explicit no-effect result', async (t) => {
  const harness = setup(t, { economyRoll: ticket('random-timeout') });
  seed(harness.store, 'member', 100);
  const { click } = await draw(harness, { configure(interaction) {
    interaction.guild.members.list = async () => new Collection();
  } });
  assert.match(click.replies.at(-1).content, /타임아웃 가능 유저가 없어/);
  assert.equal(harness.calls.timeouts.length, 0);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 0);
  assert.equal(harness.store.getPrizes('guild').length, 0);
});

test('candidate selection follows all member pages and excludes bot and departed wallets', async (t) => {
  const harness = setup(t, { economyRoll: ticket('steal') });
  seed(harness.store, 'member', 100);
  seed(harness.store, 'other', 1000);
  seed(harness.store, 'departed', 1000);
  seed(harness.store, 'bot-1', 1000);
  const cursors = [];
  const { click } = await draw(harness, { configure(interaction) {
    interaction.guild.members.list = async ({ after }) => {
      cursors.push(after);
      if (!after) return new Collection(Array.from({ length: 1000 }, (_, index) => {
        const id = `bot-${index}`;
        return [id, { id, user: { bot: true } }];
      }));
      return new Collection([['other', { id: 'other', user: { bot: false } }]]);
    };
  } });
  assert.deepEqual(cursors, [undefined, 'bot-999']);
  assert.match(click.replies.at(-1).content, /<@other> 200P/);
  assert.equal(harness.store.getWallet('guild', 'departed').balance, 1000);
  assert.equal(harness.store.getWallet('guild', 'bot-1').balance, 1000);
});

test('maximum-wallet confirmation, mixed-event result and prize lists fit Discord message limits', async (t) => {
  const harness = setup(t);
  seed(harness.store, 'member', Number.MAX_SAFE_INTEGER);
  seed(harness.store, 'other', 1000);
  const count = Math.floor(Number.MAX_SAFE_INTEGER / RULES.drawCost);
  const { start, click } = await draw(harness, { count });
  assert.equal(harness.calls.errors.length, 0);
  assert.equal(click.deliveries.at(-1).ephemeral, false);
  assert.match(click.replies.at(-1).content, /순손익: -9,007,199,254,740,/);
  const list = harness.createInteraction('경품', { userId: 'owner' });
  await harness.interact(list);
  const wallet = harness.createInteraction('포인트');
  await harness.interact(wallet);
  for (const interaction of [start, click, list, wallet]) {
    for (const reply of interaction.replies) assert.ok(reply.content.length <= 2000, `Message length: ${reply.content.length}`);
  }
});
