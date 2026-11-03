const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (value, names) => object(value) && Object.keys(value).length === names.length && Object.keys(value).every((key) => names.includes(key));
const natural = (v) => Number.isSafeInteger(v) && v >= 0;
const key = (v) => typeof v === 'string' && /^[a-f0-9]{16}$/.test(v);
const label = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f]/.test(v);
export function validSnapshot(snapshot) {
  if (!keys(snapshot, ['schemaVersion', 'updatedAt', 'weaponName', 'guilds']) || snapshot.schemaVersion !== 2
    || !natural(snapshot.updatedAt) || !label(snapshot.weaponName, 80) || !Array.isArray(snapshot.guilds) || snapshot.guilds.length > 100) return false;
  let count = 0;
  const guildKeys = new Set();
  return snapshot.guilds.every((guild) => {
    if (!keys(guild, ['key', 'name', 'members']) || !key(guild.key) || guildKeys.has(guild.key)
      || !label(guild.name, 100) || !Array.isArray(guild.members)) return false;
    guildKeys.add(guild.key);
    const memberKeys = new Set();
    return guild.members.every((member) => {
      if (++count > 10_000 || !keys(member, ['key', 'name', 'level', 'attempts']) || !key(member.key)
        || memberKeys.has(member.key) || !label(member.name, 80) || !Number.isInteger(member.level)
        || member.level < 0 || member.level > 20 || !natural(member.attempts) || member.attempts < member.level) return false;
      memberKeys.add(member.key);
      return true;
    });
  });
}

export function syncStatus(data, now = Date.now()) {
  if (!data.snapshot) return 'waiting';
  return data.status === 'open' && natural(data.lastSeenAt) && now - data.lastSeenAt < 180_000 ? 'open' : 'closed';
}
export const tier = (level) => level >= 16 ? 'legend' : level >= 10 ? 'epic' : level >= 5 ? 'rare' : 'normal';
