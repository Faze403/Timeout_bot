const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { withMemberLock, withMemberLocks } = require('../src/economy-rules');

const clock = new Date('2026-10-14T04:00:00Z');
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-point-transactions-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  return { filePath, store: new EconomyStore(filePath) };
}

test('point adjustments create accounts, preserve wallet items and record actor, reason and exact changes across restart', (t) => {
  const { store, filePath } = fixture(t);
  store.attend('guild', 'user', 'attendance', clock);
  store.adjustPoints('guild', 'user', 'set', 1000, 'owner', 'seed', clock);
  store.draw('guild', 'user', 799_200, 'shield', clock);
  assert.equal(store.adjustPoints('guild', 'user', 'add', 500, 'owner', 'add', clock, '행사 보상').balance, 1400);
  assert.equal(store.adjustPoints('guild', 'user', 'remove', 100, 'owner', 'remove', clock).balance, 1300);
  assert.equal(store.adjustPoints('guild', 'user', 'set', 25, 'owner', 'set', clock).balance, 25);
  assert.equal(store.adjustPoints('guild', 'user', 'set', 0, 'owner', 'zero', clock).balance, 0);
  store.adjustPoints('other-guild', 'user', 'add', 90, 'other-owner', 'other', clock);
  store.adjustPoints('guild', 'new-user', 'set', 0, 'owner', 'new', clock);
  const wallet = new EconomyStore(filePath).getWallet('guild', 'user');
  assert.equal(wallet.balance, 0);
  assert.equal(wallet.shields, 1);
  assert.equal(wallet.attendanceCount, 1);
  assert.deepEqual(wallet.receipts.slice(-4).map(({ type, delta }) => [type, delta]),
    [['admin-add', 500], ['admin-remove', -100], ['admin-set', -1275], ['admin-set', -25]]);
  assert.equal(wallet.receipts.at(-4).actorId, 'owner');
  assert.equal(wallet.receipts.at(-4).reason, '행사 보상');
  assert.equal(wallet.receipts.at(-2).previousBalance, 1300);
  assert.equal(store.getWallet('other-guild', 'user').balance, 90);
  assert.ok(store.getGuildRanking('guild').entries.some(({ userId, balance }) => userId === 'new-user' && balance === 0));
});

test('invalid, excessive, overflowing and duplicate adjustments leave both memory and disk unchanged', (t) => {
  const { store, filePath } = fixture(t);
  store.adjustPoints('guild', 'user', 'set', 50, 'owner', 'seed', clock);
  const before = fs.readFileSync(filePath, 'utf8');
  const snapshot = structuredClone(store.data);
  for (const action of ['add', 'remove', 'set']) {
    for (const amount of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, ...(action === 'set' ? [] : [0])]) {
      assert.throws(() => store.adjustPoints('guild', 'user', action, amount, 'owner', 'invalid', clock), /정수/);
    }
  }
  assert.throws(() => store.adjustPoints('guild', 'user', 'remove', 51, 'owner', 'overdraft', clock), /잔액보다/);
  assert.throws(() => store.adjustPoints('guild', 'user', 'add', Number.MAX_SAFE_INTEGER, 'owner', 'overflow', clock), /범위/);
  assert.throws(() => store.adjustPoints('guild', 'user', 'add', 1, 'owner', 'seed', clock), /이미 처리/);
  assert.throws(() => store.adjustPoints('guild', 'user', 'invalid', 1, 'owner', 'invalid', clock), /지원하지/);
  assert.throws(() => store.adjustPoints('guild', 'user', 'add', 1, '', 'invalid', clock), /실행자/);
  assert.throws(() => store.adjustPoints('guild', 'user', 'add', 1, 'owner', 'invalid', clock, '가'.repeat(201)), /200자/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  assert.deepEqual(store.data, snapshot);
  assert.equal(store.adjustPoints('guild', 'user', 'remove', 50, 'owner', 'all', clock).balance, 0);
  assert.equal(store.adjustPoints('guild', 'user', 'set', Number.MAX_SAFE_INTEGER, 'owner', 'maximum', clock).balance,
    Number.MAX_SAFE_INTEGER);
});

