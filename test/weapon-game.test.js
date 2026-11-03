const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { PermissionFlagsBits } = require('discord.js');
const { EconomyStore } = require('../src/economy-store');
const { TimeoutStatsStore } = require('../src/timeout-stats');
const { ENHANCEMENT_STEPS } = require('../src/weapon-rules');
const { createWeaponHandler } = require('../src/weapon-ui');
const { createHarness } = require('../test-support/bot-harness');

function fixture(t, level = 0) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-weapons-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'economy.json');
  const store = new EconomyStore(file);
  store.adjustPoints('guild', 'member', 'set', 1_000_000_000, 'owner', 'seed');
  if (level) store.transact('guild', 'member', 'fixture', 'level', new Date(), (wallet) => {
    wallet.weapon = { level, attempts: level, timeoutsSpent: 0 }; return {};
  });
  const stats = new TimeoutStatsStore(path.join(directory, 'timeouts.json'));
  return { directory, file, store, stats };
}

test('everyone starts at zero without changing legacy saves; stages strictly increase cost and decrease chance', (t) => {
  const { store, file } = fixture(t);
  const old = fs.readFileSync(file, 'utf8');
  assert.deepEqual(store.getWeapon('guild', 'member', 9), { level: 0, attempts: 0, timeoutsSpent: 0, timeoutsAvailable: 9 });
  assert.equal(store.getWeapon('other', 'member').level, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), old);
  assert.equal(ENHANCEMENT_STEPS.length, 20);
  ENHANCEMENT_STEPS.forEach((s, i) => {
    assert.equal(s.targetLevel, i + 1);
    assert.equal(s.timeoutCost, i < 15 ? 0 : i - 14);
    if (i) { assert.ok(s.pointCost > ENHANCEMENT_STEPS[i - 1].pointCost); assert.ok(s.successPercent < ENHANCEMENT_STEPS[i - 1].successPercent); }
  });
  assert.equal(store.gamble, undefined); assert.equal(store.tradeStock, undefined);
});

test('success, exact probability boundary and low-stage failures persist the level and spent points across restart', (t) => {
  const { store, file } = fixture(t);
  const first = store.enhanceWeapon('guild', 'member', 0, 'first', new Date(), () => 99);
  assert.equal(first.level, 1); assert.equal(first.balance, 1_000_000_000 - 100);
  const second = store.enhanceWeapon('guild', 'member', 0, 'second', new Date(), () => 95);
  assert.equal(second.succeeded, false); assert.equal(second.level, 1); assert.equal(second.pointCost, 200);
  const third = store.enhanceWeapon('guild', 'member', 0, 'third', new Date(), () => 94);
  assert.equal(third.succeeded, true); assert.equal(third.level, 2);
  const fourth = store.enhanceWeapon('guild', 'member', 0, 'fourth', new Date(), () => 94);
  assert.equal(fourth.succeeded, false); assert.equal(fourth.level, 2);
  const reloaded = new EconomyStore(file);
  assert.equal(reloaded.getWeapon('guild', 'member').level, 2);
  assert.equal(reloaded.getWeapon('guild', 'member').attempts, 4);
  assert.equal(reloaded.getWeapon('guild', 'member').timeoutsSpent, 0);
  assert.equal(reloaded.getWallet('guild', 'member').balance, 1_000_000_000 - 900);
  assert.equal(reloaded.getWallet('guild', 'member').receipts.at(-1).type, 'weapon-enhance');
  assert.equal(reloaded.getWallet('guild', 'member').receipts.at(-1).level, 2);
  assert.equal(reloaded.getWeapon('other', 'member').level, 0);
});

for (const level of [14, 15, 16, 17, 18, 19]) {
  test(`failed ${level} to ${level + 1} enhancement retains the level only when no timeout is required`, (t) => {
    const { store, file } = fixture(t, level);
    const step = ENHANCEMENT_STEPS[level];
    const result = store.enhanceWeapon('guild', 'member', 10, 'fail', new Date(), () => step.successPercent);
    assert.equal(result.succeeded, false);
    assert.equal(result.previousLevel, level);
    assert.equal(result.level, level < 15 ? level : 0);
    assert.equal(result.balance, 1_000_000_000 - step.pointCost);
    assert.equal(result.timeoutsSpent, step.timeoutCost);
    assert.equal(result.timeoutsAvailable, 10 - step.timeoutCost);
    const reloaded = new EconomyStore(file);
    assert.equal(reloaded.getWeapon('guild', 'member', 10).level, result.level);
    assert.equal(reloaded.getWeapon('guild', 'member', 10).timeoutsSpent, step.timeoutCost);
    assert.equal(reloaded.getWeapon('guild', 'member', 10).attempts, level + 1);
  });
}

