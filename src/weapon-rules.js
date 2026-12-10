const MAX_WEAPON_LEVEL = 20;
const WEAPON_NAME = '앵무새의 검';
const WEAPON_CLOSED_NOTICE = '무기 강화 서비스가 종료되었습니다. /포인트에서 강화 환불 내역을 확인할 수 있습니다.';

// The target level determines both the odds and the price of one attempt.
const ENHANCEMENT_STEPS = Object.freeze(Array.from({ length: MAX_WEAPON_LEVEL }, (_, index) =>
  Object.freeze({ targetLevel: index + 1, successPercent: 100 - index * 5,
    pointCost: 100 * 2 ** index, timeoutCost: Math.max(0, index - 14) })));
const enhancementStep = (level) => ENHANCEMENT_STEPS[level] ?? null;
// 60% of the minimum points spent to reach this level; a free 0-level weapon cannot be sold.
const weaponSalePrice = (level) => {
  if (!Number.isInteger(level) || level < 0 || level > MAX_WEAPON_LEVEL) throw new RangeError('Invalid weapon level.');
  return 60 * (2 ** level - 1);
};
const emptyWeapon = () => ({ level: 0, attempts: 0, timeoutsSpent: 0, pointsSpent: 0, pointsSpentComplete: true });
const validWeapon = (weapon) => weapon === undefined || (weapon !== null && typeof weapon === 'object'
  && !Array.isArray(weapon) && Number.isInteger(weapon.level) && weapon.level >= 0 && weapon.level <= MAX_WEAPON_LEVEL
  && Number.isSafeInteger(weapon.attempts) && weapon.attempts >= weapon.level
  && Number.isSafeInteger(weapon.timeoutsSpent) && weapon.timeoutsSpent >= 0
  && ((weapon.pointsSpent === undefined && weapon.pointsSpentComplete === undefined)
    || (Number.isSafeInteger(weapon.pointsSpent) && weapon.pointsSpent >= 0 && typeof weapon.pointsSpentComplete === 'boolean'))
  && (weapon.lastRequestId === undefined || typeof weapon.lastRequestId === 'string'));

module.exports = { MAX_WEAPON_LEVEL, WEAPON_NAME, WEAPON_CLOSED_NOTICE, ENHANCEMENT_STEPS, enhancementStep, weaponSalePrice, emptyWeapon, validWeapon };
