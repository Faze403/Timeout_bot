const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EconomyStore } = require('../src/economy-store');
const { publicSnapshot, createMarketPublisher, HEARTBEAT_MS } = require('../src/market-publisher');
const { startMarketTicker, marketQuote } = require('../src/stock-market');
const secret = 'test-only-secret-012345678901234567890';
const clock = Date.UTC(2026, 9, 16, 12);
const modules = Promise.all([import('../web/market.mjs'), import('../cloudflare/worker.mjs'), import('../scripts/market-demo.mjs')]);

async function store() {
  const [, , { demoMarket }] = await modules;
  const sample = demoMarket('open', clock).snapshot;
  return { data: { version: 1, guilds: { privateGuild: { users: { privateUser: { balance: 987654, receipts: ['private'] } } } },
    stockMarket: { updatedAt: sample.updatedAt, history: sample.history } } };
}

function publisher(economy, options = {}) {
  const requests = []; const timers = []; const errors = [];
  const instance = createMarketPublisher(economy, { url: 'https://market.example/api/publish', secret, now: () => clock,
    fetch: async (url, options) => { requests.push({ url, ...options, packet: JSON.parse(options.body) }); return { ok: true }; },
    schedule(fn, ms) { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; }, cancel(timer) { if (timer) timer.cancelled = true; },
    logger: { error(message) { errors.push(message); } }, ...options });
  return { instance, requests, timers, errors };
}

test('public export contains only coin metadata and prices and does not mutate private economy data', async () => {
  const economy = await store(); const before = structuredClone(economy.data);
  const snapshot = publicSnapshot(economy);
  const [{ validSnapshot }] = await modules;
  assert.ok(validSnapshot(snapshot));
  assert.doesNotMatch(JSON.stringify(snapshot), /privateGuild|privateUser|987654|receipts|balance/);
  snapshot.history[0].prices[0] = 1;
  assert.deepEqual(economy.data, before);
});

test('publisher is opt-in and rejects partial, insecure, credential-bearing or malformed configuration', async () => {
  const economy = await store();
  assert.equal(createMarketPublisher(economy), null);
  for (const options of [{ url: 'https://market.example/api/publish' }, { secret },
    { url: 'http://market.example/api/publish', secret }, { url: 'https://user:password@market.example/api/publish', secret },
    { url: 'https://market.example/api/publish?key=secret', secret }, { url: 'https://market.example/api/publish', secret: 'short' }]) {
    assert.equal(createMarketPublisher(economy, { ...options, logger: { error() {} } }), null);
  }
});

test('one small heartbeat per minute, full snapshots only on price changes, and an ordered close', async () => {
  const economy = await store(); const { instance, requests, timers } = publisher(economy);
  instance.start(); await instance.publish(); instance.start();
  assert.equal(requests.length, 1); assert.ok(requests[0].packet.snapshot);
  assert.equal(requests[0].redirect, 'error'); assert.equal(timers.length, 1); assert.equal(timers[0].ms, HEARTBEAT_MS);
  await instance.publish();
  assert.equal(requests[1].packet.snapshot, undefined);
  assert.ok(requests[1].body.length < 100);
  const entry = economy.data.stockMarket.history.at(-1);
  economy.data.stockMarket.updatedAt += 300_000;
  economy.data.stockMarket.history.push({ at: entry.at + 300_000, prices: [105, 210, 315, 300, 300] });
  economy.data.stockMarket.history.shift();
  await instance.publish(); assert.ok(requests[2].packet.snapshot);
  await instance.stop(); await instance.stop();
  assert.equal(requests.at(-1).packet.status, 'closed'); assert.equal(requests.length, 4);
  assert.equal(timers[0].cancelled, true); assert.equal(await instance.publish(), false);
  assert.ok(requests.every((entry, i) => !i || entry.packet.sentAt > requests[i - 1].packet.sentAt));
});

test('closing waits for the pending open and cannot be overtaken by a heartbeat', async () => {
  const packets = []; let release;
  const { instance } = publisher(await store(), { fetch: async (_url, options) => {
    packets.push(JSON.parse(options.body));
    if (packets.length === 1) await new Promise((resolve) => { release = resolve; });
    return { ok: true };
  } });
  const opening = instance.publish(); const close = instance.stop();
  assert.equal(packets.length, 1); assert.equal(await instance.publish(), false);
  release(); await opening; await close;
  assert.deepEqual(packets.map((packet) => packet.status), ['open', 'closed']);
});

