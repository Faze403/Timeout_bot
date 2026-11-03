const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { Collection } = require('discord.js');
const { createSnapshotReader, createWeaponPublisher } = require('../src/weapon-publisher');
const clock = Date.UTC(2026, 9, 29, 12);
const secret = 'test-weapon-publish-secret-over-32-characters';
const flush = () => new Promise(setImmediate);

test('public roster includes every current human at zero, excludes bots/former members, and publishes no wallets or Discord IDs', async () => {
  let calls = 0;
  const members = new Collection([
    ['12345', { id: '12345', displayName: '앵무새', user: { bot: false } }],
    ['67890', { id: '67890', displayName: '새 멤버', user: { bot: false } }],
    ['bot', { id: 'bot', user: { bot: true } }],
  ]);
  const client = { guilds: { cache: new Map([['guild', { id: 'guild', name: '모든 무기', members: { async list() { calls++; return members; } } }]]) } };
  const store = { data: { balance: 999999, receipts: ['secret'] }, getWeapon(_g, user) { return { level: user === '12345' ? 16 : 0, attempts: user === '12345' ? 80 : 0 }; } };
  const reader = createSnapshotReader(client, store, { now: () => clock });
  const snapshot = await reader();
  assert.equal(snapshot.guilds[0].members.length, 2); assert.equal(snapshot.guilds[0].members[1].level, 0);
  assert.equal(snapshot.guilds[0].members[0].key.length, 16);
  assert.doesNotMatch(JSON.stringify(snapshot), /12345|67890|receipts|balance|secret/);
  await reader(); assert.equal(calls, 1);
  const { validSnapshot } = await import('../web/weapons.mjs'); assert.equal(validSnapshot(snapshot), true);
  members.get('67890').displayName = '앵무새';
  members.get('12345').user.username = 'parrot'; members.get('67890').user.username = 'new_member';
  const duplicates = await createSnapshotReader(client, store, { now: () => clock })();
  assert.match(duplicates.guilds[0].members[0].name, /@parrot/);
  assert.match(duplicates.guilds[0].members[1].name, /@new_member/);
});

test('roster pagination visits members beyond the first thousand and errors never produce partial snapshots', async () => {
  const first = new Collection(Array.from({ length: 1000 }, (_, i) => [String(i), { id: String(i), displayName: `멤버 ${i}`, user: { bot: false } }]));
  let failed = false; const seen = [];
  const guild = { id: 'g', name: '큰 서버', members: { async list(options) { seen.push(options.after); if (!options.after) return first;
    if (failed) throw new Error('Discord'); return new Collection([['last', { id: 'last', displayName: '마지막', user: { bot: false } }]]); } } };
  const store = { getWeapon: () => ({ level: 0, attempts: 0 }) };
  const client = { guilds: { cache: new Map([['g', guild]]) } };
  assert.equal((await createSnapshotReader(client, store)()).guilds[0].members.length, 1001);
  assert.deepEqual(seen, [undefined, '999']);
  failed = true; await assert.rejects(createSnapshotReader(client, store)(), /Discord/);
});

test('publisher coalesces changes in flight, retries rejected requests and orders shutdown after active publish', async () => {
  const { demoWeapons } = await import('../scripts/weapons-demo.mjs');
  let sample = demoWeapons('open', clock).snapshot;
  let release; const packets = []; let ticks; let failures = 0;
  const publisher = createWeaponPublisher(async () => structuredClone(sample), {
    url: 'https://example.com/api/publish', secret, now: () => clock, logger: { error() { failures++; } },
    schedule: (fn) => { ticks = fn; return { unref() {} }; }, cancel() {},
    fetch: async (_url, request) => { const packet = JSON.parse(request.body); packets.push(packet);
      if (packets.length === 1) await new Promise((r) => { release = r; });
      return new Response('{}', { status: packets.length === 3 ? 503 : 200 }); },
  });
  publisher.start(); await flush();
  sample.guilds[0].members[0].attempts++;
  const pending = publisher.publish(); release(); await pending;
  assert.equal(packets.length, 2); assert.equal(packets[1].snapshot.guilds[0].members[0].attempts, sample.guilds[0].members[0].attempts);
  ticks(); await flush(); assert.equal(failures, 1);
  ticks(); await flush(); assert.equal(packets.length, 4);
  const closing = publisher.stop(); await closing;
  assert.equal(packets.at(-1).status, 'closed');
  assert.equal(await publisher.publish(), false);
  assert.ok(packets.every((p, i) => i === 0 || p.sentAt > packets[i - 1].sentAt));
  assert.equal(createWeaponPublisher(async () => sample, {}), null);
});

