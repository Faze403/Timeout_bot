const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { RULES, DRAW_PRIZES, drawPrize, koreaDay, withMemberLock } = require('../src/economy-rules');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-economy-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  return { filePath, store: new EconomyStore(filePath) };
}
const beforeMidnight = new Date('2026-10-14T14:59:59Z');
const afterMidnight = new Date('2026-10-14T15:00:00Z');

test('attendance resets at Korean midnight and survives restart with separate guild balances', (t) => {
  const { store, filePath } = fixture(t);
  assert.equal(koreaDay(beforeMidnight), '2026-10-14');
  assert.equal(koreaDay(afterMidnight), '2026-10-15');
  assert.equal(store.attend('a', 'user', 'first', beforeMidnight).balance, Number.MAX_SAFE_INTEGER);
  assert.throws(() => store.attend('a', 'user', 'again', beforeMidnight), /이미 출석/);
  const second = store.attend('a', 'user', 'second', afterMidnight);
  assert.equal(second.balance, Number.MAX_SAFE_INTEGER);
  assert.equal(second.points, 0);
  store.attend('b', 'user', 'other', beforeMidnight);
  const restarted = new EconomyStore(filePath);
  assert.equal(restarted.getWallet('a', 'user').balance, Number.MAX_SAFE_INTEGER);
  assert.equal(restarted.getWallet('a', 'user').attendanceCount, 2);
  assert.equal(restarted.getWallet('b', 'user').balance, Number.MAX_SAFE_INTEGER);
  const snapshot = restarted.getWallet('a', 'user');
  snapshot.balance = 999;
  assert.equal(restarted.getWallet('a', 'user').balance, Number.MAX_SAFE_INTEGER);
});