test('corrected prices at the same timestamp send a full snapshot', async () => {
  const economy = await store(); const { instance, requests } = publisher(economy);
  await instance.publish();
  const prices = economy.data.stockMarket.history.at(-1).prices;
  prices[0] = prices[0] === 10 ? 11 : 10;
  await instance.publish();
  assert.equal(requests[0].packet.snapshot.updatedAt, requests[1].packet.snapshot.updatedAt);
  assert.equal(requests[1].packet.snapshot.history.at(-1).prices[0], prices[0]);
});

test('a price update during transmission is drained immediately rather than waiting for a heartbeat', async () => {
  const economy = await store(); const packets = []; let release;
  const { instance } = publisher(economy, { fetch: async (_url, options) => {
    packets.push(JSON.parse(options.body));
    if (packets.length === 1) await new Promise((resolve) => { release = resolve; });
    return { ok: true };
  } });
  const first = instance.publish();
  const prices = economy.data.stockMarket.history.at(-1).prices;
  prices[0] = prices[0] === 10 ? 11 : 10;
  const second = instance.publish();
  release(); await Promise.all([first, second]);
  assert.equal(packets.length, 2);
  assert.equal(packets[1].snapshot.history.at(-1).prices[0], prices[0]);
});

test('command-driven prices notify web after persistence while ordinary wallet changes and failed saves do not', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-market-notify-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const file = path.join(root, 'economy.json'); const updates = [];
  const economy = new EconomyStore(file, { onMarketUpdate() {
    updates.push(JSON.parse(fs.readFileSync(file, 'utf8')).stockMarket.updatedAt);
  } });
  economy.refreshStockMarket(new Date(clock));
  economy.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', new Date(clock));
  assert.deepEqual(updates, [clock]);
  economy.tradeStock('guild', 'member', 'buy', 'parrot', 1, 'buy', new Date(clock + 300_000), (max) => max - 1);
  assert.deepEqual(updates, [clock, clock + 300_000]);
  assert.equal(economy.refreshStockMarket(new Date(clock + 300_000)), false);
  fs.mkdirSync(`${file}.tmp`);
  assert.throws(() => economy.refreshStockMarket(new Date(clock + 600_000)));
  assert.deepEqual(updates, [clock, clock + 300_000]);
});

test('a failing web notification cannot roll back a committed price or wallet transaction', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-market-notify-failure-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const file = path.join(root, 'economy.json'); const failures = [];
  const economy = new EconomyStore(file, { onMarketUpdate() { throw new Error('offline'); },
    logger: { error(...args) { failures.push(args); } } });
  assert.equal(economy.refreshStockMarket(new Date(clock)), true);
  assert.deepEqual(new EconomyStore(file).data, economy.data);
  assert.equal(failures.length, 1);
});

test('publication failures do not change economy data or leak secrets and resend a complete snapshot', async () => {
  const economy = await store(); const before = structuredClone(economy.data); const packets = []; let fail = true;
  const { instance, errors } = publisher(economy, { fetch: async (_url, options) => {
    packets.push(JSON.parse(options.body)); if (fail) throw new Error(secret); return { ok: true };
  } });
  assert.equal(await instance.publish(), false); fail = false; assert.equal(await instance.publish(), true);
  assert.ok(packets.every((packet) => packet.snapshot)); assert.deepEqual(economy.data, before);
  assert.equal(errors.length, 1); assert.ok(!errors[0].includes(secret));
});

test('a reset cloud database requests a full snapshot on the next heartbeat', async () => {
  let calls = 0; const packets = [];
  const { instance } = publisher(await store(), { fetch: async (_url, options) => {
    packets.push(JSON.parse(options.body)); calls += 1; return { ok: calls !== 2, status: calls === 2 ? 409 : 200 };
  } });
  await instance.publish(); await instance.publish(); await instance.publish();
  assert.equal(packets[1].snapshot, undefined); assert.ok(packets[2].snapshot);
});

test('ticker notifies web only after a successful persisted price update', () => {
  let changes = 0; let changed = false;
  const timers = [];
  const stop = startMarketTicker({ refreshStockMarket() { return changed; } }, {
    now: () => new Date(clock), schedule(fn) { const timer = { fn }; timers.push(timer); return timer; }, cancel() {},
    onUpdate() { changes += 1; },
  });
  assert.equal(changes, 0); changed = true; timers[0].fn(); assert.equal(changes, 1); stop();
});

