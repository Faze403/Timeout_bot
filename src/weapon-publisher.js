const { createHash } = require('node:crypto');
const { WEAPON_NAME } = require('./weapon-rules');
const HEARTBEAT_MS = 60_000;
const publicKey = (id) => createHash('sha256').update(id).digest('hex').slice(0, 16);
const publicLabel = (value, max) => String(value ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max) || '이름 없음';

// Only explicit public fields leave the bot. Wallets, receipts and timeout records stay local.
function createSnapshotReader(client, store, { now = Date.now } = {}) {
  const rosters = new Map();
  return async () => {
    const guilds = [];
    let totalMembers = 0;
    for (const guild of client.guilds.cache.values()) {
      let roster = rosters.get(guild.id);
      if (!roster || now() - roster.at >= HEARTBEAT_MS) {
        const members = [];
        let after;
        for (;;) {
          const page = await guild.members.list({ limit: 1000, ...(after ? { after } : {}) });
          for (const member of page.values()) if (!member.user.bot) members.push(member);
          if (members.length > 10_000) throw new Error('Weapon roster exceeds snapshot limit.');
          if (page.size < 1000) break;
          const next = page.last().id;
          if (next === after) throw new Error('Weapon roster pagination did not advance.');
          after = next;
        }
        roster = { at: now(), members };
        rosters.set(guild.id, roster);
      }
      const names = roster.members.map((member) => publicLabel(member.displayName ?? member.user.globalName ?? member.user.username, 80));
      const nameCounts = new Map();
      for (const name of names) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      const members = roster.members.map((member, index) => {
        const weapon = store.getWeapon(guild.id, member.id);
        const suffix = nameCounts.get(names[index]) > 1 ? ` (@${member.user.username ?? publicKey(member.id).slice(0, 6)})` : '';
        return { key: publicKey(`${guild.id}:${member.id}`), name: names[index].slice(0, 80 - suffix.length) + suffix,
          level: weapon.level, attempts: weapon.attempts };
      }).sort((a, b) => b.level - a.level || a.name.localeCompare(b.name, 'ko') || a.key.localeCompare(b.key));
      totalMembers += members.length;
      if (guilds.length >= 100 || totalMembers > 10_000) throw new Error('Weapon snapshot exceeds size limit.');
      guilds.push({ key: publicKey(guild.id), name: publicLabel(guild.name, 100), members });
    }
    return { schemaVersion: 2, updatedAt: now(), weaponName: WEAPON_NAME, guilds };
  };
}

function createWeaponPublisher(readSnapshot, { url, secret, fetch: request = globalThis.fetch,
  now = Date.now, schedule = setInterval, cancel = clearInterval, logger = console } = {}) {
  if (!url && !secret) return null;
  try {
    const parsed = new URL(url);
    if (!secret || secret.length < 32 || parsed.username || parsed.password || parsed.search || parsed.hash
      || parsed.pathname !== '/api/publish'
      || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)))) throw new Error('config');
  } catch {
    logger.error('무기 웹 연동 설정을 확인해 주세요. MARKET_PUBLISH_URL과 32자 이상의 MARKET_PUBLISH_SECRET이 필요합니다.');
    return null;
  }
  let timer, running, stopPromise, lastSnapshot;
  let closing = false, started = false, dirty = false, lastSentAt = 0;
  async function send(status) {
    try {
      const snapshot = status === 'closed' && lastSnapshot ? lastSnapshot : await readSnapshot();
      const sentAt = Math.max(now(), lastSentAt + 1);
      lastSentAt = sentAt;
      const body = JSON.stringify({ sentAt, status, snapshot });
      if (Buffer.byteLength(body, 'utf8') > 2_000_000) throw new Error('size');
      const response = await request(url, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` }, body, signal: AbortSignal.timeout(8_000) });
      if (!response.ok) throw new Error('publish');
      lastSnapshot = snapshot;
      return true;
    } catch {
      logger.error('무기 현황 전송에 실패했습니다. 저장된 강화 결과는 유지하며 다음 동기화 때 재시도합니다.');
      return false;
    }
  }
  function publish() {
    if (closing) return Promise.resolve(false);
    dirty = true;
    if (running) return running;
    running = (async () => {
      do {
        dirty = false;
        if (!await send('open')) return false;
      } while (dirty && !closing);
      return true;
    })().finally(() => { running = undefined; });
    return running;
  }
  return { publish,
    start() {
      if (started || closing) return;
      started = true;
      void publish();
      timer = schedule(() => { void publish(); }, HEARTBEAT_MS);
      timer.unref?.();
    },
    stop() {
      if (stopPromise) return stopPromise;
      closing = true;
      cancel(timer);
      stopPromise = (async () => { await running; return send('closed'); })();
      return stopPromise;
    },
  };
}

module.exports = { HEARTBEAT_MS, createSnapshotReader, createWeaponPublisher };
