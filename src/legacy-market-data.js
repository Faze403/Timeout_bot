// Validation and labels only, for preserved season 1 records.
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
const maxHistory = STOCK_RULES.retentionMs / STOCK_RULES.intervalMs + 1;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const validPrice = (price, index) => Number.isInteger(price) && ((price === 0 && !STOCKS[index].stabilized)
  || (price >= STOCK_RULES.minimumPrice && price <= STOCK_RULES.maximumPrice));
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
      // Later listings append to the original three coins; historical rows stay untouched.
      && Array.isArray(entry.prices) && entry.prices.length >= 3 && entry.prices.length <= STOCKS.length
      && (index === 0 || entry.prices.length >= history[index - 1].prices.length)
      && entry.prices.every(validPrice))
    && market.history.at(-1).at === market.updatedAt;
}


module.exports = { validHoldings, validMarket, findStock };