for (const level of [14, 15]) {
  test(`Discord failure announcement describes the saved result at the ${level} to ${level + 1} boundary`, async (t) => {
    const { store, stats } = fixture(t, level);
    stats.recordTimeout('guild', 'member');
    const harness = createHarness({ economyStore: store, statsStore: stats });
    const handler = createWeaponHandler(store, stats, { randomInteger: () => 99 });
    const interaction = harness.createInteraction('강화');
    await handler(interaction);
    const announcement = interaction.deliveries.find(d => d.method === 'followUp');
    assert.equal(announcement.ephemeral, false);
    assert.match(announcement.payload.content, new RegExp(`${level}강 → \\*\\*${level < 15 ? level : 0}강\\*\\*`));
    assert.match(announcement.payload.content, level < 15 ? /현재 강화 단계는 유지/ : /0강으로 돌아갔습니다/);
    assert.doesNotMatch(announcement.payload.content, level < 15 ? /0강으로 돌아갔습니다/ : /현재 강화 단계는 유지/);
    assert.equal(store.getWeapon('guild', 'member').level, level < 15 ? level : 0);
    assert.equal(harness.calls.errors.length, 0);
  });
}

test('15 to 16 needs one earned timeout; failures consume it, later timeouts replenish availability, lifetime counts stay intact', (t) => {
  const { store, stats } = fixture(t, 15);
  const before = structuredClone(store.data);
  assert.throws(() => store.enhanceWeapon('guild', 'member', 0, 'none'), /타임아웃 1회/);
  assert.deepEqual(store.data, before);
  stats.recordTimeout('guild', 'member');
  const total = () => stats.getGuildStats('guild').entries[0].count;
  const failed = store.enhanceWeapon('guild', 'member', total(), 'fail', new Date(), () => 25);
  assert.equal(failed.level, 0); assert.equal(failed.timeoutsAvailable, 0); assert.equal(failed.timeoutsSpent, 1);
  assert.equal(total(), 1);
  assert.equal(store.enhanceWeapon('guild', 'member', total(), 'restart', new Date(), () => 0).level, 1);
  store.transact('guild', 'member', 'fixture', 'high-again', new Date(), wallet => { wallet.weapon.level = 15; wallet.weapon.attempts += 15; return {}; });
  assert.throws(() => store.enhanceWeapon('guild', 'member', total(), 'spent'), /현재 0회/);
  stats.recordTimeout('guild', 'member');
  const won = store.enhanceWeapon('guild', 'member', total(), 'win', new Date(), () => 24);
  assert.equal(won.level, 16); assert.equal(won.timeoutsSpent, 2); assert.equal(total(), 2);
  assert.throws(() => store.enhanceWeapon('guild', 'member', total(), 'next'), /타임아웃 2회/);
});

test('20 is the cap and a capped request consumes neither points nor timeouts', (t) => {
  const { store } = fixture(t, 19);
  const result = store.enhanceWeapon('guild', 'member', 5, 'final', new Date(), () => 4);
  assert.equal(result.level, 20); assert.equal(result.timeoutCost, 5);
  const before = structuredClone(store.data);
  assert.throws(() => store.enhanceWeapon('guild', 'member', 100, 'beyond'), /最大|최대 20강/);
  assert.deepEqual(store.data, before);
});

test('insufficient points, duplicate IDs, invalid RNG and disk failures cannot partially spend resources', (t) => {
  const { store, file } = fixture(t, 15);
  store.enhanceWeapon('guild', 'member', 10, 'once', new Date(), () => 99);
  const before = structuredClone(store.data); const disk = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.enhanceWeapon('guild', 'member', 10, 'once'), /이미 처리/);
  assert.throws(() => store.enhanceWeapon('guild', 'member', 10, 'rng', new Date(), () => 100), /random sample/);
  const originalSave = store.save;
  store.save = () => { throw new Error('disk full'); };
  assert.throws(() => store.enhanceWeapon('guild', 'member', 10, 'disk', new Date(), () => 0), /disk full/);
  store.save = originalSave;
  assert.deepEqual(store.data, before); assert.equal(fs.readFileSync(file, 'utf8'), disk);
  store.adjustPoints('guild', 'member', 'set', 0, 'owner', 'empty');
  const empty = structuredClone(store.data);
  assert.throws(() => store.enhanceWeapon('guild', 'member', 10, 'no-points'), /P가 필요/);
  assert.deepEqual(store.data, empty);
});

