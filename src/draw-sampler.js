const { randomInt } = require('node:crypto');
const { RULES, DRAW_PRIZES, drawPrize } = require('./economy-rules');

let binomial;

function sampleBinomial(count, probability) {
  // The library loops once per trial when n*p < 10. Skip geometric runs of
  // failures instead, so trillions of rare candidates do not block the bot.
  if (count * probability < 10) {
    if (probability === 0) return 0;
    const logFailure = Math.log1p(-probability);
    let remaining = count;
    let hits = 0;
    while (remaining > 0) {
      const uniform = (randomInt(2 ** 48 - 1) + 1) / 2 ** 48;
      const failures = Math.floor(Math.log(uniform) / logFailure);
      if (failures >= remaining) break;
      remaining -= failures + 1;
      hits += 1;
    }
    return hits;
  }
  binomial ??= require('@stdlib/random-base-binomial').factory({
    prng: () => randomInt(2 ** 48 - 1) / (2 ** 48 - 1),
  });
  return binomial(count, probability);
}

function drawPrizeCounts(count, randomInteger = randomInt, binomialSampler = sampleBinomial) {
  const counts = Object.fromEntries(DRAW_PRIZES.map((prize) => [prize.id, 0]));
  if (count <= 10_000) {
    for (let index = 0; index < count; index += 1) {
      counts[drawPrize(randomInteger(RULES.drawRange), randomInteger).id] += 1;
    }
    return counts;
  }
  // A multinomial draw has the same count distribution as independent tickets.
  // Sample conditional binomials so even an entire large wallet takes bounded
  // memory and does not require one loop or stored record per ticket.
  let remaining = count;
  let weight = RULES.drawRange;
  for (const prize of DRAW_PRIZES.slice(0, -1)) {
    counts[prize.id] = remaining === 0 ? 0 : binomialSampler(remaining, prize.weight / weight);
    remaining -= counts[prize.id];
    weight -= prize.weight;
  }
  counts[DRAW_PRIZES.at(-1).id] = remaining;
  // Thin rare candidate counts with independent binomials. Do not leave tiny
  // probabilities as a floating-point residual of the common prize weights.
  for (const prize of DRAW_PRIZES.filter((entry) => entry.rare)) {
    const candidates = counts[prize.id];
    const awarded = candidates === 0 ? 0 : binomialSampler(candidates, 1 / RULES.rarePrizeGate);
    counts[prize.id] = awarded;
    counts.blank += candidates - awarded;
  }
  return counts;
}

function distributeTargets(count, userIds, randomInteger = randomInt) {
  if (!count) return new Map();
  const counts = new Map(userIds.map((id) => [id, 0]));
  if (!userIds.length) return counts;
  if (count <= 10_000) {
    for (let index = 0; index < count; index += 1) {
      const id = userIds[randomInteger(userIds.length)];
      counts.set(id, counts.get(id) + 1);
    }
  } else {
    let remaining = count;
    for (let index = 0; index < userIds.length; index += 1) {
      const hits = remaining === 0 ? 0 : index === userIds.length - 1 ? remaining
        : sampleBinomial(remaining, 1 / (userIds.length - index));
      counts.set(userIds[index], hits);
      remaining -= hits;
    }
  }
  return counts;
}

module.exports = { drawPrizeCounts, distributeTargets };