test('attendance fills existing balances exactly to the limit and records only the credited difference', (t) => {
  const { store, filePath } = fixture(t);
  for (const balance of [0, 1234, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
    const userId = String(balance);
    store.adjustPoints('guild', userId, 'set', balance, 'owner', `seed-${userId}`, beforeMidnight);
    const result = store.attend('guild', userId, `attend-${userId}`, beforeMidnight);
    assert.equal(result.balance, Number.MAX_SAFE_INTEGER);
    assert.equal(result.points, Number.MAX_SAFE_INTEGER - balance);
    const wallet = new EconomyStore(filePath).getWallet('guild', userId);
    assert.equal(wallet.receipts.at(-1).delta, result.points);
    assert.equal(wallet.receipts.at(-1).points, result.points);
    assert.equal(wallet.attendanceCount, 1);
    store.adjustPoints('guild', userId, 'remove', 100, 'owner', `spend-${userId}`, beforeMidnight);
    assert.throws(() => store.attend('guild', userId, `again-${userId}`, beforeMidnight), /이미 출석/);
    const nextDay = store.attend('guild', userId, `tomorrow-${userId}`, afterMidnight);
    assert.equal(nextDay.points, 100);
    assert.equal(nextDay.balance, Number.MAX_SAFE_INTEGER);
  }
});

test('timeout compensation deduplicates messages and is capped at three rewards per Korean day', (t) => {
  const { store } = fixture(t);
  for (let index = 0; index < 5; index += 1) store.rewardTimeout('guild', 'user', `msg-${index}`, beforeMidnight);
  assert.equal(store.getWallet('guild', 'user').balance, 60);
  store.rewardTimeout('guild', 'user', 'msg-0', beforeMidnight);
  assert.equal(store.getWallet('guild', 'user').balance, 60);
  assert.equal(store.rewardTimeout('guild', 'user', 'tomorrow', afterMidnight).balance, 80);
  assert.equal(store.getWallet('guild', 'user').timeoutRewards, 1);
});

test('gamble pays twice the stake on a win, loses the stake on a loss, and rejects invalid or duplicate requests', (t) => {
  const { store } = fixture(t);
  store.adjustPoints('guild', 'user', 'add', 100, 'owner', 'attendance', beforeMidnight);
  const won = store.gamble('guild', 'user', 30, 0, 0, 'win');
  assert.equal(won.payout, 60);
  assert.equal(won.balance, 130);
  assert.equal(store.gamble('guild', 'user', 30, 0, 1, 'loss').balance, 100);
  assert.throws(() => store.gamble('guild', 'user', 30, 0, 0, 'win'), /이미 처리/);
  for (const amount of [-1, 0, 9, 10.5, RULES.maximumBet + 1, NaN, Infinity]) {
    assert.throws(() => store.gamble('guild', 'user', amount, 0, 0, `invalid-${amount}`), /베팅/);
  }
  assert.throws(() => store.gamble('guild', 'user', 101, 0, 0, 'overdraft'), /부족/);
  assert.equal(store.getWallet('guild', 'user').balance, 100);
});

test('candidate ticket boundaries cover the full range before the independent rare prize gate', () => {
  const counts = Object.fromEntries(DRAW_PRIZES.map((prize) => [prize.id, 0]));
  for (let ticket = 0; ticket < RULES.drawRange; ticket += 1) counts[drawPrize(ticket, () => 0).id] += 1;
  assert.deepEqual(counts, { blank: 560_000, loss10: 64_000, loss20: 48_000, loss50: 24_000,
    loss100: 8_000, meal: 80, steal: 24_000, robbed: 24_000, 'random-timeout': 7_920,
    timeout: 16_000, small: 12_000,
    big: 8_000, consolation: 3_200, shield: 799, steam: 1 });
  assert.equal(BigInt(RULES.drawRange) * BigInt(RULES.rarePrizeGate), 80_000_000_000_000_000_000n);
  for (const ticket of [-1, 800_000, 0.5, NaN]) assert.throws(() => drawPrize(ticket), /ticket/);
});

test('draw debits its cost and awards points, shields, durable game claims or durable timeout deadlines', (t) => {
  const { store, filePath } = fixture(t);
  const cases = [
    ['blank', 0, 0], ['timeout', 760_000, 0], ['small', 776_000, 200],
    ['big', 788_000, 500], ['consolation', 796_000, 1000], ['shield', 799_200, 0], ['steam', 799_999, 0],
  ];
  for (const [userId, ticket, balance] of cases) {
    store.adjustPoints('guild', userId, 'add', 100, 'owner', `${userId}-attendance`, beforeMidnight);
    const result = store.draw('guild', userId, ticket, `${userId}-draw`, beforeMidnight, { randomInteger: () => 0 });
    assert.equal(result.prize, userId);
    assert.equal(result.balance, balance);
  }
  const restarted = new EconomyStore(filePath);
  assert.equal(restarted.getWallet('guild', 'shield').shields, 1);
  const prizes = restarted.getPrizes('guild', { pendingOnly: true });
  assert.equal(prizes.length, 2);
  assert.equal(prizes.find((prize) => prize.type === 'timeout').endsAt, beforeMidnight.getTime() + 86_400_000);
  const steam = prizes.find((prize) => prize.type === 'steam');
  restarted.settlePrize('guild', steam.id, 'fulfilled', 'owner');
  assert.throws(() => restarted.settlePrize('guild', steam.id, 'fulfilled', 'owner'), /이미 처리/);
  assert.equal(new EconomyStore(filePath).getPrizes('guild', { userId: 'steam' })[0].status, 'fulfilled');
  assert.equal(restarted.getPrizes('other-guild').length, 0);
});

test('pending timeout blocks gambling/draws and refunds only once', (t) => {
  const { store } = fixture(t);
  store.adjustPoints('guild', 'user', 'add', 100, 'owner', 'attendance', beforeMidnight);
  const { prizeId } = store.draw('guild', 'user', 760_000, 'draw', beforeMidnight);
  store.rewardTimeout('guild', 'user', 'other-timeout', beforeMidnight);
  assert.throws(() => store.gamble('guild', 'user', 10, 0, 0, 'gamble'), /타임아웃/);
  assert.throws(() => store.draw('guild', 'user', 0, 'draw-again'), /타임아웃/);
  assert.equal(store.settlePrize('guild', prizeId, 'refunded', 'owner').balance, 120);
  assert.throws(() => store.settlePrize('guild', prizeId, 'refunded', 'owner'), /이미 처리/);
  assert.equal(store.draw('guild', 'user', 0, 'now-allowed').balance, 20);
});

test('owner draw converts only timeout and Steam prizes into durable points without pending awards', (t) => {
  const { store, filePath } = fixture(t);
  for (const [userId, ticket, payout, converted] of [
    ['blank', 0, 0, false], ['timeout', 760_000, 200, true], ['small', 776_000, 200, false],
    ['big', 788_000, 500, false], ['consolation', 796_000, 1000, false],
    ['shield', 799_200, 0, false], ['steam', 799_999, 10_000, true],
  ]) {
    store.adjustPoints('guild', userId, 'add', 100, 'owner', `${userId}-attendance`, beforeMidnight);
    const result = store.draw('guild', userId, ticket, `${userId}-draw`, beforeMidnight, { ownerId: userId, randomInteger: () => 0 });
    assert.equal(result.payout, payout);
    assert.equal(result.balance, payout);
    assert.equal(result.ownerReplacement, converted);
    assert.equal(result.prizeId, null);
  }
  assert.equal(store.getPrizes('guild').length, 0);
  const restarted = new EconomyStore(filePath);
  assert.equal(restarted.getWallet('guild', 'timeout').balance, 200);
  assert.equal(restarted.getWallet('guild', 'steam').balance, 10_000);
  assert.equal(restarted.getWallet('guild', 'shield').shields, 1);
  assert.equal(restarted.getWallet('guild', 'steam').receipts.at(-1).ownerReplacement, true);
  store.adjustPoints('guild', 'ordinary', 'add', 100, 'owner', 'ordinary-attendance', beforeMidnight);
  const ordinary = store.draw('guild', 'ordinary', 799_999, 'ordinary-draw', beforeMidnight, { ownerId: 'someone-else', randomInteger: () => 0 });
  assert.equal(ordinary.ownerReplacement, false);
  assert.equal(ordinary.payout, 0);
  assert.equal(store.getPrizes('guild')[0].type, 'steam');
});

test('a shield is persisted when used, and cannot be consumed twice', (t) => {
  const { store, filePath } = fixture(t);
  store.adjustPoints('guild', 'user', 'add', 100, 'owner', 'attendance', beforeMidnight);
  store.draw('guild', 'user', 799_200, 'draw');
  assert.equal(store.useShield('guild', 'user', 'shield'), true);
  assert.equal(store.useShield('guild', 'user', 'shield'), false);
  assert.equal(new EconomyStore(filePath).getWallet('guild', 'user').shields, 0);
});

test('corrupt saves are rejected without overwriting the original data', (t) => {
  const { filePath } = fixture(t);
  for (const content of ['broken', 'null', '{"version":2,"guilds":{}}',
    '{"version":1,"guilds":{"guild":{"users":{},"prizes":{"x":{"id":"x","type":"steam","status":"paid"}}}}}']) {
    fs.writeFileSync(filePath, content);
    assert.throws(() => new EconomyStore(filePath), /economy/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
  }
});

test('write failure never commits a balance, receipt, or award in memory', (t) => {
  const { store, filePath } = fixture(t);
  fs.mkdirSync(filePath);
  assert.throws(() => store.attend('guild', 'user', 'attendance'));
  assert.equal(store.getWallet('guild', 'user').balance, 0);
  assert.equal(store.getWallet('guild', 'user').receipts.length, 0);
  assert.equal(fs.existsSync(`${filePath}.tmp`), false);
});

test('member lock serializes asynchronous transactions and releases even on failure', async () => {
  const calls = [];
  const first = withMemberLock('guild', 'user', async () => {
    calls.push('first');
    await Promise.resolve();
    calls.push('first-end');
    throw new Error('expected');
  });
  const second = withMemberLock('guild', 'user', async () => { calls.push('second'); });
  await assert.rejects(first, /expected/);
  await second;
  assert.deepEqual(calls, ['first', 'first-end', 'second']);
});

test('point rankings sort current balances, retain zero balances, share tied ranks and isolate guilds', (t) => {
  const { store, filePath } = fixture(t);
  for (const userId of ['b', 'a', 'owner', 'zero']) store.adjustPoints('guild', userId, 'add', 100, 'owner', `seed-${userId}`, beforeMidnight);
  store.gamble('guild', 'a', 100, 0, 0, 'a-win');
  store.gamble('guild', 'b', 100, 0, 0, 'b-win');
  store.gamble('guild', 'zero', 100, 0, 1, 'zero-loss');
  store.adjustPoints('other-guild', 'outsider', 'add', 100, 'owner', 'outsider', beforeMidnight);
  assert.deepEqual(store.getGuildRanking('guild'), { total: 500n, entries: [
    { userId: 'a', balance: 200, rank: 1 }, { userId: 'b', balance: 200, rank: 1 },
    { userId: 'owner', balance: 100, rank: 2 }, { userId: 'zero', balance: 0, rank: 3 },
  ] });
  const snapshot = store.getGuildRanking('guild');
  snapshot.entries[0].balance = 999;
  assert.equal(store.getWallet('guild', 'a').balance, 200);
  assert.deepEqual(new EconomyStore(filePath).getGuildRanking('guild'), store.getGuildRanking('guild'));
  assert.deepEqual(store.getGuildRanking('unknown'), { total: 0n, entries: [] });
  assert.equal(store.getGuildRanking('other-guild').entries.length, 1);
  store.gamble('guild', 'b', 100, 0, 0, 'b-new-win');
  assert.deepEqual(store.getGuildRanking('guild').entries[0], { userId: 'b', balance: 300, rank: 1 });
});

test('server point totals remain exact when their sum exceeds the safe integer limit', (t) => {
  const { store } = fixture(t);
  for (const userId of ['a', 'b']) {
    store.transact('guild', userId, 'fixture', userId, beforeMidnight, (wallet) => {
      wallet.balance = Number.MAX_SAFE_INTEGER;
      return {};
    });
  }
  assert.equal(store.getGuildRanking('guild').total, 2n * BigInt(Number.MAX_SAFE_INTEGER));
});

