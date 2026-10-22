export const INTERVAL_MS = 300_000;
export const STALE_MS = 180_000;
export const COIN_IDS = ['parrot', 'hamster', 'mung', 'menhera', 'jackpotdukong'];
export const PERIODS = {
  '1h': { label: '최근 1시간', duration: 3_600_000, sample: INTERVAL_MS },
  '24h': { label: '최근 24시간', duration: 86_400_000, sample: INTERVAL_MS },
  '7d': { label: '최근 7일', duration: 604_800_000, sample: 3_600_000 },
};
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const keys = (v, allowed) => Object.keys(v).every((key) => allowed.includes(key));

export function validSnapshot(value) {
  return record(value) && keys(value, ['schemaVersion', 'intervalMs', 'updatedAt', 'coins', 'history'])
    && value.schemaVersion === 1 && value.intervalMs === INTERVAL_MS && integer(value.updatedAt)
    && Array.isArray(value.coins) && value.coins.length >= 3 && value.coins.length <= COIN_IDS.length
    && value.coins.every((coin, i) => record(coin) && keys(coin, ['id', 'name', 'color', 'description'])
      && coin.id === COIN_IDS[i] && typeof coin.name === 'string' && coin.name.length > 0 && coin.name.length <= 40
      && /^#[0-9a-f]{6}$/i.test(coin.color) && typeof coin.description === 'string' && coin.description.length <= 200)
    && Array.isArray(value.history) && value.history.length > 0 && value.history.length <= 2017
    && value.history.every((entry, i, entries) => record(entry) && keys(entry, ['at', 'prices'])
      && integer(entry.at) && entry.at % INTERVAL_MS === 0 && entry.at >= value.updatedAt - 604_800_000
      && (i === 0 || entry.at > entries[i - 1].at)
      && Array.isArray(entry.prices) && entry.prices.length >= 3 && entry.prices.length <= value.coins.length
      && (i === 0 || entry.prices.length >= entries[i - 1].prices.length)
      && entry.prices.every((price, index) => Number.isInteger(price) && ((price === 0 && index > 0) || (price >= 10 && price <= 1_000_000))))
    && value.history.at(-1).at === value.updatedAt
    && value.history.at(-1).prices.length === value.coins.length;
}

export function marketStatus(data, now = Date.now()) {
  if (!data?.snapshot) return 'waiting';
  return data.status === 'open' && now >= data.lastSeenAt - 30_000
    && now - data.lastSeenAt < STALE_MS ? 'open' : 'closed';
}

export function quote(snapshot, id, period = '24h') {
  const index = snapshot.coins.findIndex((coin) => coin.id === id);
  if (index < 0 || !Object.hasOwn(PERIODS, period)) throw new Error('Invalid coin or period.');
  const range = PERIODS[period];
  // Anchor to the last market price, not wall time: a long closure keeps its chart.
  const history = snapshot.history.filter((entry) => entry.at >= snapshot.updatedAt - range.duration && index < entry.prices.length);
  const price = history.at(-1).prices[index];
  const start = history[0].prices[index];
  const startedAt = history[0].at;
  const points = [];
  for (const [offset, entry] of history.entries()) {
    const point = { at: entry.at, price: entry.prices[index] };
    const last = points.at(-1);
    if (offset > 1 && last && Math.floor(last.at / range.sample) === Math.floor(point.at / range.sample)) points[points.length - 1] = point;
    else points.push(point);
  }
  const segments = [];
  for (const point of points) {
    const segment = segments.at(-1);
    if (!segment || point.at - segment.at(-1).at > range.sample * 1.5) segments.push([point]);
    else segment.push(point);
  }
  const prices = history.map((entry) => entry.prices[index]);
  return { coin: snapshot.coins[index], price, startPrice: start, startedAt, delisted: price === 0,
    partialRange: startedAt > snapshot.updatedAt - range.duration,
    change: price - start, percent: start === 0 ? (price === 0 ? 0 : null) : (price - start) / start * 100,
    low: Math.min(...prices), high: Math.max(...prices), points, segments, range };
}
