const { randomInt } = require('node:crypto');
const { DRAW_PRIZES } = require('./economy-rules');

// Integer arithmetic stays exact even at the maximum supported wallet balance.
const percentage = (balance, percent) => Number(BigInt(balance) * BigInt(percent) / 100n);

function applyPointEvents(guild, userId, counts, memberIds, randomInteger = randomInt) {
  const wallet = guild.users[userId];
  const events = [];
  for (const prize of DRAW_PRIZES.filter((entry) => entry.lossPercent)) {
    const quantity = counts[prize.id];
    if (!quantity) continue;
    const before = wallet.balance;
    // Once rounding produces zero, every remaining repetition has the same effect.
    for (let index = 0; index < quantity; index += 1) {
      const amount = percentage(wallet.balance, prize.lossPercent);
      if (!amount) break;
      wallet.balance -= amount;
    }
    events.push({ id: prize.id, quantity, amount: before - wallet.balance });
  }

  const others = [...new Set(memberIds)].filter((id) => id !== userId);
  for (const type of ['steal', 'robbed']) {
    const quantity = counts[type];
    if (!quantity) continue;
    const targets = new Map();
    let remaining = quantity;
    let successes = 0;
    const donors = others.filter((id) => (guild.users[id]?.balance ?? 0) > 0);
    const activeDonors = donors.filter((id) => guild.users[id].balance >= 5);
    while (remaining > 0) {
      const candidates = type === 'steal' ? activeDonors : others;
      if (!candidates.length || (type === 'robbed' && wallet.balance < 5)) break;
      if (type === 'steal' && candidates.length < donors.length) {
        // Skip zero-point selections with a geometric draw. Successful donors
        // are still uniform; work is bounded by balances rather than draw count.
        const probability = candidates.length / donors.length;
        const uniform = randomInteger(2 ** 48 - 1) / (2 ** 48 - 1);
        const skipped = Math.floor(Math.log1p(-uniform) / Math.log1p(-probability));
        if (skipped >= remaining) break;
        remaining -= skipped;
      }
      const targetIndex = randomInteger(candidates.length);
      const targetId = candidates[targetIndex];
      const target = guild.users[targetId] ??= {
        balance: 0, attendanceDay: null, attendanceCount: 0,
        timeoutDay: null, timeoutRewards: 0, shields: 0, receipts: [],
      };
      const amount = percentage(type === 'steal' ? target.balance : wallet.balance, 20);
      const recipient = type === 'steal' ? wallet : target;
      if (BigInt(recipient.balance) + BigInt(amount) > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new RangeError('Point event exceeds the maximum wallet balance.');
      }
      const sign = type === 'steal' ? 1 : -1;
      wallet.balance += sign * amount;
      target.balance -= sign * amount;
      const summary = targets.get(targetId) ?? { userId: targetId, amount: 0, hits: 0 };
      summary.amount += amount;
      summary.hits += 1;
      summary.balance = target.balance;
      targets.set(targetId, summary);
      if (type === 'steal' && target.balance < 5) {
        activeDonors[targetIndex] = activeDonors.at(-1);
        activeDonors.pop();
      }
      remaining -= 1;
      successes += 1;
    }
    events.push({ id: type, quantity, amount: [...targets.values()].reduce((sum, entry) => sum + entry.amount, 0),
      targets: [...targets.values()], noEffect: quantity - successes });
  }
  return events;
}

module.exports = { percentage, applyPointEvents };
