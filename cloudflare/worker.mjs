import { validSnapshot, syncStatus } from '../web/weapons.mjs';

const MAX_BODY_BYTES = 2_000_000;
const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });

async function authorized(request, secret) {
  if (typeof secret !== 'string' || secret.length < 32) return false;
  const supplied = request.headers.get('Authorization') ?? '';
  if (supplied.length > 512) return false;
  const hash = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const [actual, expected] = await Promise.all([hash(supplied), hash(`Bearer ${secret}`)]);
  let difference = 0;
  for (let i = 0; i < actual.length; i += 1) difference |= actual[i] ^ expected[i];
  return difference === 0;
}

async function readPacket(request) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) throw new Error('content-type');
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) throw new Error('size');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('body');
  const chunks = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BODY_BYTES) { await reader.cancel(); throw new Error('size'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export function createWorker({ now = Date.now } = {}) {
  return {
    async fetch(request, env) {
      const pathname = new URL(request.url).pathname;
      if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
      try {
        if (pathname === '/api/weapons' && request.method === 'GET') {
          const row = await env.DB.prepare('SELECT payload, status, last_seen_at FROM market_state WHERE id = 1').first();
          const serverTime = now();
          const snapshot = row ? JSON.parse(row.payload) : null;
          // Existing installations keep their table; an old coin snapshot is never exposed as weapons.
          if (!validSnapshot(snapshot)) return json({ snapshot: null, status: 'waiting', lastSeenAt: null, serverTime });
          const data = { snapshot, status: row.status, lastSeenAt: row.last_seen_at, serverTime };
          data.status = syncStatus(data, serverTime);
          return json(data);
        }
        if (pathname === '/api/publish' && request.method === 'POST') {
          if (!await authorized(request, env.MARKET_PUBLISH_SECRET)) return json({ error: 'Unauthorized' }, 401);
          let packet;
          try { packet = await readPacket(request); } catch { return json({ error: 'Invalid body' }, 400); }
          const time = now();
          if (!packet || typeof packet !== 'object' || Array.isArray(packet)
            || !Object.keys(packet).every((key) => ['sentAt', 'status', 'snapshot'].includes(key))
            || !['open', 'closed'].includes(packet.status) || !Number.isSafeInteger(packet.sentAt)
            || Math.abs(packet.sentAt - time) > 120_000
            || (packet.snapshot !== undefined && (!validSnapshot(packet.snapshot) || packet.snapshot.updatedAt > time + 30_000))) {
            return json({ error: 'Invalid weapon packet' }, 400);
          }
          // One bounded snapshot row: history does not accumulate in the cloud.
          let result;
          if (packet.snapshot) {
            result = await env.DB.prepare(`INSERT INTO market_state (id, payload, status, sent_at, last_seen_at)
              VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload,
              status = excluded.status, sent_at = excluded.sent_at, last_seen_at = excluded.last_seen_at
              WHERE excluded.sent_at > market_state.sent_at`)
              .bind(JSON.stringify(packet.snapshot), packet.status, packet.sentAt, time).run();
          } else {
            result = await env.DB.prepare(`UPDATE market_state SET status = ?, sent_at = ?, last_seen_at = ?
              WHERE id = 1 AND sent_at < ?`).bind(packet.status, packet.sentAt, time, packet.sentAt).run();
          }
          if (!result.meta.changes) return json({ error: 'Snapshot required or newer packet already accepted' }, 409);
          return json({ ok: true });
        }
        return json({ error: 'Not found' }, 404);
      } catch {
        return json({ error: 'Weapon overview temporarily unavailable' }, 503);
      }
    },
  };
}

export default createWorker();
