const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { STOCK_RULES, STOCKS, advanceMarket, marketQuote, validMarket, startMarketTicker } = require('../src/stock-market');

const clock = new Date('2026-10-16T03:00:00Z');
const later = (ticks) => new Date(clock.getTime() + ticks * STOCK_RULES.intervalMs);
function setup(t, { legacyMarket = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-stock-market-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  // Keep monetary fixtures at their saved prices independently of new starting prices.
  if (legacyMarket) store.save({ ...store.data, stockMarket: {
    updatedAt: clock.getTime(), history: [{ at: clock.getTime(), prices: [100, 200, 300, 300, 300] }],
  } });
  return { filePath, store };
}

test('legacy wallets remain usable and market refreshes once per five-minute boundary across restarts', (t) => {
  const { store, filePath } = setup(t, { legacyMarket: false });
  store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', clock);
  assert.equal(store.data.stockMarket, undefined);
  const legacy = new EconomyStore(filePath);
  assert.equal(legacy.getWallet('guild', 'member').balance, 1000);
  assert.equal(legacy.refreshStockMarket(clock), true);
  assert.deepEqual(legacy.data.stockMarket.history[0].prices, [300, 300, 300, 300, 300]);
  const before = fs.readFileSync(filePath, 'utf8');
  assert.equal(legacy.refreshStockMarket(new Date(clock.getTime() + STOCK_RULES.intervalMs - 1), () => assert.fail()), false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  let rolls = 0;
  assert.equal(legacy.refreshStockMarket(later(1), (max) => { rolls += 1; return max - 1; }), true);
  assert.equal(rolls, 10);
  const restarted = new EconomyStore(filePath);
  assert.equal(restarted.refreshStockMarket(later(1), () => assert.fail()), false);
  assert.equal(restarted.data.stockMarket.history.length, 2);
  assert.equal(restarted.getStockQuote('parrot', '24h', later(1)).price, 390);
  assert.equal(restarted.getWallet('guild', 'member').balance, 1000);
});

test('legacy three-coin history lists menhera once without changing old prices or wallets', (t) => {
  for (const ticks of [0, 1, 10000]) {
    const { store, filePath } = setup(t);
    store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', clock);
    store.tradeStock('guild', 'member', 'buy', 'parrot', 1, 'buy', clock);
    const old = structuredClone(store.data);
    old.stockMarket.history = [-1, 0].map((tick) => ({ at: later(tick).getTime(), prices: [100, 200, 300] }));
    fs.writeFileSync(filePath, JSON.stringify(old));
    const loaded = new EconomyStore(filePath);
    const now = later(ticks);
    assert.equal(loaded.refreshStockMarket(now, () => 0), true);
    assert.deepEqual(loaded.data.guilds, old.guilds);
    assert.deepEqual(loaded.data.stockMarket.history.at(-1).prices, ticks === 0 ? [100, 200, 300, 300, 300] : [90, 180, 270, 300, 300]);
    assert.ok(loaded.data.stockMarket.history.slice(0, -1).every((entry) => entry.prices.length === 3));
    const quote = loaded.getStockQuote('menhera', '7d', now);
    assert.deepEqual(quote.points, [{ at: now.getTime(), price: 300 }]);
    assert.equal(quote.change, 0);
    assert.equal(quote.low, 300);
    assert.equal(quote.high, 300);
    const restarted = new EconomyStore(filePath);
    assert.equal(restarted.refreshStockMarket(now, () => assert.fail()), false);
    restarted.tradeStock('guild', 'member', 'buy', 'menhera', '0.5', 'new-buy', now);
    const held = new EconomyStore(filePath);
    assert.equal(held.getStockPortfolio('guild', 'member').positions.find((p) => p.stock.id === 'menhera').value, 150n);
    held.tradeStock('guild', 'member', 'sell', 'menhera', '0.5', 'new-sell', now);
    assert.deepEqual(held.getWallet('guild', 'member').stocks, old.guilds.guild.users.member.stocks);
    assert.equal(held.getWallet('guild', 'member').balance, 900);
  }
});

test('four-coin saves preserve renamed holdings and list jackpotdukong only once across restarts', (t) => {
  for (const ticks of [0, 1, 10000]) {
    const { store, filePath } = setup(t);
    store.adjustPoints('guild', 'member', 'set', 2000, 'owner', 'seed', clock);
    for (const id of ['parrot', 'hamster', 'menhera']) {
      store.tradeStock('guild', 'member', 'buy', id, 1, `buy-${id}`, clock);
    }
    const old = structuredClone(store.data);
    old.stockMarket.history = [-1, 0].map((tick) => ({ at: later(tick).getTime(), prices: [100, 200, 300, 300] }));
    fs.writeFileSync(filePath, JSON.stringify(old));
    const loaded = new EconomyStore(filePath);
    const now = later(ticks);
    assert.equal(loaded.refreshStockMarket(now, () => 0), true);
    assert.deepEqual(loaded.data.guilds, old.guilds);
    assert.deepEqual(loaded.data.stockMarket.history.at(-1).prices, ticks === 0 ? [100, 200, 300, 300, 300] : [90, 180, 270, 240, 300]);
    assert.ok(loaded.data.stockMarket.history.slice(0, -1).every((entry) => entry.prices.length === 4));
    assert.deepEqual(loaded.getStockQuote('jackpotdukong', '7d', now).points, [{ at: now.getTime(), price: 300 }]);
    assert.deepEqual(loaded.getStockPortfolio('guild', 'member').positions.map((p) => p.stock.name),
      ['앵무새의 비상', '햄스터의 챗바퀴', '멘헤라코인']);
    const restarted = new EconomyStore(filePath);
    assert.equal(restarted.refreshStockMarket(now, () => assert.fail()), false);
    restarted.tradeStock('guild', 'member', 'buy', 'jackpotdukong', '0.5', 'new-buy', now);
    const held = new EconomyStore(filePath);
    assert.equal(held.getStockPortfolio('guild', 'member').positions.find((p) => p.stock.id === 'jackpotdukong').value, 150n);
    held.tradeStock('guild', 'member', 'sell', 'jackpotdukong', '0.5', 'new-sell', now);
    assert.deepEqual(held.getWallet('guild', 'member').stocks, old.guilds.guild.users.member.stocks);
    assert.equal(held.getWallet('guild', 'member').balance, 1400);
  }
});

test('jackpotdukong draws 10 to 60 percent in both directions and rejects invalid samples atomically', () => {
  for (const [sample, direction, expected] of [[0, 0, 270], [0, 9999, 330], [5000, 0, 120], [5000, 9999, 480]]) {
    const data = {};
    advanceMarket(data, clock);
    const queue = [0, 0, 0, 0, 0, 0, 0, 0, sample, direction];
    advanceMarket(data, later(1), () => queue.shift());
    assert.deepEqual(data.stockMarket.history.at(-1).prices, [270, 270, 270, 240, expected]);
    assert.ok(validMarket(data.stockMarket));
  }
  for (const invalid of [-1, 5001, 0.5, NaN]) {
    const data = {};
    advanceMarket(data, clock);
    const before = structuredClone(data);
    const queue = [0, 0, 0, 0, 0, 0, 0, 0, invalid, 0];
    assert.throws(() => advanceMarket(data, later(1), () => queue.shift()), /Invalid stock market random sample/);
    assert.deepEqual(data, before);
  }
});

test('failed listing writes preserve the legacy file and reject disappearing coin history', (t) => {
  const { store, filePath } = setup(t);
  const old = structuredClone(store.data);
  old.stockMarket.history[0].prices.pop();
  fs.writeFileSync(filePath, JSON.stringify(old));
  const loaded = new EconomyStore(filePath);
  const before = fs.readFileSync(filePath, 'utf8');
  fs.mkdirSync(`${filePath}.tmp`);
  assert.throws(() => loaded.refreshStockMarket(clock));
  assert.deepEqual(loaded.data, old);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  const invalid = { updatedAt: later(1).getTime(), history: [
    { at: clock.getTime(), prices: [100, 200, 300, 300, 300] },
    { at: later(1).getTime(), prices: [100, 200, 300] },
  ] };
  assert.equal(validMarket(invalid), false);
});

test('menhera draws 20 to 90 percent in both directions and rejects out-of-range samples atomically', () => {
  for (const [sample, direction, expected] of [[0, 0, 240], [0, 9999, 360], [7000, 0, 30], [7000, 9999, 570]]) {
    const data = {};
    advanceMarket(data, clock);
    const queue = [0, 0, 0, 0, 0, 0, sample, direction, 0, 0];
    advanceMarket(data, later(1), () => queue.shift());
    assert.deepEqual(data.stockMarket.history.at(-1).prices, [270, 270, 270, expected, 270]);
    assert.ok(validMarket(data.stockMarket));
  }
  for (const invalid of [-1, 7001, 0.5, NaN]) {
    const data = {};
    advanceMarket(data, clock);
    const before = structuredClone(data);
    const queue = [0, 0, 0, 0, 0, 0, invalid, 0];
    assert.throws(() => advanceMarket(data, later(1), () => queue.shift()), /Invalid stock market random sample/);
    assert.deepEqual(data, before);
  }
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
  assert.equal(hour.low, 10);
  assert.equal(hour.high, 10);
  assert.throws(() => marketQuote(market, 'unknown', '24h', now), /Invalid/);
  assert.throws(() => marketQuote(market, 'parrot', 'constructor', now), /Invalid/);
});

test('a multi-year outage performs one bounded update and creates no invented intermediate history', () => {
  const data = {};
  advanceMarket(data, clock);
  let rolls = 0;
  const resumed = new Date('2046-10-16T03:00:00Z');
  advanceMarket(data, resumed, (max) => { rolls += 1; return max - 1; });
  assert.equal(rolls, 10);
  assert.equal(data.stockMarket.history.length, 1);
  assert.equal(marketQuote(data.stockMarket, 'parrot', '7d', resumed).points.length, 1);
  assert.ok(validMarket(data.stockMarket));
  const snapshot = structuredClone(data);
  assert.equal(advanceMarket(data, clock, () => assert.fail()), false);
  assert.deepEqual(data, snapshot);
});

test('extreme random paths keep listed prices within bounds and allow delisted zeroes', () => {
  for (const direction of ['up', 'down']) {
    const data = {};
    advanceMarket(data, clock);
    const sample = (max) => max === STOCK_RULES.directionSampleCount ? (direction === 'up' ? max - 1 : 0) : max - 1;
    advanceMarket(data, later(1), sample);
    assert.deepEqual(data.stockMarket.history.at(-1).prices, direction === 'up' ? [390, 390, 390, 570, 480] : [210, 210, 210, 30, 120]);
    data.stockMarket.history.at(-1).prices = STOCKS.map(() => direction === 'up' ? STOCK_RULES.maximumPrice : STOCK_RULES.minimumPrice);
    for (let tick = 2; tick <= 31; tick += 1) advanceMarket(data, later(tick), sample);
    assert.ok(validMarket(data.stockMarket));
    for (const { prices } of data.stockMarket.history) for (const price of prices) {
      assert.ok(Number.isInteger(price) && (price === 0 || price >= STOCK_RULES.minimumPrice) && price <= STOCK_RULES.maximumPrice);
    }
  }
});

test('each coin draws an independent per-coin magnitude and direction sample', () => {
  const data = {};
  advanceMarket(data, clock);
  const samples = [0, 9999, 1234, 0, 2000, 9999, 7000, 0, 5000, 9999];
  const ranges = [];
  advanceMarket(data, later(1), (max) => { ranges.push(max); return samples.shift(); });
  assert.deepEqual(ranges, [2001, 10000, 2001, 10000, 2001, 10000, 7001, 10000, 5001, 10000]);
  assert.equal(samples.length, 0);
  assert.deepEqual(data.stockMarket.history.at(-1).prices, [330, 233, 390, 30, 480]);
});

test('large moves retain both directions without a systematic compounded loss, including rounded prices', () => {
  for (const [price, magnitude] of [[10000, 3000], [20, 1234]]) {
    let logGrowth = 0;
    let rises = 0;
    const outcomes = new Set();
    for (let direction = 0; direction < STOCK_RULES.directionSampleCount; direction += 1) {
      const data = {};
      advanceMarket(data, clock);
      data.stockMarket.history[0].prices = STOCKS.map(() => price);
      advanceMarket(data, later(1), (max) => max === STOCK_RULES.directionSampleCount ? direction : max === 2001 ? magnitude - 1000 : 0);
      const next = data.stockMarket.history.at(-1).prices[0];
      logGrowth += Math.log(next / price) / STOCK_RULES.directionSampleCount;
      rises += next > price ? 1 : 0;
      outcomes.add(next);
    }
    assert.deepEqual([...outcomes], price === 10000 ? [7000, 13000] : [18, 22]);
    assert.ok(rises > STOCK_RULES.directionSampleCount / 2 && rises < STOCK_RULES.directionSampleCount * 0.6);
    assert.ok(Math.abs(logGrowth) < 0.00004, `Unexpected compounded drift at ${price}P: ${logGrowth}`);
  }
});

test('parrot retains its floor while the other coins can delist after a rebound', () => {
  const data = {};
  advanceMarket(data, clock);
  data.stockMarket.history[0].prices = STOCKS.map(() => STOCK_RULES.minimumPrice);
  advanceMarket(data, later(1), (max) => max - 1);
  assert.deepEqual(data.stockMarket.history.at(-1).prices, [13, 13, 13, 19, 16]);
  advanceMarket(data, later(2), (max) => max === STOCK_RULES.directionSampleCount ? 0 : max - 1);
  assert.deepEqual(data.stockMarket.history.at(-1).prices, [10, 0, 0, 0, 0]);
  assert.ok(validMarket(data.stockMarket));
});

test('the minimum draw moves the original coins by ten percent without pulling toward starting prices', () => {
  const data = {};
  advanceMarket(data, clock);
  data.stockMarket.history.at(-1).prices = [10000, 20, 500, 300, 300];
  advanceMarket(data, later(1), () => 0);
  assert.deepEqual(data.stockMarket.history.at(-1).prices, [9000, 18, 450, 240, 270]);
});

test('invalid magnitude or direction samples never partially advance a market', () => {
  const data = {};
  advanceMarket(data, clock);
  const before = structuredClone(data);
  for (const samples of [[2001, 1], [-1, 1], [1.5, 1], [0, STOCK_RULES.directionSampleCount], [0, -1], [0, 0.5]]) {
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
  store.refreshStockMarket(later(1), (max) => max - 1);
  const moved = structuredClone(store.data);
  moved.stockMarket.history.at(-1).prices[0] = 102;
  store.save(moved);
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
  const { store, filePath } = setup(t, { legacyMarket: false });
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
