const fs = require('node:fs');
const path = require('node:path');
const { randomInt, randomUUID } = require('node:crypto');
const { RULES, DRAW_PRIZES, drawPrize, ownerPrizePoints, koreaDay } = require('./economy-rules');
const { drawPrizeCounts, distributeTargets } = require('./draw-sampler');
const { applyPointEvents } = require('./draw-events');
// Read-only compatibility for season 1 saves; no coin trading or price updates.
const { validHoldings, validMarket } = require('./legacy-market-data');
const { emptyWeapon, validWeapon, enhancementStep, weaponSalePrice, WEAPON_CLOSED_NOTICE } = require('./weapon-rules');

class EconomyError extends Error {}
const emptyWallet = () => ({
  balance: 0, attendanceDay: null, attendanceCount: 0,
  timeoutDay: null, timeoutRewards: 0, shields: 0, receipts: [],
});
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const isDay = (value) => value === null || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));

function weaponSpending(wallet) {
  const weapon = wallet.weapon;
  if (weapon.level === 0) return { pointsSpent: 0, pointsSpentComplete: true };
  if (weapon.pointsSpent !== undefined) {
    return { pointsSpent: weapon.pointsSpent, pointsSpentComplete: weapon.pointsSpentComplete };
  }
  // Recover legacy spending only as far as the retained receipts prove this run.
  let level = weapon.level;
  let pointsSpent = 0;
  for (let index = wallet.receipts.length - 1; index >= 0; index--) {
    const receipt = wallet.receipts[index];
    if (receipt.type === 'weapon-sell') break;
    if (receipt.type !== 'weapon-enhance') continue;
    if (receipt.level !== level || !Number.isInteger(receipt.previousLevel)
      || receipt.previousLevel < 0 || receipt.previousLevel > level || !natural(-receipt.delta) || receipt.delta === 0) break;
    if (!natural(pointsSpent - receipt.delta)) throw new EconomyError('강화 기록이 저장 가능한 범위를 벗어납니다.');
    pointsSpent -= receipt.delta;
    level = receipt.previousLevel;
    if (level === 0) return { pointsSpent, pointsSpentComplete: true };
  }
  return { pointsSpent, pointsSpentComplete: false };
}

function validData(data) {
  return isObject(data) && data.version === 1 && isObject(data.guilds)
    && (data.weaponServiceClosedAt === undefined || (typeof data.weaponServiceClosedAt === 'string'
      && Number.isFinite(Date.parse(data.weaponServiceClosedAt))))
    && (data.stockMarket === undefined || validMarket(data.stockMarket))
    && Object.values(data.guilds).every((guild) => isObject(guild) && isObject(guild.users)
      && isObject(guild.prizes)
      && Object.values(guild.users).every((wallet) => isObject(wallet)
        && validWeapon(wallet.weapon)
        && (wallet.weaponRefundPending === undefined || natural(wallet.weaponRefundPending))
        && validHoldings(wallet.stocks)
        && ['balance', 'attendanceCount', 'timeoutRewards', 'shields'].every((key) => natural(wallet[key]))
        && wallet.timeoutRewards <= RULES.timeoutRewardsPerDay
        && isDay(wallet.attendanceDay) && isDay(wallet.timeoutDay)
        && Array.isArray(wallet.receipts) && wallet.receipts.length <= 100
        && wallet.receipts.every((receipt) => isObject(receipt) && typeof receipt.id === 'string'
          && typeof receipt.type === 'string' && Number.isSafeInteger(receipt.delta)
          && natural(receipt.balance) && typeof receipt.at === 'string'))
      && Object.entries(guild.prizes).every(([id, prize]) => isObject(prize) && prize.id === id
        && typeof prize.userId === 'string' && ['steam', 'meal', 'timeout', 'random-timeout'].includes(prize.type)
        && ['pending', 'fulfilled', 'refunded', 'expired'].includes(prize.status)
        && typeof prize.createdAt === 'string' && Number.isFinite(Date.parse(prize.createdAt))
        && natural(prize.quantity ?? 1) && (prize.quantity ?? 1) > 0
        && (prize.type !== 'random-timeout' || (typeof prize.targetId === 'string' && prize.targetId !== prize.userId))
        && (!['timeout', 'random-timeout'].includes(prize.type) || (natural(prize.endsAt) && natural(prize.cost)
          && prize.cost === RULES.drawCost * (prize.quantity ?? 1)))));
}

