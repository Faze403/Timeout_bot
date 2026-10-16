const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { STOCK_RULES, STOCKS, advanceMarket, marketQuote, validMarket, startMarketTicker } = require('../src/stock-market');

const clock = new Date('2026-10-16T03:00:00Z');
const later = (ticks) => new Date(clock.getTime() + ticks * STOCK_RULES.intervalMs);
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-stock-market-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  return { filePath, store: new EconomyStore(filePath) };
}

test('legacy wallets remain usable and market refreshes once per five-minute boundary across restarts', (t) => {
  const { store, filePath } = setup(t);
  store.attend('guild', 'member', 'attendance', clock);
  assert.equal(store.data.stockMarket, undefined);
  const legacy = new EconomyStore(filePath);
  assert.equal(legacy.getWallet('guild', 'member').balance, 100);
  assert.equal(legacy.refreshStockMarket(clock), true);
  const before = fs.readFileSync(filePath, 'utf8');
  assert.equal(legacy.refreshStockMarket(new Date(clock.getTime() + STOCK_RULES.intervalMs - 1), () => assert.fail()), false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  let rolls = 0;
  assert.equal(legacy.refreshStockMarket(later(1), (max) => { rolls += 1; return max - 1; }), true);
  assert.equal(rolls, 6);
  const restarted = new EconomyStore(filePath);
  assert.equal(restarted.refreshStockMarket(later(1), () => assert.fail()), false);
  assert.equal(restarted.data.stockMarket.history.length, 2);
  assert.equal(restarted.getStockQuote('parrot', '24h', later(1)).price, 130);
  assert.equal(restarted.getWallet('guild', 'member').balance, 100);
});

test('history stays bounded to seven days; short and long chart windows keep real endpoints', () => {
  const data = {};
  for (let tick = 0; tick <= 8 * 24 * 12; tick += 1) advanceMarket(data, later(tick), () => 0);
  const market = data.stockMarket;
  assert.ok(validMarket(market));
  assert.equal(market.history.length, 7 * 24 * 12 + 1);
  const now = later(8 * 24 * 12);
  const hour = marketQuote(market, 'parrot', '1h', now);
  const day = marketQuote(market, 'parrot', '24h', now);
  const week = marketQuote(market, 'parrot', '7d', now);
  assert.equal(hour.points.length, 13);
  assert.equal(day.points.length, 289);
  assert.ok(week.points.length <= 170);
  assert.equal(week.points[0].at, market.history[0].at);
  assert.equal(week.points.at(-1).at, market.updatedAt);
  assert.equal(hour.change, 0);
  assert.equal(hour.low, 100);
  assert.equal(hour.high, 100);
  assert.throws(() => marketQuote(market, 'unknown', '24h', now), /Invalid/);
  assert.throws(() => marketQuote(market, 'parrot', 'constructor', now), /Invalid/);
});

test('a multi-year outage performs one bounded update and creates no invented intermediate history', () => {
  const data = {};
  advanceMarket(data, clock);
  let rolls = 0;
  const resumed = new Date('2046-10-16T03:00:00Z');
  advanceMarket(data, resumed, (max) => { rolls += 1; return max - 1; });
  assert.equal(rolls, 6);
  assert.equal(data.stockMarket.history.length, 1);
  assert.equal(marketQuote(data.stockMarket, 'parrot', '7d', resumed).points.length, 1);
  assert.ok(validMarket(data.stockMarket));
  const snapshot = structuredClone(data);
  assert.equal(advanceMarket(data, clock, () => assert.fail()), false);
  assert.deepEqual(data, snapshot);
});

test('extreme random paths keep positive integer prices within configured bounds', () => {
  for (const direction of ['up', 'down']) {
    const data = {};
    advanceMarket(data, clock);
    const sample = (max) => max === 2 ? (direction === 'up' ? 1 : 0) : max - 1;
    advanceMarket(data, later(1), sample);
    assert.deepEqual(data.stockMarket.history.at(-1).prices, direction === 'up' ? [130, 260, 390] : [70, 140, 210]);
    data.stockMarket.history.at(-1).prices = STOCKS.map(() => direction === 'up' ? STOCK_RULES.maximumPrice : STOCK_RULES.minimumPrice);
    for (let tick = 2; tick <= 31; tick += 1) advanceMarket(data, later(tick), sample);
    assert.ok(validMarket(data.stockMarket));
    for (const { prices } of data.stockMarket.history) for (const price of prices) {
      assert.ok(Number.isInteger(price) && price >= STOCK_RULES.minimumPrice && price <= STOCK_RULES.maximumPrice);
    }
  }
});

test('each coin draws an independent 0-to-30-percent magnitude and independent direction', () => {
  const data = {};
  advanceMarket(data, clock);
  const samples = [0, 1, 1234, 0, 3000, 1];
  const ranges = [];
  advanceMarket(data, later(1), (max) => { ranges.push(max); return samples.shift(); });
  assert.deepEqual(ranges, [3001, 2, 3001, 2, 3001, 2]);
  assert.equal(samples.length, 0);
  assert.deepEqual(data.stockMarket.history.at(-1).prices, [100, 175, 390]);
});

test('a zero-percent draw keeps prices unchanged even far above or below their starting prices', () => {
  const data = {};
  advanceMarket(data, clock);
  data.stockMarket.history.at(-1).prices = [10000, 20, 500];
  advanceMarket(data, later(1), () => 0);
  assert.deepEqual(data.stockMarket.history.at(-1).prices, [10000, 20, 500]);
});

test('invalid magnitude or direction samples never partially advance a market', () => {
  const data = {};
  advanceMarket(data, clock);
  const before = structuredClone(data);
  for (const samples of [[3001, 1], [-1, 1], [1.5, 1], [0, 2], [0, -1]]) {
    const queue = [...samples];
    assert.throws(() => advanceMarket(data, later(1), () => queue.shift()), /Invalid stock market random sample/);
    assert.deepEqual(data, before);
  }
});

test('partial and full sales allocate every point of cost exactly and survive restart; holdings are server-specific', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', clock);
  assert.equal(store.tradeStock('guild', 'member', 'buy', 'parrot', 2, 'buy1', clock).balance, 800);
  // Keep a 2P move here so splitting the 302P basis still exercises integer rounding.
  store.refreshStockMarket(later(1), (max) => max === 2 ? 1 : 200);
  store.tradeStock('guild', 'member', 'buy', 'parrot', 1, 'buy2', later(1));
  const partial = store.tradeStock('guild', 'member', 'sell', 'parrot', 1, 'sell1', later(1));
  assert.equal(partial.price, 102);
  assert.equal(partial.costBasis, 100);
  assert.equal(partial.profit, 2);
  assert.deepEqual(store.getWallet('guild', 'member').stocks.parrot, { quantity: 2, cost: 202 });
  assert.throws(() => store.tradeStock('other', 'member', 'sell', 'parrot', 1, 'other', later(1)), /부족/);
  const restarted = new EconomyStore(filePath);
  const portfolio = restarted.getStockPortfolio('guild', 'member');
  assert.equal(portfolio.value, 204n);
  assert.equal(portfolio.profit, 2n);
  const full = restarted.tradeStock('guild', 'member', 'sell', 'parrot', 2, 'sell2', later(1));
  assert.equal(full.costBasis, 202);
  assert.equal(full.profit, 2);
  assert.equal(full.balance, 1004);
  assert.deepEqual(restarted.getWallet('guild', 'member').stocks, {});
  assert.equal(new EconomyStore(filePath).getWallet('guild', 'member').receipts.at(-1).type, 'stock-sell');
});