test('bot ready closes the web market without starting prices or open heartbeats', async () => {
  const { createHarness } = require('../test-support/bot-harness');
  const { Events } = require('discord.js');
  const events = [];
  const { handlers, calls } = createHarness({
    env: { MARKET_PUBLISH_URL: 'https://market.example/api/publish', MARKET_PUBLISH_SECRET: secret },
    marketPublisher: { start() { events.push('start'); }, publish() { events.push('price'); }, async stop() {
      assert.equal(calls.marketStarts, 0); events.push('close');
    } },
  });
  handlers.get(Events.ClientReady)({ user: { tag: 'test' }, guilds: { cache: new Map() } });
  assert.deepEqual(events, ['close']);
  assert.equal(calls.economyOptions, undefined);
  handlers.get('SIGINT')(); await new Promise(setImmediate);
  assert.deepEqual(events, ['close', 'close']); assert.equal(calls.exitCode, 130);
  assert.equal(calls.destroyed, true);
  handlers.get('SIGTERM')(); assert.equal(events.length, 2);
});

test('heartbeat expiry closes a market while preserving its exact frozen chart for weeks', async () => {
  const [{ marketStatus, quote }, , { demoMarket }] = await modules;
  const data = demoMarket('open', clock);
  assert.equal(marketStatus(data, clock + 179_999), 'open'); assert.equal(marketStatus(data, clock + 180_000), 'closed');
  const chart = quote(data.snapshot, 'parrot', '24h');
  assert.equal(chart.points.length, 279); assert.ok(chart.segments.length > 1);
  assert.equal(quote(data.snapshot, 'hamster', '1h').points.length, 13);
  assert.ok(quote(data.snapshot, 'mung', '7d').points.length <= 170);
  assert.equal(marketStatus(data, clock + 30 * 86400_000), 'closed');
  assert.deepEqual(quote(data.snapshot, 'parrot', '24h'), chart);
  data.status = 'closed'; assert.equal(marketStatus(data, clock), 'closed');
  assert.equal(marketStatus({ snapshot: null }, clock), 'waiting');
});

test('web accepts three- and four-coin snapshots and charts only actual new listing records', async () => {
  const [{ validSnapshot, quote }, , { demoMarket }] = await modules;
  for (const count of [3, 4]) {
    const snapshot = demoMarket('open', clock).snapshot;
    const added = snapshot.coins[count];
    for (const entry of snapshot.history) entry.prices.length = count;
    snapshot.coins.length = count;
    assert.equal(validSnapshot(snapshot), true);
    assert.throws(() => quote(snapshot, added.id), /Invalid coin/);
    snapshot.coins.push(added);
    assert.equal(validSnapshot(snapshot), false);
    snapshot.history.at(-1).prices.push(300);
    assert.equal(validSnapshot(snapshot), true);
    const listed = quote(snapshot, added.id, '7d');
    assert.deepEqual(listed.points, [{ at: snapshot.updatedAt, price: 300 }]);
    assert.equal(listed.percent, 0);
    assert.equal(listed.low, 300);
    assert.equal(listed.high, 300);
    snapshot.history[0].prices.push(300);
    assert.equal(validSnapshot(snapshot), false);
  }
});

test('web and Discord use identical period returns at tick boundaries, between ticks and after closure', async () => {
  const [{ quote }, , { demoMarket }] = await modules;
  const snapshot = demoMarket('open', clock).snapshot;
  snapshot.history = [[-7 * 86400_000, 100], [-86400_000, 200], [-3600_000, 400], [0, 500]]
    .map(([offset, price]) => ({ at: snapshot.updatedAt + offset, prices: snapshot.coins.map(() => price) }));
  const market = { updatedAt: snapshot.updatedAt, history: snapshot.history };
  for (const [period, baseline, expected] of [['1h', 400, 25], ['24h', 200, 150], ['7d', 100, 400]]) {
    const web = quote(snapshot, 'parrot', period);
    assert.equal(web.startPrice, baseline);
    assert.equal(web.percent, expected);
    assert.equal(web.partialRange, false);
    for (const delay of [0, 30_000, 30 * 86400_000]) {
      const discord = marketQuote(market, 'parrot', period, new Date(clock + delay));
      assert.equal(discord.startPrice, web.startPrice);
      assert.equal(discord.changePercent, web.percent);
      assert.equal(discord.startedAt, web.startedAt);
      assert.equal(discord.endAt, snapshot.updatedAt);
      assert.equal(discord.partialRange, web.partialRange);
      assert.deepEqual(discord.points, web.points);
    }
  }
  snapshot.history = snapshot.history.slice(-2);
  const shortMarket = { updatedAt: snapshot.updatedAt, history: snapshot.history };
  for (const period of ['24h', '7d']) {
    assert.equal(quote(snapshot, 'parrot', period).partialRange, true);
    assert.equal(marketQuote(shortMarket, 'parrot', period).partialRange, true);
  }
});