class EconomyStore {
  constructor(filePath, { onUpdate = () => {}, logger = console } = {}) {
    this.filePath = filePath;
    this.onUpdate = onUpdate;
    this.logger = logger;
    this.data = { version: 1, guilds: {} };
    try { this.data = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw new Error(`Failed to load economy from ${filePath}; the file has not been overwritten.`, { cause: error });
    }
    if (!validData(this.data)) throw new Error(`Invalid economy in ${filePath}; the file has not been overwritten.`);
    for (const guild of Object.values(this.data.guilds)) {
      for (const wallet of Object.values(guild.users)) {
        if (wallet.weapon && wallet.weapon.pointsSpent === undefined) Object.assign(wallet.weapon, weaponSpending(wallet));
      }
    }
  }

  save(next) {
    if (!validData(next)) throw new Error('Invalid economy transaction.');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      fs.renameSync(temporaryPath, this.filePath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch { /* Preserve the original error. */ }
      throw error;
    }
    this.data = next;
    try { this.onUpdate(); } catch (error) { this.logger.error('Failed to notify saved update:', error); }
  }

  getWallet(guildId, userId) {
    return structuredClone(this.data.guilds[guildId]?.users[userId] ?? emptyWallet());
  }

  getWeapon(guildId, userId, timeoutTotal = 0) {
    const weapon = structuredClone(this.data.guilds[guildId]?.users[userId]?.weapon ?? emptyWeapon());
    return { ...weapon, timeoutsAvailable: Math.max(0, timeoutTotal - weapon.timeoutsSpent) };
  }

  get weaponServiceClosed() { return this.data.weaponServiceClosedAt !== undefined; }

  closeWeaponService(settlements, now = new Date()) {
    if (this.weaponServiceClosed) return [];
    const next = structuredClone(this.data);
    const at = now.toISOString();
    const refunds = [];
    for (const { guildId, userId, attempts, lastRequestId, pointsSpent, saleProceeds } of settlements) {
      const wallet = next.guilds[guildId]?.users[userId];
      if (!wallet?.weapon?.attempts || wallet.weapon.attempts !== attempts || wallet.weapon.lastRequestId !== lastRequestId
        || !natural(pointsSpent) || !natural(saleProceeds) || wallet.weaponRefundPending !== undefined
        || pointsSpent < (wallet.weapon.pointsSpent ?? 0) || saleProceeds > pointsSpent) {
        throw new EconomyError('강화 환불 내역이 현재 저장 기록과 일치하지 않습니다.');
      }
      const amount = pointsSpent - saleProceeds;
      const credited = Math.min(amount, Number.MAX_SAFE_INTEGER - wallet.balance);
      wallet.balance += credited;
      wallet.weaponRefundPending = amount - credited;
      wallet.receipts.push({ id: randomUUID(), type: 'weapon-refund', delta: credited, balance: wallet.balance,
        at, pointsSpent, saleProceeds, amount, pending: wallet.weaponRefundPending });
      wallet.receipts = wallet.receipts.slice(-100);
      refunds.push({ guildId, userId, amount, credited, pending: wallet.weaponRefundPending });
    }
    if (Object.values(next.guilds).some((guild) => Object.values(guild.users)
      .some((wallet) => wallet.weapon?.attempts && wallet.weaponRefundPending === undefined))) {
      throw new EconomyError('정산되지 않은 강화 기록이 있습니다.');
    }
    next.weaponServiceClosedAt = at;
    this.save(next);
    return refunds;
  }