test('invalid trades, insufficient funds or shares, duplicate requests and numeric overflow never change money or shares', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'member', 'set', 200, 'owner', 'seed', clock);
  store.tradeStock('guild', 'member', 'buy', 'parrot', 1, 'buy', clock);
  const snapshot = structuredClone(store.data);
  const before = fs.readFileSync(filePath, 'utf8');
  for (const quantity of [0, -1, 0.005, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'parrot', quantity, 'invalid', later(1)), /0.01/);
  }
  assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'unknown', 1, 'bad', clock), /종목/);
  assert.throws(() => store.tradeStock('guild', 'member', 'borrow', 'parrot', 1, 'bad', clock), /매수/);
  assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'parrot', 2, 'poor', clock), /부족/);
  assert.throws(() => store.tradeStock('guild', 'member', 'sell', 'parrot', 2, 'short', clock), /부족/);
  assert.throws(() => store.tradeStock('guild', 'member', 'sell', 'parrot', 1, 'buy', clock), /이미 처리/);
  assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'parrot', Number.MAX_SAFE_INTEGER, 'huge', clock), /범위/);
  assert.deepEqual(store.data, snapshot);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  store.adjustPoints('guild', 'member', 'set', Number.MAX_SAFE_INTEGER, 'owner', 'full', clock);
  const fullSnapshot = structuredClone(store.data);
  assert.throws(() => store.tradeStock('guild', 'member', 'sell', 'parrot', 1, 'overflow', clock), /범위/);
  assert.deepEqual(store.data, fullSnapshot);
});