test('snapshot validation rejects private fields, invalid levels, duplicate keys, excessive members and invalid text', async () => {
  const { validSnapshot } = await import('../web/weapons.mjs');
  const { demoWeapons } = await import('../scripts/weapons-demo.mjs');
  const source = demoWeapons('open', clock).snapshot;
  assert.equal(validSnapshot(source), true);
  for (const mutate of [
    s => { s.balance = 4; }, s => { s.guilds[0].members[0].userId = 'private'; },
    s => { s.guilds[0].members[0].level = 21; }, s => { s.guilds[0].members[0].attempts = -1; },
    s => { s.guilds[0].members[0].name = '\n'; }, s => { s.guilds[0].members.push(s.guilds[0].members[0]); },
    s => { s.guilds.push(s.guilds[0]); }, s => { s.guilds[0].members = Array.from({ length: 10001 }, () => s.guilds[0].members[0]); },
  ]) { const invalid = structuredClone(source); mutate(invalid); assert.equal(validSnapshot(invalid), false); }
});

test('real SQL API authenticates publishes, replaces season 1 data, expires heartbeat and preserves final snapshot', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const { createWorker } = await import('../cloudflare/worker.mjs');
  const { demoWeapons } = await import('../scripts/weapons-demo.mjs');
  const sqlite = new DatabaseSync(':memory:'); t.after(() => sqlite.close());
  sqlite.exec(fs.readFileSync(path.resolve(__dirname, '../cloudflare/schema.sql'), 'utf8'));
  const DB = { prepare(sql) { const statement = sqlite.prepare(sql); let args = []; return {
    bind(...values) { args = values; return this; }, async first() { return statement.get(...args) ?? null; },
    async run() { return { meta: { changes: Number(statement.run(...args).changes) } }; },
  }; } };
  let current = clock;
  const worker = createWorker({ now: () => current });
  const env = { DB, MARKET_PUBLISH_SECRET: secret, ASSETS: { fetch: async () => new Response('asset') } };
  const get = () => worker.fetch(new Request('https://test/api/weapons'), env);
  const post = (packet, key = secret) => worker.fetch(new Request('https://test/api/publish', { method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(packet) }), env);
  sqlite.prepare('INSERT INTO market_state VALUES (1, ?, ?, ?, ?)').run(JSON.stringify({ schemaVersion: 1, coins: [] }), 'closed', clock - 1, clock - 1);
  assert.equal((await (await get()).json()).status, 'waiting');
  const snapshot = demoWeapons('open', clock).snapshot;
  const packet = { sentAt: clock, status: 'open', snapshot };
  assert.equal((await post(packet, 'wrong')).status, 401);
  assert.equal((await post({ ...packet, secret })).status, 400);
  assert.equal((await post({ ...packet, sentAt: clock - 120001 })).status, 400);
  assert.equal((await post(packet)).status, 200);
  assert.equal((await post(packet)).status, 409);
  assert.deepEqual((await (await get()).json()).snapshot, snapshot);
  current += 180000;
  assert.equal((await (await get()).json()).status, 'closed');
  assert.equal((await post({ status: 'open', sentAt: current })).status, 200);
  assert.equal((await (await get()).json()).status, 'open');
  assert.equal((await post({ status: 'closed', sentAt: current + 1 })).status, 200);
  assert.equal((await (await get()).json()).status, 'closed');
  assert.equal((await worker.fetch(new Request('https://test/api/market'), env)).status, 404);
  assert.equal((await post({ ...packet, huge: 'x'.repeat(2_000_001) })).status, 400);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM market_state').get().n, 1);
  assert.equal(await (await worker.fetch(new Request('https://test/'), env)).text(), 'asset');
});