  enhanceWeapon(guildId, userId, timeoutTotal, id, now = new Date(), randomInteger = randomInt) {
    if (this.weaponServiceClosed) throw new EconomyError(WEAPON_CLOSED_NOTICE);
    if (!natural(timeoutTotal)) throw new EconomyError('타임아웃 기록을 확인할 수 없습니다.');
    return this.transact(guildId, userId, 'weapon-enhance', id, now, (wallet, guild) => {
      this.assertNoPendingTimeout(guild, userId);
      const weapon = wallet.weapon ??= emptyWeapon();
      if (id && weapon.lastRequestId === id) throw new EconomyError('이미 처리한 강화 요청입니다. /내프로필을 확인해 주세요.');
      const step = enhancementStep(weapon.level);
      if (!step) throw new EconomyError('이미 최대 20강입니다. 더 이상 강화할 수 없습니다.');
      if (wallet.balance < step.pointCost) throw new EconomyError(`강화에는 ${step.pointCost.toLocaleString('ko-KR')}P가 필요합니다. /출석으로 포인트를 받아 주세요.`);
      const available = Math.max(0, timeoutTotal - weapon.timeoutsSpent);
      if (available < step.timeoutCost) throw new EconomyError(`${step.targetLevel}강 도전에는 타임아웃 ${step.timeoutCost}회가 필요합니다. 현재 ${available}회 사용 가능합니다.`);
      const spending = weaponSpending(wallet);
      const pointsSpent = spending.pointsSpent + step.pointCost;
      if (!natural(weapon.attempts + 1) || !natural(weapon.timeoutsSpent + step.timeoutCost)
        || !natural(pointsSpent)) throw new EconomyError('강화 기록이 저장 가능한 범위를 벗어납니다.');
      const roll = randomInteger(100);
      if (!Number.isInteger(roll) || roll < 0 || roll >= 100) throw new Error('Invalid enhancement random sample.');
      const previousLevel = weapon.level;
      const succeeded = roll < step.successPercent;
      wallet.balance -= step.pointCost;
      weapon.level = succeeded ? previousLevel + 1 : previousLevel;
      weapon.attempts += 1;
      weapon.timeoutsSpent += step.timeoutCost;
      weapon.pointsSpent = pointsSpent;
      weapon.pointsSpentComplete = spending.pointsSpentComplete;
      if (id) weapon.lastRequestId = id;
      return { ...step, previousLevel, level: weapon.level, succeeded, timeoutsSpent: weapon.timeoutsSpent,
        timeoutsAvailable: available - step.timeoutCost, pointsSpent, pointsSpentComplete: spending.pointsSpentComplete };
    });
  }

  sellWeapon(guildId, userId, id, expectedWeapon, now = new Date()) {
    if (this.weaponServiceClosed) throw new EconomyError(WEAPON_CLOSED_NOTICE);
    return this.transact(guildId, userId, 'weapon-sell', id, now, (wallet, guild) => {
      this.assertNoPendingTimeout(guild, userId);
      const weapon = wallet.weapon ??= emptyWeapon();
      if (weapon.level === 0) throw new EconomyError('0강 무기는 판매할 수 없습니다. /강화로 먼저 강화해 주세요.');
      if (expectedWeapon && (weapon.level !== expectedWeapon.level || weapon.attempts !== expectedWeapon.attempts)) {
        throw new EconomyError('판매 확인 후 무기 상태가 바뀌었습니다. /무기판매로 새 가격을 확인해 주세요.');
      }
      const soldLevel = weapon.level;
      const payout = weaponSalePrice(soldLevel);
      if (!natural(wallet.balance + payout)) throw new EconomyError('판매 후 포인트가 저장 한도를 넘습니다. 포인트를 사용한 뒤 다시 판매해 주세요.');
      wallet.balance += payout;
      weapon.level = 0;
      weapon.pointsSpent = 0;
      weapon.pointsSpentComplete = true;
      // Earned timeout totals and already-spent counts never get refunded by a sale.
      return { soldLevel, payout, level: 0 };
    });
  }

  getGuildRanking(guildId) {
    const entries = Object.entries(this.data.guilds[guildId]?.users ?? {})
      .map(([userId, wallet]) => ({ userId, balance: wallet.balance }))
      .sort((a, b) => b.balance - a.balance || a.userId.localeCompare(b.userId));
    let rank = 0;
    let previousBalance;
    let total = 0n;
    for (const entry of entries) {
      if (entry.balance !== previousBalance) rank += 1;
      entry.rank = rank;
      previousBalance = entry.balance;
      // Individual balances are safe integers; the server total can exceed that limit.
      total += BigInt(entry.balance);
    }
    return { total, entries };
  }

