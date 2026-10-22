const { randomInt } = require('node:crypto');
const { COIN_SCALE, MAX_COIN_UNITS, positionUnits, makePosition } = require('./coin-amounts');

const STOCK_RULES = Object.freeze({
  intervalMs: 5 * 60 * 1000,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
  minimumPrice: 10,
  maximumPrice: 1_000_000,
  minimumChangeBps: 1_000,
  maximumChangeBps: 3_000, // 10.00% through 30.00%, sampled in 0.01% steps.
  directionSampleCount: 10_000,
  recoveryChanceBps: 1_000,
  recoveryPrice: 100,
  burnPercent: 10,
});
const STOCKS = Object.freeze([
  { id: 'parrot', name: '앵무새의 비상', basePrice: 300, color: '#87D6B0',
    stabilized: true,
    description: '하늘을 난다는 뜻.' },
  { id: 'hamster', name: '햄스터의 챗바퀴', basePrice: 300, color: '#F0C77B',
    description: '자금을 끊임없이 굴린다는 뜻.' },
  { id: 'mung', name: '뭉뭉코인', basePrice: 300, color: '#B6ABFF',
    description: '뭉탱이로 올랐다가 유링게슝. 차트도 어리둥절.' },
  { id: 'menhera', name: '멘헤라코인', basePrice: 300, color: '#FF72B6',
    minimumChangeBps: 2_000, maximumChangeBps: 9_000,
    description: '급등도 폭락도 개지랄. 방금 가즈아였는데 다음 순간 나락.' },
  { id: 'jackpotdukong', name: '잭팟두콩', basePrice: 300, color: '#FF9B54',
    minimumChangeBps: 1_000, maximumChangeBps: 6_000,
    description: '두근두근 잭팟 한 방! 크게 오르고, 크게 흔들립니다.' },
].map((stock) => {
  const minimumChangeBps = stock.minimumChangeBps ?? STOCK_RULES.minimumChangeBps;
  const maximumChangeBps = stock.maximumChangeBps ?? STOCK_RULES.maximumChangeBps;
  return Object.freeze({ ...stock, minimumChangeBps, maximumChangeBps,
    risk: `${minimumChangeBps / 100}~${maximumChangeBps / 100}% 랜덤` });
}));
// Keep the original IDs and stock storage keys so existing balances, holdings and history carry over.
const PERIODS = Object.freeze({
  '1h': Object.freeze({ label: '최근 1시간', durationMs: 60 * 60 * 1000, sampleMs: STOCK_RULES.intervalMs }),
  '24h': Object.freeze({ label: '최근 24시간', durationMs: 24 * 60 * 60 * 1000, sampleMs: STOCK_RULES.intervalMs }),
  '7d': Object.freeze({ label: '최근 7일', durationMs: STOCK_RULES.retentionMs, sampleMs: 60 * 60 * 1000 }),
});
const maxHistory = STOCK_RULES.retentionMs / STOCK_RULES.intervalMs + 1;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const validPrice = (price, index) => Number.isInteger(price) && ((price === 0 && !STOCKS[index].stabilized)
  || (price >= STOCK_RULES.minimumPrice && price <= STOCK_RULES.maximumPrice));
const findStock = (id) => STOCKS.find((stock) => stock.id === id);

// A zero baseline has no finite percentage return after relisting.
const priceChangePercent = (price, start) => start === 0 ? (price === 0 ? 0 : null) : (price - start) / start * 100;

