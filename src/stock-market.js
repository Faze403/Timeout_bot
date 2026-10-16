const { randomInt } = require('node:crypto');
const { COIN_SCALE, MAX_COIN_UNITS, positionUnits } = require('./coin-amounts');

const STOCK_RULES = Object.freeze({
  intervalMs: 5 * 60 * 1000,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
  minimumPrice: 10,
  maximumPrice: 1_000_000,
  maximumChangeBps: 3_000, // 0.00% through 30.00%, sampled in 0.01% steps.
});
const STOCKS = Object.freeze([
  { id: 'parrot', name: '앵무새 짹짹코인', basePrice: 100, color: '#87D6B0',
    description: '호재도 악재도 일단 따라 합니다. 짹짹, 가즈아!' },
  { id: 'hamster', name: '햄스터 볼따구코인', basePrice: 200, color: '#F0C77B',
    description: '볼주머니는 풀매수, 쳇바퀴는 풀가동. 익절은 언제?' },
  { id: 'mung', name: '뭉뭉코인', basePrice: 300, color: '#B6ABFF',
    description: '뭉탱이로 올랐다가 유링게슝. 차트도 어리둥절.' },
].map((stock) => Object.freeze({ ...stock, risk: `0~${STOCK_RULES.maximumChangeBps / 100}% 랜덤` })));
// Keep the original IDs and stock storage keys so existing balances, holdings and history carry over.
const PERIODS = Object.freeze({
  '1h': Object.freeze({ label: '최근 1시간', durationMs: 60 * 60 * 1000, sampleMs: STOCK_RULES.intervalMs }),
  '24h': Object.freeze({ label: '최근 24시간', durationMs: 24 * 60 * 60 * 1000, sampleMs: STOCK_RULES.intervalMs }),
  '7d': Object.freeze({ label: '최근 7일', durationMs: STOCK_RULES.retentionMs, sampleMs: 60 * 60 * 1000 }),
});
const maxHistory = STOCK_RULES.retentionMs / STOCK_RULES.intervalMs + 1;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const validPrice = (price) => Number.isInteger(price) && price >= STOCK_RULES.minimumPrice && price <= STOCK_RULES.maximumPrice;
const findStock = (id) => STOCKS.find((stock) => stock.id === id);

function validHoldings(holdings) {
  return holdings === undefined || (object(holdings) && Object.entries(holdings).every(([id, position]) =>
    findStock(id) && object(position) && natural(position.cost)
      && (position.units === undefined ? natural(position.quantity) && position.quantity > 0
        : position.quantity === undefined && typeof position.units === 'string' && /^[1-9]\d{0,17}$/.test(position.units))
      && positionUnits(position) <= MAX_COIN_UNITS
      && BigInt(position.cost) * COIN_SCALE >= positionUnits(position) * BigInt(STOCK_RULES.minimumPrice)));
}

function validMarket(market) {
  return object(market) && natural(market.updatedAt) && Array.isArray(market.history)
    && market.history.length > 0 && market.history.length <= maxHistory
    && market.history.every((entry, index, history) => object(entry) && natural(entry.at)
      && entry.at % STOCK_RULES.intervalMs === 0
      && entry.at >= market.updatedAt - STOCK_RULES.retentionMs
      && (index === 0 || entry.at > history[index - 1].at)
      && Array.isArray(entry.prices) && entry.prices.length === STOCKS.length && entry.prices.every(validPrice))
    && market.history.at(-1).at === market.updatedAt;
}

// Advance at most once, even after a long outage. Never invent missed price history.
function advanceMarket(data, now = new Date(), randomInteger = randomInt) {
  const time = now.getTime();
  if (!natural(time)) throw new RangeError('Invalid stock market time.');
  const at = Math.floor(time / STOCK_RULES.intervalMs) * STOCK_RULES.intervalMs;
  if (!data.stockMarket) {
    data.stockMarket = { updatedAt: at, history: [{ at, prices: STOCKS.map((stock) => stock.basePrice) }] };
    return true;
  }
  const market = data.stockMarket;
  if (at <= market.updatedAt) return false;
  const previous = market.history.at(-1).prices;
  const prices = STOCKS.map((stock, index) => {
    const magnitude = randomInteger(STOCK_RULES.maximumChangeBps + 1);
    const direction = randomInteger(2);
    if (!Number.isInteger(magnitude) || magnitude < 0 || magnitude > STOCK_RULES.maximumChangeBps
      || ![0, 1].includes(direction)) throw new RangeError('Invalid stock market random sample.');
    // Every coin independently draws its magnitude and a fair up/down direction.
    // The starting price is used only at initialization, with no pull toward it.
    const delta = (direction === 1 ? 1 : -1) * Math.round(previous[index] * magnitude / 10_000);
    return Math.max(STOCK_RULES.minimumPrice, Math.min(STOCK_RULES.maximumPrice, previous[index] + delta));
  });
  market.updatedAt = at;
  market.history = market.history.filter((entry) => entry.at >= at - STOCK_RULES.retentionMs);
  market.history.push({ at, prices });
  return true;
}

function marketQuote(market, stockId, period = '24h', now = new Date()) {
  const index = STOCKS.findIndex((stock) => stock.id === stockId);
  if (index < 0 || !Object.hasOwn(PERIODS, period)) throw new RangeError('Invalid stock or chart period.');
  const range = PERIODS[period];
  const history = market.history.filter((entry) => entry.at >= now.getTime() - range.durationMs);
  const points = [];
  // The 7-day chart takes the last recorded price per hour; always keep both endpoints.
  for (const [offset, entry] of history.entries()) {
    const point = { at: entry.at, price: entry.prices[index] };
    const last = points.at(-1);
    if (offset > 1 && last && Math.floor(last.at / range.sampleMs) === Math.floor(point.at / range.sampleMs)) {
      points[points.length - 1] = point;
    } else points.push(point);
  }
  const price = market.history.at(-1).prices[index];
  const startPrice = history[0]?.prices[index] ?? price;
  return { stock: STOCKS[index], period, label: range.label, price, startPrice,
    change: price - startPrice, changePercent: (price - startPrice) / startPrice * 100,
    low: history.length ? Math.min(...history.map((entry) => entry.prices[index])) : price,
    high: history.length ? Math.max(...history.map((entry) => entry.prices[index])) : price,
    updatedAt: market.updatedAt, nextUpdateAt: market.updatedAt + STOCK_RULES.intervalMs,
    startedAt: history[0]?.at ?? market.updatedAt, endAt: now.getTime(), points };
}

function startMarketTicker(store, { now = () => new Date(), logger = console,
  schedule = setTimeout, cancel = clearTimeout } = {}) {
  let timer;
  let stopped = false;
  function tick() {
    if (stopped) return;
    try { store.refreshStockMarket(now()); } catch (error) { logger.error('Failed to update stock market:', error); }
    if (!stopped) {
      timer = schedule(tick, STOCK_RULES.intervalMs - now().getTime() % STOCK_RULES.intervalMs);
      timer.unref?.();
    }
  }
  tick();
  return () => { stopped = true; cancel(timer); };
}

module.exports = { STOCK_RULES, STOCKS, PERIODS, findStock, validHoldings, validMarket, advanceMarket, marketQuote, startMarketTicker };
