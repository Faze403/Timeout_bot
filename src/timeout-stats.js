const fs = require('node:fs');
const path = require('node:path');

class TimeoutStatsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { version: 1, guilds: {} };

    try {
      this.data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw new Error(`Failed to load timeout counts from ${filePath}`, { cause: error });
    }

    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isObject(this.data) || this.data.version !== 1 || !isObject(this.data.guilds)
      || !Object.values(this.data.guilds).every((guild) => isObject(guild) && isObject(guild.users)
        && Object.values(guild.users).every((count) => Number.isSafeInteger(count) && count > 0))) {
      throw new Error(`Invalid timeout counts in ${filePath}; the file has not been overwritten.`);
    }
  }

  recordTimeout(guildId, userId) {
    const users = this.data.guilds[guildId]?.users ?? {};
    const count = (users[userId] ?? 0) + 1;
    if (!Number.isSafeInteger(count)) throw new Error('Timeout count exceeds the safe integer limit.');

    const nextData = {
      version: 1,
      guilds: { ...this.data.guilds, [guildId]: { users: { ...users, [userId]: count } } },
    };

    // Save the complete snapshot before committing the in-memory count.
    // Renaming a file in the same directory avoids exposing a partial JSON write.
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(nextData, null, 2)}\n`, 'utf8');
      fs.renameSync(temporaryPath, this.filePath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch { /* Preserve the original save error. */ }
      throw error;
    }
    this.data = nextData;
  }

  getGuildStats(guildId) {
    const users = this.data.guilds[guildId]?.users ?? {};
    const entries = Object.entries(users)
      .map(([userId, count]) => ({ userId, count }))
      .sort((a, b) => b.count - a.count || a.userId.localeCompare(b.userId));

    let total = 0;
    let rank = 0;
    let previousCount;
    for (const entry of entries) {
      total += entry.count;
      if (entry.count !== previousCount) rank += 1;
      entry.rank = rank;
      previousCount = entry.count;
    }
    return { total, entries };
  }
}

module.exports = { TimeoutStatsStore };
