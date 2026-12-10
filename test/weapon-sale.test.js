const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { weaponSalePrice } = require('../src/weapon-rules');
const { createWeaponHandler } = require('../src/weapon-ui');
const { createHarness } = require('../test-support/bot-harness');

function fixture(t, level = 10) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-weapon-sales-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'economy.json'); const store = new EconomyStore(file);
  store.transact('guild', 'member', 'fixture', 'seed', new Date(), wallet => {
    wallet.balance = 1000;
    wallet.weapon = { level, attempts: 30, timeoutsSpent: 4,
      pointsSpent: 100 * (2 ** level - 1) + 500, pointsSpentComplete: true };
    return {};
  });
  const harness = createHarness({ economyStore: store });
  let current = 1000;
  const handler = createWeaponHandler(store, { getGuildStats: () => ({ entries: [] }) }, { now: () => current, logger: { error() {} } });
  async function quote() {
    const request = harness.createInteraction('무기판매'); await handler(request);
    const id = request.replies[0]?.components?.[0]?.components[0].data.custom_id;
    return { request, id };
  }
  function button(id, userId = 'member') {
    const click = harness.createInteraction('무기판매', { userId });
    click.isChatInputCommand = () => false; click.isButton = () => true; click.customId = id; return click;
  }
  return { store, file, harness, handler, quote, button, setNow: value => { current = value; } };
}

test('sale prices increase at every stage, sellable weapons pay once, reset to zero and preserve spent timeouts across restarts', (t) => {
  assert.equal(weaponSalePrice(0), 0); assert.equal(weaponSalePrice(1), 60); assert.equal(weaponSalePrice(20), 62_914_500);
  for (let level = 1; level <= 20; level++) assert.ok(weaponSalePrice(level) > weaponSalePrice(level - 1));
  const { store, file } = fixture(t, 16);
  const before = store.getWeapon('guild', 'member', 10);
  const result = store.sellWeapon('guild', 'member', 'sale', before);
  assert.equal(result.payout, weaponSalePrice(16)); assert.equal(result.balance, 1000 + result.payout);
  const restarted = new EconomyStore(file);
  assert.deepEqual(restarted.getWeapon('guild', 'member', 10), {
    level: 0, attempts: 30, timeoutsSpent: 4, pointsSpent: 0, pointsSpentComplete: true, timeoutsAvailable: 6,
  });
  assert.equal(restarted.getWallet('guild', 'member').receipts.at(-1).type, 'weapon-sell');
  assert.throws(() => restarted.sellWeapon('guild', 'member', 'sale', before), /이미 처리/);
  assert.throws(() => restarted.sellWeapon('guild', 'member', 'again'), /0강/);
  assert.equal(restarted.getWeapon('other', 'member').level, 0);
  const fresh = restarted.enhanceWeapon('guild', 'member', 10, 'fresh', new Date(), () => 0);
  assert.equal(fresh.pointsSpent, 100);
  assert.equal(fresh.pointsSpentComplete, true);
});

test('zero-level sales, stale quotes, balance overflow and save failure preserve money and the weapon', (t) => {
  const { store, file } = fixture(t);
  const original = store.getWeapon('guild', 'member');
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.sellWeapon('guild', 'member', 'stale', { ...original, attempts: 29 }), /상태가 바뀌/);
  const save = store.save; store.save = () => { throw new Error('disk full'); };
  assert.throws(() => store.sellWeapon('guild', 'member', 'failed', original), /disk full/);
  store.save = save;
  assert.equal(fs.readFileSync(file, 'utf8'), before); assert.equal(store.getWeapon('guild', 'member').level, 10);
  store.adjustPoints('guild', 'member', 'set', Number.MAX_SAFE_INTEGER, 'owner', 'full');
  const full = structuredClone(store.data);
  assert.throws(() => store.sellWeapon('guild', 'member', 'overflow'), /한도/);
  assert.deepEqual(store.data, full);
});

test('sale preview is private and changes nothing until confirmation; repeated confirmation credits only once', async (t) => {
  const { store, handler, quote, button } = fixture(t);
  const before = structuredClone(store.data);
  const { request, id } = await quote();
  assert.equal(request.ephemeral, true); assert.match(request.replies[0].content, /61,380P/);
  assert.deepEqual(store.data, before);
  const a = button(id), b = button(id);
  const send = a.followUp.bind(a);
  a.followUp = async payload => { assert.equal(a.replied, true, 'Resolve the private defer before Discord public follow-up'); assert.equal(payload.flags, 0); return send(payload); };
  await Promise.all([handler(a), handler(b)]);
  assert.equal(store.getWeapon('guild', 'member').level, 0);
  assert.equal(store.getWallet('guild', 'member').balance, 62_380);
  assert.ok([a, b].some(i => i.deliveries.some(d => d.method === 'followUp' && !d.ephemeral)));
  assert.ok([a, b].some(i => i.replies.some(r => /이미 처리/.test(r.content))));
});

test('other users, cancellation, expiration and changed weapons cannot accidentally sell', async (t) => {
  const { store, handler, quote, button, setNow } = fixture(t);
  let quoted = await quote();
  const stranger = button(quoted.id, 'other'); await handler(stranger); assert.match(stranger.replies[0].content, /본인이 요청/);
  const cancel = button(quoted.id.replace(':confirm:', ':cancel:')); await handler(cancel);
  assert.match(cancel.replies[0].content, /취소/); assert.equal(store.getWeapon('guild', 'member').level, 10);
  quoted = await quote(); setNow(121001);
  const expired = button(quoted.id); await handler(expired); assert.match(expired.replies[0].content, /만료/);
  quoted = await quote();
  store.transact('guild', 'member', 'fixture', 'changed', new Date(), w => { w.weapon.attempts++; return {}; });
  const changed = button(quoted.id); await handler(changed); assert.match(changed.replies[0].content, /상태가 바뀌/);
  assert.equal(store.getWeapon('guild', 'member').level, 10);
});

test('sale announcement failure reports the saved credit, and zero weapons show no confirmation controls', async (t) => {
  const { store, handler, quote, button } = fixture(t, 20);
  const q = await quote(); const sell = button(q.id);
  sell.followUp = async () => { throw new Error('Discord upload'); };
  await handler(sell);
  assert.equal(store.getWeapon('guild', 'member').level, 0);
  assert.match(sell.replies.at(-1).content, /결과는 저장/);
  const zero = await quote(); assert.match(zero.request.replies[0].content, /0강 무기는 판매/);
  assert.deepEqual(zero.request.replies[0].components, []);
});