test('snapshot validation rejects private fields, excessive history, bad prices and wrong ordering', async () => {
  const [{ validSnapshot }, , { demoMarket }] = await modules;
  for (const corrupt of [
    (value) => { value.guilds = {}; }, (value) => { value.coins[0].balance = 100; },
    (value) => { value.history[0].prices[0] = 0; }, (value) => { value.history[0].at += 1; },
    (value) => { value.history.push(value.history.at(-1)); }, (value) => { value.coins.reverse(); },
    (value) => { value.history[0].receipts = []; },
  ]) { const value = demoMarket('open', clock).snapshot; corrupt(value); assert.equal(validSnapshot(value), false); }
});

let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* Node 18 still runs all non-SQL tests. */ }

test('cloud endpoint: real SQLite persistence, authentication, ordering, stale closure and bounded storage', { skip: !DatabaseSync }, async (t) => {
  const [, { createWorker }, { demoMarket }] = await modules;
  const sqlite = new DatabaseSync(':memory:'); t.after(() => sqlite.close());
  sqlite.exec(fs.readFileSync(path.resolve(__dirname, '../cloudflare/schema.sql'), 'utf8'));
  const DB = { prepare(sql) { const statement = sqlite.prepare(sql); let args = [];
    return { bind(...values) { args = values; return this; }, async first() { return statement.get(...args) ?? null; },
      async run() { const result = statement.run(...args); return { meta: { changes: Number(result.changes) } }; } };
  } };
  let current = clock;
  const worker = createWorker({ now: () => current });
  const env = { DB, MARKET_PUBLISH_SECRET: secret, ASSETS: { fetch: async () => new Response('asset') } };
  const get = () => worker.fetch(new Request('https://market.example/api/market'), env);
  const post = (packet, key = secret) => worker.fetch(new Request('https://market.example/api/publish', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(packet),
  }), env);
  assert.equal((await (await get()).json()).status, 'waiting');
  const snapshot = demoMarket('open', clock).snapshot;
  const packet = { snapshot, status: 'open', sentAt: clock };
  assert.equal((await post(packet, 'wrong')).status, 401);
  assert.equal((await post({ ...packet, sentAt: clock - 120001 })).status, 400);
  assert.equal((await post({ ...packet, snapshot: { ...snapshot, guilds: {} } })).status, 400);
  assert.equal((await post({ ...packet, privateWallet: {} })).status, 400);
  assert.equal((await post({ status: 'open', sentAt: clock })).status, 409);
  assert.equal((await post(packet)).status, 200);
  assert.equal((await (await get()).json()).status, 'open');
  current += 180_000;
  const closed = await (await get()).json(); assert.equal(closed.status, 'closed'); assert.deepEqual(closed.snapshot, snapshot);
  assert.equal((await post({ status: 'open', sentAt: current })).status, 200);
  assert.equal((await (await get()).json()).status, 'open');
  assert.equal((await post({ status: 'closed', sentAt: current + 1 })).status, 200);
  assert.equal((await post({ status: 'open', sentAt: current })).status, 409);
  assert.equal((await (await get()).json()).status, 'closed');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM market_state').get().count, 1);
  const publicData = JSON.stringify(await (await get()).json()); assert.ok(!publicData.includes(secret)); assert.ok(!publicData.includes('sent_at'));
  assert.equal(await (await worker.fetch(new Request('https://market.example/'), env)).text(), 'asset');
  assert.equal((await worker.fetch(new Request('https://market.example/api/market', { method: 'POST' }), env)).status, 404);
  assert.equal((await post({ ...packet, sentAt: current + 2, extra: 'a'.repeat(251_000) })).status, 400);
});
