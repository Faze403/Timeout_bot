const COIN_SCALE = 100n;
const MAX_COIN_UNITS = BigInt(Number.MAX_SAFE_INTEGER) * COIN_SCALE;

// Parse text, never floating-point multiplication: "0.29" must be exactly 29 units.
function parseCoinQuantity(value) {
  if (typeof value !== 'string' && typeof value !== 'number') throw new RangeError('Invalid coin quantity.');
  const input = String(value);
  if (!/^\d{1,16}(?:\.\d{1,2})?$/.test(input)) throw new RangeError('Invalid coin quantity.');
  const [whole, fraction = ''] = input.split('.');
  const units = BigInt(whole) * COIN_SCALE + BigInt(fraction.padEnd(2, '0'));
  if (units < 1n || units > MAX_COIN_UNITS) throw new RangeError('Invalid coin quantity.');
  return units;
}

function positionUnits(position) {
  if (!position) return 0n;
  return position.units === undefined ? BigInt(position.quantity) * COIN_SCALE : BigInt(position.units);
}

function quantityValue(units) {
  const whole = units / COIN_SCALE;
  const fraction = units % COIN_SCALE;
  return fraction === 0n ? Number(whole) : `${whole}.${fraction.toString().padStart(2, '0').replace(/0$/, '')}`;
}

function makePosition(units, cost) {
  // Leave whole holdings in the legacy format. JSON stores fractional units as an exact integer string.
  return units % COIN_SCALE === 0n ? { quantity: Number(units / COIN_SCALE), cost } : { units: units.toString(), cost };
}

function formatHundredths(value) {
  const units = BigInt(value);
  const magnitude = units < 0n ? -units : units;
  const fraction = magnitude % COIN_SCALE;
  return `${units < 0n ? '-' : ''}${(magnitude / COIN_SCALE).toLocaleString('ko-KR')}`
    + (fraction ? `.${fraction.toString().padStart(2, '0').replace(/0$/, '')}` : '');
}

module.exports = { COIN_SCALE, MAX_COIN_UNITS, parseCoinQuantity, positionUnits, quantityValue, makePosition, formatHundredths };