  transact(guildId, userId, type, id, now, action) {
    const next = structuredClone(this.data);
    const guild = next.guilds[guildId] ??= { users: {}, prizes: {} };
    const wallet = guild.users[userId] ??= emptyWallet();
    if (id && wallet.receipts.some((receipt) => receipt.id === id)) {
      throw new EconomyError('이미 처리한 요청입니다. /포인트로 현재 잔액을 확인해 주세요.');
    }
    const before = wallet.balance;
    const result = action(wallet, guild, next);
    if (!natural(wallet.balance)) throw new EconomyError('포인트가 저장 가능한 범위를 벗어납니다.');
    wallet.receipts.push({ id: id ?? randomUUID(), type, delta: wallet.balance - before,
      balance: wallet.balance, at: now.toISOString(), ...result });
    wallet.receipts = wallet.receipts.slice(-100);
    if (this.weaponServiceClosed && ['draw', 'transfer-out'].includes(type)) {
      for (const [accountId, account] of Object.entries(guild.users)) {
        const previousBalance = this.data.guilds[guildId]?.users[accountId]?.balance ?? 0;
        if (!account.weaponRefundPending || account.balance >= previousBalance) continue;
        const delta = Math.min(account.weaponRefundPending, Number.MAX_SAFE_INTEGER - account.balance);
        account.balance += delta;
        account.weaponRefundPending -= delta;
        account.receipts.push({ id: randomUUID(), type: 'weapon-refund', delta, balance: account.balance,
          at: now.toISOString(), pending: account.weaponRefundPending });
        account.receipts = account.receipts.slice(-100);
      }
    }
    this.save(next);
    return { ...result, balance: wallet.balance };
  }

  attend(guildId, userId, id, now = new Date()) {
    return this.transact(guildId, userId, 'attendance', id, now, (wallet) => {
      const day = koreaDay(now);
      if (wallet.attendanceDay === day) throw new EconomyError('오늘은 이미 출석하셨습니다. 한국 시간 자정 이후 다시 출석해 주세요.');
      wallet.attendanceDay = day;
      wallet.attendanceCount += 1;
      const points = Math.min(RULES.attendancePoints, Number.MAX_SAFE_INTEGER - wallet.balance);
      wallet.balance += points;
      return { points, attendanceCount: wallet.attendanceCount };
    });
  }

  rewardTimeout(guildId, userId, id, now = new Date()) {
    const wallet = this.getWallet(guildId, userId);
    const day = koreaDay(now);
    if (id && wallet.receipts.some((receipt) => receipt.id === id)) return { points: 0, balance: wallet.balance };
    if (wallet.timeoutDay === day && wallet.timeoutRewards >= RULES.timeoutRewardsPerDay) {
      return { points: 0, balance: wallet.balance };
    }
    return this.transact(guildId, userId, 'timeout-reward', id, now, (account) => {
      if (account.timeoutDay !== day) { account.timeoutDay = day; account.timeoutRewards = 0; }
      account.timeoutRewards += 1;
      account.balance += RULES.timeoutPoints;
      return { points: RULES.timeoutPoints };
    });
  }

  adjustPoints(guildId, userId, action, amount, actorId, id, now = new Date(), reason = '') {
    if (!['add', 'remove', 'set'].includes(action)) throw new EconomyError('지원하지 않는 포인트 변경입니다.');
    if (!natural(amount) || (action !== 'set' && amount === 0)) {
      throw new EconomyError(action === 'set' ? '설정할 포인트는 0 이상의 정수로 입력해 주세요.'
        : '추가·차감할 포인트는 1 이상의 정수로 입력해 주세요.');
    }
    if (typeof actorId !== 'string' || !actorId) throw new EconomyError('포인트 변경 실행자를 확인할 수 없습니다.');
    if (typeof reason !== 'string' || reason.length > 200) throw new EconomyError('사유는 200자 이내로 입력해 주세요.');
    return this.transact(guildId, userId, `admin-${action}`, id, now, (wallet) => {
      const previousBalance = wallet.balance;
      if (action === 'remove' && previousBalance < amount) throw new EconomyError('대상 유저의 잔액보다 많이 차감할 수 없습니다.');
      wallet.balance = action === 'set' ? amount : previousBalance + (action === 'add' ? amount : -amount);
      return { amount, previousBalance, actorId, reason };
    });
  }