test('concurrent Discord requests use the same member lock and cannot spend the last timeout twice', async (t) => {
  const { store, stats } = fixture(t, 15);
  stats.recordTimeout('guild', 'member');
  const harness = createHarness({ economyStore: store, statsStore: stats });
  const handler = createWeaponHandler(store, stats, { randomInteger: () => 99 });
  const a = harness.createInteraction('강화'), b = harness.createInteraction('강화');
  const send = a.followUp.bind(a);
  a.followUp = async payload => { assert.equal(a.replied, true, 'Resolve the private defer before Discord public follow-up'); assert.equal(payload.flags, 0); return send(payload); };
  b.id = a.id;
  await Promise.all([handler(a), handler(b)]);
  assert.equal(store.getWeapon('guild', 'member', 1).attempts, 16);
  assert.equal(store.getWeapon('guild', 'member', 1).timeoutsAvailable, 0);
  assert.ok([a, b].some((i) => i.replies.some((r) => /이미 처리/.test(r.content))));
  assert.ok([a, b].some((i) => i.deliveries.some((d) => d.method === 'followUp' && !d.ephemeral)));
});

test('profile text shows the weapon while hiding attempt and timeout usage details, stale command redirects and odds are private', async (t) => {
  const { store, stats } = fixture(t, 15);
  stats.recordTimeout('guild', 'member'); stats.recordTimeout('guild', 'member');
  store.enhanceWeapon('guild', 'member', 2, 'attempt', new Date(), () => 99);
  const harness = createHarness({ economyStore: store, statsStore: stats });
  const profile = harness.createInteraction('내프로필');
  profile.appPermissions = { has: (permission) => permission !== PermissionFlagsBits.EmbedLinks };
  await harness.interact(profile);
  assert.match(profile.replies[0].content, /앵무새의 검 \+0강/);
  assert.doesNotMatch(profile.replies[0].content, /강화 시도|실패 시|사용 가능|강화에 사용/);
  assert.match(profile.replies[0].content, /누적 랜덤 타임아웃 횟수: \*\*2회\*\*/);
  assert.equal(store.getWeapon('guild', 'member', 2).timeoutsAvailable, 1);
  assert.equal(store.getWeapon('guild', 'member', 2).timeoutsSpent, 1);
  const stale = harness.createInteraction('내타임아웃'); await harness.interact(stale);
  assert.match(stale.replies[0].content, /내프로필/);
  const odds = harness.createInteraction('강화확률'); await harness.interact(odds);
  assert.match(odds.replies[0].content, /20강: 5%/); assert.equal(odds.ephemeral, true);
  assert.match(odds.replies[0].content, /15강 도전까지는 실패해도 현재 강화 단계가 유지/);
  assert.match(odds.replies[0].content, /16강 도전부터는 실패하면 0강/);
});

test('an announcement failure reports the already saved result without applying another enhancement', async (t) => {
  const { store, stats } = fixture(t);
  const harness = createHarness({ economyStore: store, statsStore: stats });
  const interaction = harness.createInteraction('강화');
  interaction.followUp = async () => { throw new Error('permission'); };
  await createWeaponHandler(store, stats, { logger: { error() {} } })(interaction);
  assert.equal(store.getWeapon('guild', 'member').level, 1);
  assert.equal(store.getWeapon('guild', 'member').attempts, 1);
  assert.match(interaction.replies.at(-1).content, /결과는 저장/);
});

test('an owner random win appears in their profile and provides a spendable count for 16-level enhancement', async (t) => {
  const { store, stats } = fixture(t);
  store.transact('guild', 'owner', 'fixture', 'owner-seed', new Date(), wallet => {
    wallet.balance = 10_000_000;
    wallet.weapon = { level: 15, attempts: 15, timeoutsSpent: 0 };
    wallet.shields = 1;
    return {};
  });
  const before = store.getWallet('guild', 'owner');
  const harness = createHarness({ timeoutRoll: 0, economyStore: store, statsStore: stats });
  const message = harness.createMessage(); message.author.id = 'owner'; message.member.moderatable = false;
  await harness.handle(message);
  assert.equal(store.getWeapon('guild', 'owner', 1).timeoutsAvailable, 1);
  assert.deepEqual(store.getWallet('guild', 'owner'), before);

  const profile = harness.createInteraction('내프로필', { userId: 'owner' });
  profile.appPermissions = { has: permission => permission !== PermissionFlagsBits.EmbedLinks };
  await harness.interact(profile);
  assert.match(profile.replies[0].content, /누적 랜덤 타임아웃 횟수: \*\*1회\*\*/);
  assert.doesNotMatch(profile.replies[0].content, /강화 시도|실패 시|사용 가능|강화에 사용/);

  const handler = createWeaponHandler(store, stats, { randomInteger: () => 0 });
  await handler(harness.createInteraction('강화', { userId: 'owner' }));
  const earned = stats.getGuildStats('guild').entries.find(e => e.userId === 'owner').count;
  assert.equal(earned, 1);
  assert.equal(store.getWeapon('guild', 'owner', earned).level, 16);
  assert.equal(store.getWeapon('guild', 'owner', earned).timeoutsAvailable, 0);
  assert.equal(store.getWeapon('guild', 'owner', earned).timeoutsSpent, 1);
  assert.equal(harness.calls.timeouts.length, 0);
  assert.equal(harness.calls.errors.length, 0);
});
