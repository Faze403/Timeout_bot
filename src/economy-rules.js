const { randomInt } = require('node:crypto');

const RULES = Object.freeze({
  attendancePoints: Number.MAX_SAFE_INTEGER,
  timeoutPoints: 20,
  timeoutRewardsPerDay: 3,
  minimumBet: 10,
  // The doubled payout must remain an exactly representable integer.
  maximumBet: Math.floor(Number.MAX_SAFE_INTEGER / 2),
  drawCost: 100,
  drawRange: 800_000,
  rarePrizeGate: 100_000_000_000_000,
  ownerTimeoutPoints: 200,
  ownerSteamPoints: 10_000,
  prizeTimeoutMs: 24 * 60 * 60 * 1000,
  randomPrizeTimeoutMs: 60 * 1000,
  confirmationMs: 2 * 60 * 1000,
});

// Meal/Steam candidates need an independent 1-in-100-trillion success.
// Failed candidates become blanks; all other prize probabilities stay unchanged.
const DRAW_PRIZES = Object.freeze([
  { id: 'blank', name: '꽝', weight: 560_000, percent: '70.01012499999999989875%', multiplier: 0 },
  { id: 'loss10', name: '앵무새의 간식세', weight: 64_000, percent: '8%', multiplier: 0, lossPercent: 10 },
  { id: 'loss20', name: '앵무새의 통행세', weight: 48_000, percent: '6%', multiplier: 0, lossPercent: 20 },
  { id: 'loss50', name: '앵무새의 핑거스냅', weight: 24_000, percent: '3%', multiplier: 0, lossPercent: 50 },
  { id: 'loss100', name: '깜짝 폭탄', weight: 8_000, percent: '1%', multiplier: 0, lossPercent: 100 },
  { id: 'meal', name: '앵무새와 한끼 식사권', weight: 80, percent: '0.0000000000000001%', rare: true, multiplier: 0 },
  { id: 'steal', name: '포인트 뺏기', weight: 24_000, percent: '3%', multiplier: 0 },
  { id: 'robbed', name: '포인트 강탈', weight: 24_000, percent: '3%', multiplier: 0 },
  { id: 'random-timeout', name: '랜덤 1분 타임아웃', weight: 7_920, percent: '0.99%', multiplier: 0 },
  { id: 'timeout', name: '앵무새의 24시간 타임아웃', weight: 16_000, percent: '2%', multiplier: 0 },
  { id: 'small', name: '소소한 당첨', weight: 12_000, percent: '1.5%', multiplier: 2 },
  { id: 'big', name: '대박', weight: 8_000, percent: '1%', multiplier: 5 },
  { id: 'consolation', name: '앵무새의 위로금', weight: 3_200, percent: '0.4%', multiplier: 10 },
  { id: 'shield', name: '앵무새의 사면권', weight: 799, percent: '0.099875%', multiplier: 0 },
  { id: 'steam', name: '스팀 1만 원 게임권', weight: 1, percent: '0.00000000000000000125%', rare: true, multiplier: 0 },
].map(Object.freeze));

function ownerPrizePoints(prizeId) {
  if (prizeId === 'timeout') return RULES.ownerTimeoutPoints;
  if (prizeId === 'steam') return RULES.ownerSteamPoints;
  return 0;
}

function drawPrize(ticket = randomInt(RULES.drawRange), randomInteger = randomInt) {
  if (!Number.isInteger(ticket) || ticket < 0 || ticket >= RULES.drawRange) {
    throw new RangeError('Invalid draw ticket.');
  }
  let boundary = 0;
  for (const prize of DRAW_PRIZES) {
    boundary += prize.weight;
    if (ticket < boundary) {
      if (!prize.rare) return prize;
      const gate = randomInteger(RULES.rarePrizeGate);
      if (!Number.isSafeInteger(gate) || gate < 0 || gate >= RULES.rarePrizeGate) {
        throw new RangeError('Invalid rare prize random sample.');
      }
      return gate === 0 ? prize : DRAW_PRIZES[0];
    }
  }
  throw new Error('Draw weights do not cover the ticket range.');
}

function koreaDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// External Discord calls yield; serialize every balance-changing flow per guild/user.
const locks = new Map();
async function withMemberLock(guildId, userId, action) {
  const key = `${guildId}:${userId}`;
  const previous = locks.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  locks.set(key, current);
  await previous;
  try { return await action(); } finally {
    release();
    if (locks.get(key) === current) locks.delete(key);
  }
}

function withMemberLocks(guildId, userIds, action) {
  // A stable order prevents opposing transfers from waiting on each other forever.
  const sortedIds = [...new Set(userIds)].sort();
  const acquire = (index) => index === sortedIds.length ? action()
    : withMemberLock(guildId, sortedIds[index], () => acquire(index + 1));
  return acquire(0);
}

module.exports = { RULES, DRAW_PRIZES, drawPrize, ownerPrizePoints, koreaDay, withMemberLock, withMemberLocks };