  transferPoints(guildId, senderId, recipientId, amount, id, now = new Date()) {
    if (senderId === recipientId) throw new EconomyError('자기 자신에게는 포인트를 전달할 수 없습니다.');
    if (!natural(amount) || amount === 0) throw new EconomyError('전달할 포인트는 1 이상의 정수로 입력해 주세요.');
    const transactionId = id ?? randomUUID();
    return this.transact(guildId, senderId, 'transfer-out', transactionId, now, (sender, guild) => {
      if (sender.balance < amount) throw new EconomyError('전달할 포인트가 부족합니다.');
      const recipient = guild.users[recipientId] ??= emptyWallet();
      if (recipient.receipts.some((receipt) => receipt.id === transactionId)) {
        throw new EconomyError('이미 처리한 요청입니다. /포인트로 현재 잔액을 확인해 주세요.');
      }
      if (!natural(recipient.balance + amount)) throw new EconomyError('받는 유저의 포인트가 저장 가능한 범위를 벗어납니다.');
      sender.balance -= amount;
      recipient.balance += amount;
      recipient.receipts.push({ id: transactionId, type: 'transfer-in', delta: amount,
        balance: recipient.balance, at: now.toISOString(), amount, counterpartyId: senderId });
      recipient.receipts = recipient.receipts.slice(-100);
      // Both wallets and their receipts are committed by the same save in transact.
      return { amount, counterpartyId: recipientId };
    });
  }

  assertNoPendingTimeout(guild, userId) {
    if (Object.values(guild.prizes).some((prize) => prize.userId === userId && prize.type === 'timeout' && prize.status === 'pending')) {
      throw new EconomyError('이전 뽑기의 타임아웃을 처리 중입니다. 서버장에게 /경품 목록 확인을 요청해 주세요.');
    }
  }

  draw(guildId, userId, ticket, id, now = new Date(), options = {}) {
    const prize = drawPrize(ticket, options.randomInteger);
    const counts = Object.fromEntries(DRAW_PRIZES.map((entry) => [entry.id, entry.id === prize.id ? 1 : 0]));
    return this.drawMany(guildId, userId, 1, id, now, { ...options, drawnCounts: counts });
  }