test('transfers save both wallets once, preserve the server total and create matching durable receipts', (t) => {
  const { store, filePath } = fixture(t);
  store.adjustPoints('guild', 'sender', 'add', 100, 'owner', 'seed', clock);
  store.adjustPoints('other-guild', 'sender', 'add', 15, 'owner', 'other-seed', clock);
  const originalSave = store.save.bind(store);
  let saves = 0;
  store.save = (next) => { saves += 1; originalSave(next); };
  assert.equal(store.transferPoints('guild', 'sender', 'recipient', 70, 'transfer', clock).balance, 30);
  assert.equal(saves, 1);
  assert.equal(store.getGuildRanking('guild').total, 100n);
  const restarted = new EconomyStore(filePath);
  const sender = restarted.getWallet('guild', 'sender');
  const recipient = restarted.getWallet('guild', 'recipient');
  assert.equal(sender.balance, 30);
  assert.equal(recipient.balance, 70);
  assert.equal(sender.receipts.at(-1).id, recipient.receipts.at(-1).id);
  assert.equal(sender.receipts.at(-1).counterpartyId, 'recipient');
  assert.equal(recipient.receipts.at(-1).counterpartyId, 'sender');
  assert.equal(sender.receipts.at(-1).delta, -70);
  assert.equal(recipient.receipts.at(-1).delta, 70);
  assert.equal(recipient.receipts.at(-1).type, 'transfer-in');
  assert.equal(restarted.getWallet('other-guild', 'sender').balance, 15);
  assert.throws(() => restarted.transferPoints('guild', 'sender', 'recipient', 1, 'transfer', clock), /이미 처리/);
  assert.equal(restarted.transferPoints('guild', 'sender', 'recipient', 30, 'remainder', clock).balance, 0);
  assert.equal(restarted.getWallet('guild', 'recipient').balance, 100);
});

test('invalid transfers, self transfers, insufficient funds and recipient overflow never commit partial changes', (t) => {
  const { store, filePath } = fixture(t);
  store.adjustPoints('guild', 'sender', 'set', 100, 'owner', 'seed', clock);
  store.adjustPoints('guild', 'full', 'set', Number.MAX_SAFE_INTEGER, 'owner', 'full', clock);
  const before = fs.readFileSync(filePath, 'utf8');
  const snapshot = structuredClone(store.data);
  for (const amount of [-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => store.transferPoints('guild', 'sender', 'new-user', amount, 'invalid', clock), /정수/);
  }
  assert.throws(() => store.transferPoints('guild', 'sender', 'sender', 1, 'self', clock), /자기 자신/);
  assert.throws(() => store.transferPoints('guild', 'sender', 'new-user', 101, 'overdraft', clock), /부족/);
  assert.throws(() => store.transferPoints('guild', 'sender', 'full', 1, 'overflow', clock), /범위/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  assert.deepEqual(store.data, snapshot);
});

test('a failed atomic save preserves both balances, both histories and the original file', (t) => {
  const { store, filePath } = fixture(t);
  store.adjustPoints('guild', 'sender', 'add', 100, 'owner', 'seed', clock);
  const before = fs.readFileSync(filePath, 'utf8');
  const snapshot = structuredClone(store.data);
  // A directory at the temporary filename causes a real filesystem write failure.
  fs.mkdirSync(`${filePath}.tmp`);
  assert.throws(() => store.transferPoints('guild', 'sender', 'new-user', 50, 'transfer', clock));
  assert.throws(() => store.adjustPoints('guild', 'sender', 'add', 50, 'owner', 'adjustment', clock));
  assert.deepEqual(store.data, snapshot);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
});

test('transfer history stays within 100 entries on both sides and shares generated IDs', (t) => {
  const { store, filePath } = fixture(t);
  store.adjustPoints('guild', 'sender', 'add', 101, 'owner', 'seed', clock);
  for (let index = 0; index < 101; index += 1) store.transferPoints('guild', 'sender', 'recipient', 1, undefined, clock);
  const restarted = new EconomyStore(filePath);
  const sender = restarted.getWallet('guild', 'sender');
  const recipient = restarted.getWallet('guild', 'recipient');
  assert.equal(sender.receipts.length, 100);
  assert.equal(recipient.receipts.length, 100);
  assert.deepEqual(sender.receipts.map(({ id }) => id), recipient.receipts.map(({ id }) => id));
  assert.equal(sender.balance, 0);
  assert.equal(recipient.balance, 101);
});

test('opposing multi-user locks serialize without deadlock, deduplicate users and release after failure', { timeout: 3000 }, async () => {
  const calls = [];
  const first = withMemberLocks('lock-guild', ['b', 'a', 'a'], async () => {
    calls.push('first');
    await Promise.resolve();
    calls.push('first-end');
    throw new Error('expected');
  });
  const second = withMemberLocks('lock-guild', ['a', 'b'], async () => { calls.push('second'); });
  await assert.rejects(first, /expected/);
  await second;
  await withMemberLock('lock-guild', 'b', async () => { calls.push('released'); });
  assert.deepEqual(calls, ['first', 'first-end', 'second', 'released']);
});