test('a failed atomic write rolls back the market, wallet, holdings and receipt together', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', clock);
  const snapshot = structuredClone(store.data);
  const before = fs.readFileSync(filePath, 'utf8');
  fs.mkdirSync(`${filePath}.tmp`);
  assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'parrot', 2, 'buy', clock));
  assert.throws(() => store.refreshStockMarket(clock));
  assert.deepEqual(store.data, snapshot);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
});

test('other point features preserve stock holdings and their original costs', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', clock);
  store.tradeStock('guild', 'member', 'buy', 'hamster', 2, 'buy', clock);
  store.transferPoints('guild', 'member', 'other', 100, 'transfer', clock);
  store.gamble('guild', 'member', 100, 0, 0, 'gamble', clock);
  store.attend('guild', 'member', 'attendance', clock);
  store.adjustPoints('guild', 'member', 'set', 0, 'owner', 'zero', clock);
  const restarted = new EconomyStore(filePath);
  assert.deepEqual(restarted.getWallet('guild', 'member').stocks.hamster, { quantity: 2, cost: 400 });
  assert.equal(restarted.getStockPortfolio('guild', 'member').totalAssets, 400n);
});

test('portfolio valuations and total assets stay exact even beyond the wallet integer limit', (t) => {
  const { store } = setup(t);
  store.adjustPoints('guild', 'member', 'set', Number.MAX_SAFE_INTEGER, 'owner', 'seed', clock);
  const quantity = Math.floor(Number.MAX_SAFE_INTEGER / 100);
  store.tradeStock('guild', 'member', 'buy', 'parrot', quantity, 'buy', clock);
  const next = structuredClone(store.data);
  next.stockMarket.history.at(-1).prices[0] = STOCK_RULES.maximumPrice;
  store.save(next);
  const portfolio = store.getStockPortfolio('guild', 'member');
  const expected = BigInt(quantity) * BigInt(STOCK_RULES.maximumPrice);
  assert.ok(expected > BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(portfolio.value, expected);
  assert.equal(portfolio.totalAssets, expected + BigInt(Number.MAX_SAFE_INTEGER % 100));
  assert.equal(portfolio.profit, expected - BigInt(quantity) * 100n);
});

test('a sale whose write fails preserves both shares and points, including the earlier saved price', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'member', 'set', 500, 'owner', 'seed', clock);
  store.tradeStock('guild', 'member', 'buy', 'parrot', 2, 'buy', clock);
  const before = fs.readFileSync(filePath, 'utf8');
  const snapshot = structuredClone(store.data);
  fs.mkdirSync(`${filePath}.tmp`);
  assert.throws(() => store.tradeStock('guild', 'member', 'sell', 'parrot', 1, 'sell', later(1), (max) => max - 1));
  assert.deepEqual(store.data, snapshot);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
});

test('corrupted stock data is rejected on startup without overwriting the original file', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', clock);
  store.tradeStock('guild', 'member', 'buy', 'parrot', 1, 'buy', clock);
  for (const corrupt of [
    (data) => { data.stockMarket.history[0].prices[0] = -1; },
    (data) => { data.stockMarket.updatedAt += 1; },
    (data) => { data.stockMarket.history.push(data.stockMarket.history[0]); },
    (data) => { data.guilds.guild.users.member.stocks.parrot.quantity = 0; },
    (data) => { data.guilds.guild.users.member.stocks.parrot.cost = 1; },
    (data) => { data.guilds.guild.users.member.stocks.unknown = { quantity: 1, cost: 10 }; },
  ]) {
    const data = structuredClone(store.data);
    corrupt(data);
    const content = JSON.stringify(data);
    fs.writeFileSync(filePath, content);
    assert.throws(() => new EconomyStore(filePath), /not been overwritten/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
  }
});

test('one aligned timer reschedules after a failed refresh and can be stopped', () => {
  let current = new Date(clock.getTime() + 2 * 60 * 1000);
  const scheduled = [];
  const failures = [];
  let updates = 0;
  let cancelled;
  const stop = startMarketTicker({ refreshStockMarket() { updates += 1; if (updates === 1) throw new Error('disk full'); } }, {
    now: () => current, logger: { error(...args) { failures.push(args); } },
    schedule(fn, ms) { const timer = { fn, ms, unref() {} }; scheduled.push(timer); return timer; },
    cancel(timer) { cancelled = timer; },
  });
  assert.equal(updates, 1);
  assert.equal(failures.length, 1);
  assert.equal(scheduled[0].ms, 3 * 60 * 1000);
  current = later(1);
  scheduled[0].fn();
  assert.equal(updates, 2);
  assert.equal(scheduled[1].ms, STOCK_RULES.intervalMs);
  stop();
  assert.equal(cancelled, scheduled[1]);
  scheduled[1].fn();
  assert.equal(updates, 2);
});