  drawMany(guildId, userId, count, id, now = new Date(), {
    ownerId, randomInteger = randomInt, drawnCounts, memberIds = [], timeoutMemberIds = [],
  } = {}) {
    if (!Number.isSafeInteger(count) || count < 1 || count > Math.floor(Number.MAX_SAFE_INTEGER / RULES.drawCost)) {
      throw new EconomyError('연차는 보유 포인트로 가능한 횟수 안에서 1 이상의 정수로 입력해 주세요.');
    }
    const cost = count * RULES.drawCost;
    return this.transact(guildId, userId, 'draw', id, now, (wallet, guild) => {
      this.assertNoPendingTimeout(guild, userId);
      if (wallet.balance < cost) {
        throw new EconomyError(`뽑기 포인트가 부족합니다. ${count.toLocaleString('ko-KR')}연차에는 ${cost.toLocaleString('ko-KR')}P가 필요하며, 현재 최대 ${Math.floor(wallet.balance / RULES.drawCost).toLocaleString('ko-KR')}연차까지 가능합니다.`);
      }
      const previousBalance = wallet.balance;
      const counts = drawnCounts ? { ...drawnCounts } : drawPrizeCounts(count, randomInteger);
      if (Object.keys(counts).length !== DRAW_PRIZES.length
        || DRAW_PRIZES.some((prize) => !natural(counts[prize.id]))
        || Object.values(counts).reduce((sum, value) => sum + BigInt(value), 0n) !== BigInt(count)) {
        throw new EconomyError('뽑기 결과 수량이 올바르지 않습니다.');
      }
      let payout = 0n;
      const isOwner = userId === ownerId;
      for (const prize of DRAW_PRIZES) {
        const points = isOwner && ownerPrizePoints(prize.id)
          ? ownerPrizePoints(prize.id) : RULES.drawCost * prize.multiplier;
        payout += BigInt(counts[prize.id]) * BigInt(points);
      }
      const balance = BigInt(wallet.balance) - BigInt(cost) + payout;
      if (balance > BigInt(Number.MAX_SAFE_INTEGER) || !natural(wallet.shields + counts.shield)) {
        throw new EconomyError('당첨 보상이 저장 가능한 범위를 벗어납니다. 포인트를 전달하거나 연차를 줄여 다시 진행해 주세요.');
      }
      wallet.balance = Number(balance);
      wallet.shields += counts.shield;
      let events;
      try { events = applyPointEvents(guild, userId, counts, memberIds, randomInteger); } catch (error) {
        if (error instanceof RangeError) throw new EconomyError('포인트 이동 후 잔액이 저장 가능한 범위를 벗어납니다.');
        throw error;
      }
      for (const event of events.filter((entry) => entry.targets)) {
        for (const target of event.targets) {
          const account = guild.users[target.userId];
          account.receipts.push({ id: `${id ?? randomUUID()}:${event.id}`, type: `draw-${event.id}`,
            delta: event.id === 'steal' ? -target.amount : target.amount, balance: target.balance,
            at: now.toISOString(), amount: target.amount, count: target.hits, counterpartyId: userId });
          account.receipts = account.receipts.slice(-100);
        }
      }
      const prizeIds = {};
      for (const type of ['timeout', 'steam', 'meal']) {
        if ((isOwner && type !== 'meal') || counts[type] === 0) continue;
        const prizeId = randomUUID();
        prizeIds[type] = prizeId;
        guild.prizes[prizeId] = { id: prizeId, type, userId, quantity: counts[type], status: 'pending',
          createdAt: now.toISOString(), ...(type === 'timeout'
            ? { endsAt: now.getTime() + RULES.prizeTimeoutMs, cost: counts[type] * RULES.drawCost } : {}) };
      }
      const randomTimeouts = [];
      const eligibleTimeoutIds = [...new Set(timeoutMemberIds)].filter((targetId) => targetId !== userId);
      for (const [targetId, quantity] of distributeTargets(counts['random-timeout'], eligibleTimeoutIds, randomInteger)) {
        if (!quantity) continue;
        const prizeId = randomUUID();
        guild.prizes[prizeId] = { id: prizeId, type: 'random-timeout', userId, targetId, quantity, status: 'pending',
          createdAt: now.toISOString(), endsAt: now.getTime() + RULES.randomPrizeTimeoutMs, cost: quantity * RULES.drawCost };
        randomTimeouts.push({ targetId, quantity, prizeId });
      }
      const singlePrize = count === 1 ? DRAW_PRIZES.find((prize) => counts[prize.id]).id : undefined;
      const ownerReplacement = isOwner && (count > 1 || Boolean(ownerPrizePoints(singlePrize)));
      return { count, cost, counts, payout: Number(payout), prizeIds, ownerReplacement, previousBalance,
        net: wallet.balance - previousBalance, events, randomTimeouts,
        randomTimeoutNoTarget: eligibleTimeoutIds.length ? 0 : counts['random-timeout'],
        ...(singlePrize ? { prize: singlePrize, prizeId: prizeIds[singlePrize] ?? randomTimeouts[0]?.prizeId ?? null } : {}) };
    });
  }

  useShield(guildId, userId, id, now = new Date()) {
    if (this.getWallet(guildId, userId).shields === 0) return false;
    this.transact(guildId, userId, 'shield-use', id, now, (wallet) => {
      wallet.shields -= 1;
      return {};
    });
    return true;
  }

  getPrizes(guildId, { userId, pendingOnly = false } = {}) {
    return structuredClone(Object.values(this.data.guilds[guildId]?.prizes ?? {})
      .filter((prize) => (!userId || prize.userId === userId) && (!pendingOnly || prize.status === 'pending')));
  }

  settlePrize(guildId, prizeId, status, actorId, now = new Date()) {
    const prize = this.data.guilds[guildId]?.prizes[prizeId];
    if (!prize) throw new EconomyError('이 서버에서 해당 경품 기록을 찾을 수 없습니다.');
    if (prize.status !== 'pending') throw new EconomyError('이미 처리된 경품입니다.');
    if (!['fulfilled', 'refunded', 'expired'].includes(status)
      || (['steam', 'meal'].includes(prize.type) && status !== 'fulfilled')) throw new EconomyError('지원하지 않는 경품 처리입니다.');
    return this.transact(guildId, prize.userId, 'prize-settle', `settle:${prizeId}`, now, (wallet, guild) => {
      if (status === 'refunded') wallet.balance += prize.cost;
      Object.assign(guild.prizes[prizeId], { status, actorId, settledAt: now.toISOString() });
      return { prizeId, status };
    });
  }
}

module.exports = { EconomyStore, EconomyError };