function burnHoldings(data, stockId, at) {
  for (const guild of Object.values(data.guilds ?? {})) for (const wallet of Object.values(guild.users)) {
    const position = wallet.stocks?.[stockId];
    if (!position) continue;
    const before = positionUnits(position);
    // Floor the remainder to 0.01 coins so even the last unit eventually burns.
    const remaining = before * BigInt(100 - STOCK_RULES.burnPercent) / 100n;
    if (remaining) wallet.stocks[stockId] = makePosition(remaining, position.cost);
    else delete wallet.stocks[stockId];
    // Retain the entire cost on surviving units; record the final loss if none survive.
    wallet.receipts.push({ id: `stock-burn:${stockId}:${at}`, type: 'stock-burn', stockId,
      delta: 0, balance: wallet.balance, at: new Date(at).toISOString(),
      quantityUnits: (before - remaining).toString(), holdingUnits: remaining.toString(),
      costBasis: remaining ? 0 : position.cost, profit: remaining ? 0 : -position.cost });
    wallet.receipts = wallet.receipts.slice(-100);
  }
}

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
      // Later listings append to the original three coins; historical rows stay untouched.
      && Array.isArray(entry.prices) && entry.prices.length >= 3 && entry.prices.length <= STOCKS.length
      && (index === 0 || entry.prices.length >= history[index - 1].prices.length)
      && entry.prices.every(validPrice))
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
  const previous = market.history.at(-1).prices;
  if (at <= market.updatedAt) {
    if (at < market.updatedAt || previous.length === STOCKS.length) return false;
    // List at the current price boundary, without backfilling older history.
    market.history.at(-1).prices = [...previous, ...STOCKS.slice(previous.length).map((stock) => stock.basePrice)];
    return true;
  }
  const failedRecoveries = [];
  const prices = STOCKS.map((stock, index) => {
    if (index >= previous.length) return stock.basePrice;
    if (previous[index] === 0) {
      const recovery = randomInteger(STOCK_RULES.directionSampleCount);
      if (!Number.isInteger(recovery) || recovery < 0 || recovery >= STOCK_RULES.directionSampleCount) {
        throw new RangeError('Invalid stock market random sample.');
      }
      if (recovery < STOCK_RULES.recoveryChanceBps) return STOCK_RULES.recoveryPrice;
      failedRecoveries.push(stock.id);
      return 0;
    }
    const sampleRange = stock.maximumChangeBps - stock.minimumChangeBps + 1;
    const sample = randomInteger(sampleRange);
    const magnitude = stock.minimumChangeBps + sample;
    const direction = randomInteger(STOCK_RULES.directionSampleCount);
    if (!Number.isInteger(sample) || sample < 0 || sample >= sampleRange
      || !Number.isInteger(direction) || direction < 0 || direction >= STOCK_RULES.directionSampleCount) {
      throw new RangeError('Invalid stock market random sample.');
    }
    const delta = Math.round(previous[index] * magnitude / 10_000);
    const rate = delta / previous[index];
    // Only parrot balances compounded returns: p * log(1+r) + (1-p) * log(1-r) = 0.
    // Use the rounded move so small integer prices receive the same correction.
    // Magnitude and direction samples remain independent for every coin.
    const upChance = !stock.stabilized || delta === 0 ? 0.5
      : -Math.log1p(-rate) / (Math.log1p(rate) - Math.log1p(-rate));
    const downSamples = Math.round((1 - upChance) * STOCK_RULES.directionSampleCount);
    // The starting price is used only at initialization, with no pull toward it.
    const up = direction >= downSamples;
    const change = up ? delta : -delta;
    // Check the unrounded price: 12P - 20% = 9.6P is already delisted.
    if (!stock.stabilized && previous[index] * (10_000 + (up ? magnitude : -magnitude)) < STOCK_RULES.minimumPrice * 10_000) return 0;
    return Math.max(STOCK_RULES.minimumPrice, Math.min(STOCK_RULES.maximumPrice, previous[index] + change));
  });
  // Validate every random sample before changing any wallet or market history.
  for (const stockId of failedRecoveries) burnHoldings(data, stockId, at);
  market.updatedAt = at;
  market.history = market.history.filter((entry) => entry.at >= at - STOCK_RULES.retentionMs);
  market.history.push({ at, prices });
  return true;
}

function marketQuote(market, stockId, period = '24h', now = new Date()) {
  const index = STOCKS.findIndex((stock) => stock.id === stockId);
  if (index < 0 || !Object.hasOwn(PERIODS, period)) throw new RangeError('Invalid stock or chart period.');
  const range = PERIODS[period];
  // Match the web chart: use the last price boundary so querying seconds later
  // cannot drop the period's baseline or shift returns while the market is closed.
  const history = market.history.filter((entry) => entry.at >= market.updatedAt - range.durationMs && index < entry.prices.length);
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
    delisted: price === 0, change: price - startPrice, changePercent: priceChangePercent(price, startPrice),
    low: history.length ? Math.min(...history.map((entry) => entry.prices[index])) : price,
    high: history.length ? Math.max(...history.map((entry) => entry.prices[index])) : price,
    updatedAt: market.updatedAt, nextUpdateAt: market.updatedAt + STOCK_RULES.intervalMs,
    partialRange: (history[0]?.at ?? market.updatedAt) > market.updatedAt - range.durationMs,
    startedAt: history[0]?.at ?? market.updatedAt, endAt: market.updatedAt, points };
}

function startMarketTicker(store, { now = () => new Date(), logger = console,
  schedule = setTimeout, cancel = clearTimeout, onUpdate = () => {} } = {}) {
  let timer;
  let stopped = false;
  function tick() {
    if (stopped) return;
    try {
      if (store.refreshStockMarket(now())) onUpdate();
    } catch (error) { logger.error('Failed to update stock market:', error); }
    if (!stopped) {
      timer = schedule(tick, STOCK_RULES.intervalMs - now().getTime() % STOCK_RULES.intervalMs);
      timer.unref?.();
    }
  }
  tick();
  return () => { stopped = true; cancel(timer); };
}

module.exports = { STOCK_RULES, STOCKS, PERIODS, findStock, validHoldings, validMarket, advanceMarket, marketQuote, startMarketTicker };
