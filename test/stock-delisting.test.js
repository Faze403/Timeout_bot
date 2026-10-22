const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { STOCK_RULES, STOCKS, advanceMarket, validMarket, marketQuote } = require('../src/stock-market');
const { positionUnits } = require('../src/coin-amounts');
const { publicSnapshot } = require('../src/market-publisher');

const clock = new Date('2026-10-18T03:00:00Z');
const later = (ticks) => new Date(clock.getTime() + ticks * STOCK_RULES.intervalMs);
const downward = (max) => max === STOCK_RULES.directionSampleCount ? 0 : max - 1;
// Listed coins fall; every recovery draw fails, including the exact 10% boundary.
const failedRecovery = (max) => max === STOCK_RULES.directionSampleCount ? 1000 : max - 1;

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-delisting-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  store.refreshStockMarket(clock);
  return { store, filePath };
}

function seedPrices(store, prices) {
  const next = structuredClone(store.data);
  next.stockMarket.history.at(-1).prices = prices;
  store.save(next);
}

test('all four risky coins delist below 10P while parrot survives; the delisting tick does not burn', (t) => {
  const { store, filePath } = setup(t);
  for (const guildId of ['one', 'two']) {
    store.adjustPoints(guildId, 'user', 'set', 10_000, 'owner', 'seed', clock);
    for (const stock of STOCKS) store.tradeStock(guildId, 'user', 'buy', stock.id, '1.25', stock.id, clock);
  }
  seedPrices(store, [10, 10, 10, 10, 10]);
  const wallets = structuredClone(store.data.guilds);
  store.refreshStockMarket(later(1), downward);
  assert.deepEqual(store.data.stockMarket.history.at(-1).prices, [10, 0, 0, 0, 0]);
  assert.deepEqual(store.data.guilds, wallets);
  const restarted = new EconomyStore(filePath);
  assert.deepEqual(restarted.data, store.data);
  assert.equal(restarted.getStockQuote('hamster').delisted, true);
  const frozen = structuredClone(restarted.data);
  for (const side of ['buy', 'sell']) assert.throws(() => restarted.tradeStock('one', 'user', side, 'hamster', '0.01', side, later(1)), /상장폐지/);
  assert.deepEqual(restarted.data, frozen);
  restarted.tradeStock('one', 'user', 'sell', 'parrot', '0.1', 'parrot-sell', later(1));
  assert.equal(restarted.getWallet('one', 'user').balance, wallets.one.users.user.balance + 1);
});

test('delisting uses unrounded prices and keeps an exact 10P result listed', () => {
  const data = {};
  advanceMarket(data, clock);
  data.stockMarket.history[0].prices = [10, 12, 20, 10, 10];
  // Hamster: 12 - 20% = 9.6 (delisted); mung: 20 - 30% = 14.
  const queue = [0, 0, 1000, 0, 2000, 0, 0, 0, 0, 0];
  advanceMarket(data, later(1), () => queue.shift());
  assert.deepEqual(data.stockMarket.history.at(-1).prices, [10, 0, 14, 0, 0]);
  const exact = {};
  advanceMarket(exact, clock);
  exact.stockMarket.history[0].prices[1] = 20;
  // Existing default range cannot fall 50%; use menhera to test exactly 10P.
  exact.stockMarket.history[0].prices[3] = 20;
  const samples = [0, 0, 0, 0, 0, 0, 3000, 0, 0, 0];
  advanceMarket(exact, later(1), () => samples.shift());
  assert.equal(exact.stockMarket.history.at(-1).prices[3], 10);
});

test('only parrot keeps the upward correction; all other directions split at exactly 50%', () => {
  for (const direction of [4999, 5000]) {
    const data = {};
    advanceMarket(data, clock);
    advanceMarket(data, later(1), (max) => max === STOCK_RULES.directionSampleCount ? direction : max - 1);
    assert.deepEqual(data.stockMarket.history.at(-1).prices,
      direction === 4999 ? [390, 210, 210, 30, 120] : [390, 390, 390, 570, 480]);
  }
  assert.deepEqual(STOCKS.slice(0, 3).map(({ minimumChangeBps, maximumChangeBps }) => [minimumChangeBps, maximumChangeBps]),
    [[1000, 3000], [1000, 3000], [1000, 3000]]);
});

