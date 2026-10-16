const fs = require('node:fs/promises');
const path = require('node:path');
const { STOCK_RULES, advanceMarket, marketQuote } = require('../src/stock-market');
const { renderStockChart } = require('../src/stock-chart');

// Fictional chart data only. Never read or modify real wallets or price history.
async function main() {
  const output = path.resolve(__dirname, '..', 'data', 'ui-preview');
  await fs.mkdir(output, { recursive: true });
  const now = new Date('2026-10-16T09:00:00Z');
  const sample = {};
  let randomState = 20261016;
  // Reproducible random walk using the actual price rules, with no real market data.
  const sampleInteger = (max) => {
    randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
    return Math.floor(randomState / 2 ** 32 * max);
  };
  for (let tick = 0; tick <= 2016; tick += 1) {
    advanceMarket(sample, new Date(now.getTime() - (2016 - tick) * STOCK_RULES.intervalMs), sampleInteger);
  }
  const market = sample.stockMarket;
  for (const [stockId, period] of [['parrot', '24h'], ['hamster', '24h'], ['mung', '24h'], ['mung', '1h'], ['mung', '7d']]) {
    const target = path.join(output, `coin-${stockId}-${period}.png`);
    await fs.writeFile(target, await renderStockChart(marketQuote(market, stockId, period, now)));
    console.log(target);
  }
  const fresh = {};
  advanceMarket(fresh, now);
  const target = path.join(output, 'coin-first-price.png');
  await fs.writeFile(target, await renderStockChart(marketQuote(fresh.stockMarket, 'parrot', '1h', now)));
  console.log(target);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