test('failed recoveries burn every wallet once per tick, preserve basis and cash, and survive restart', (t) => {
  const { store, filePath } = setup(t);
  for (const guildId of ['one', 'two']) for (const userId of ['a', 'b']) {
    store.adjustPoints(guildId, userId, 'set', 10_000, 'owner', 'seed', clock);
    store.tradeStock(guildId, userId, 'buy', 'hamster', 10, 'buy', clock);
  }
  seedPrices(store, [300, 0, 300, 300, 300]);
  store.refreshStockMarket(later(1), failedRecovery);
  for (const guild of Object.values(store.data.guilds)) for (const wallet of Object.values(guild.users)) {
    assert.deepEqual(wallet.stocks.hamster, { quantity: 9, cost: 3000 });
    assert.equal(wallet.balance, 7000);
    assert.equal(wallet.receipts.at(-1).quantityUnits, '100');
    assert.equal(wallet.receipts.at(-1).type, 'stock-burn');
  }
  const restarted = new EconomyStore(filePath);
  const before = fs.readFileSync(filePath, 'utf8');
  assert.equal(restarted.refreshStockMarket(later(1), () => assert.fail()), false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  // No catch-up burning for the intervening outage.
  restarted.refreshStockMarket(later(100), failedRecovery);
  assert.deepEqual(restarted.getWallet('one', 'a').stocks.hamster, { units: '810', cost: 3000 });
  const portfolio = restarted.getStockPortfolio('one', 'a');
  assert.equal(portfolio.value, 0n);
  assert.equal(portfolio.profit, -3000n);
});

test('the recovery draw has exactly ten percent successes and relists at 100P without a same-tick move', () => {
  let successes = 0;
  for (let sample = 0; sample < STOCK_RULES.directionSampleCount; sample += 1) {
    const data = {};
    advanceMarket(data, clock);
    data.stockMarket.history[0].prices[1] = 0;
    const queue = [0, 0, sample, 0, 0, 0, 0, 0, 0];
    advanceMarket(data, later(1), () => queue.shift());
    const price = data.stockMarket.history.at(-1).prices[1];
    assert.equal(price, sample < 1000 ? 100 : 0);
    if (price === 100) successes += 1;
  }
  assert.equal(successes, 1000);
});

test('recovery preserves remaining coins and their original basis, and trading resumes', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'user', 'set', 1000, 'owner', 'seed', clock);
  store.tradeStock('guild', 'user', 'buy', 'hamster', 1, 'buy', clock);
  seedPrices(store, [300, 0, 300, 300, 300]);
  store.refreshStockMarket(later(1), failedRecovery);
  store.refreshStockMarket(later(2), () => 0);
  assert.deepEqual(store.getWallet('guild', 'user').stocks.hamster, { units: '90', cost: 300 });
  assert.equal(store.getStockQuote('hamster').price, 100);
  const sale = store.tradeStock('guild', 'user', 'sell', 'hamster', '0.9', 'sell', later(2));
  assert.equal(sale.profit, -210);
  assert.equal(new EconomyStore(filePath).getWallet('guild', 'user').balance, 790);
});

test('tiny remainders burn completely and record the full lost cost without invalid zero holdings', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'user', 'set', 1000, 'owner', 'seed', clock);
  store.tradeStock('guild', 'user', 'buy', 'hamster', '0.01', 'buy', clock);
  seedPrices(store, [300, 0, 300, 300, 300]);
  store.refreshStockMarket(later(1), failedRecovery);
  const wallet = new EconomyStore(filePath).getWallet('guild', 'user');
  assert.equal(wallet.stocks.hamster, undefined);
  assert.equal(wallet.receipts.at(-1).profit, -3);
  assert.equal(wallet.receipts.at(-1).quantityUnits, '1');
});

test('invalid samples after a failed recovery and failed disk writes never partially burn wallets', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'user', 'set', 1000, 'owner', 'seed', clock);
  store.tradeStock('guild', 'user', 'buy', 'hamster', 1, 'buy', clock);
  seedPrices(store, [300, 0, 300, 300, 300]);
  const before = structuredClone(store.data);
  const disk = fs.readFileSync(filePath, 'utf8');
  const direct = structuredClone(before);
  const samples = [0, 0, 1000, -1, 0];
  assert.throws(() => advanceMarket(direct, later(1), () => samples.shift()), /Invalid stock market random sample/);
  assert.deepEqual(direct, before);
  for (const invalid of [-1, 10000, 0.5, NaN]) {
    const queue = [0, 0, invalid];
    assert.throws(() => store.refreshStockMarket(later(1), () => queue.shift()), /Invalid stock market random sample/);
    assert.deepEqual(store.data, before);
  }
  fs.mkdirSync(`${filePath}.tmp`);
  assert.throws(() => store.refreshStockMarket(later(1), failedRecovery));
  assert.deepEqual(store.data, before);
  assert.equal(fs.readFileSync(filePath, 'utf8'), disk);
});

test('large fractional holdings burn with exact integer arithmetic', (t) => {
  const { store } = setup(t);
  store.adjustPoints('guild', 'user', 'set', 1000, 'owner', 'seed', clock);
  const next = structuredClone(store.data);
  const units = 90071992547409901n;
  next.guilds.guild.users.user.stocks = { hamster: { units: units.toString(), cost: Number.MAX_SAFE_INTEGER } };
  next.stockMarket.history.at(-1).prices[1] = 0;
  store.save(next);
  store.refreshStockMarket(later(1), failedRecovery);
  assert.equal(positionUnits(store.getWallet('guild', 'user').stocks.hamster), units * 9n / 10n);
});

test('rejected orders persist the market tick so repeated attempts cannot reroll recovery or undo a burn', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'user', 'set', 1000, 'owner', 'seed', clock);
  store.tradeStock('guild', 'user', 'buy', 'hamster', 1, 'buy', clock);
  seedPrices(store, [300, 0, 300, 300, 300]);
  assert.throws(() => store.tradeStock('guild', 'user', 'sell', 'hamster', 1, 'blocked', later(1), failedRecovery), /상장폐지/);
  assert.equal(store.data.stockMarket.updatedAt, later(1).getTime());
  assert.deepEqual(store.getWallet('guild', 'user').stocks.hamster, { units: '90', cost: 300 });
  const restarted = new EconomyStore(filePath);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.throws(() => restarted.tradeStock('guild', 'user', 'buy', 'hamster', 1, `retry-${attempt}`, later(1), () => assert.fail('Cannot reroll the same tick')), /상장폐지/);
  }
  assert.deepEqual(restarted.getWallet('guild', 'user').stocks.hamster, { units: '90', cost: 300 });
  // The same rule persists a new delisting even though the triggering sale fails.
  seedPrices(restarted, [300, 10, 300, 300, 300]);
  assert.throws(() => restarted.tradeStock('guild', 'user', 'sell', 'hamster', '0.9', 'delist', later(2), downward), /상장폐지/);
  assert.equal(new EconomyStore(filePath).getStockQuote('hamster').price, 0);
});

test('public snapshots support delisted prices, forbid zero parrot, and agree on zero-baseline returns', async (t) => {
  const { store } = setup(t);
  const { validSnapshot, quote } = await import('../web/market.mjs');
  seedPrices(store, [300, 0, 0, 0, 0]);
  let snapshot = publicSnapshot(store);
  assert.equal(validSnapshot(snapshot), true);
  assert.equal(quote(snapshot, 'hamster').percent, 0);
  store.refreshStockMarket(later(1), () => 0);
  snapshot = publicSnapshot(store);
  assert.equal(validSnapshot(snapshot), true);
  assert.equal(quote(snapshot, 'hamster').percent, null);
  assert.equal(marketQuote(store.data.stockMarket, 'hamster').changePercent, null);
  snapshot.history[0].prices[0] = 0;
  assert.equal(validSnapshot(snapshot), false);
  const bad = structuredClone(store.data.stockMarket);
  bad.history[0].prices[0] = 0;
  assert.equal(validMarket(bad), false);
  for (const price of [1, 9, -1, 10.5, 1_000_001]) {
    const invalid = structuredClone(store.data.stockMarket);
    invalid.history.at(-1).prices[1] = price;
    assert.equal(validMarket(invalid), false);
  }
});
