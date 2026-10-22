import market from '../src/stock-market.js';
const { STOCKS, STOCK_RULES } = market;

// Fictional, deterministic display data. Never reads or writes the bot's economy file.
export function demoMarket(mode = 'open', now = Date.now()) {
  const updatedAt = Math.floor(now / STOCK_RULES.intervalMs) * STOCK_RULES.intervalMs;
  const history = [];
  for (let i = 0; i <= 2016; i += 1) {
    if (i > 1740 && i < 1751) continue;
    history.push({ at: updatedAt - (2016 - i) * STOCK_RULES.intervalMs,
      prices: STOCKS.map((stock, coin) => Math.round(([135, 246, 418][coin] ?? stock.basePrice)
        * (1 + .19 * Math.sin(i / (31 + coin * 12) + coin) + .07 * Math.sin(i / 5 + coin)))) });
  }
  const snapshot = { schemaVersion: 1, intervalMs: STOCK_RULES.intervalMs, updatedAt,
    coins: STOCKS.map(({ id, name, color, description }) => ({ id, name, color, description })),
    history: mode === 'first' ? [history.at(-1)] : history };
  return { snapshot: mode === 'empty' ? null : snapshot, status: mode === 'closed' || mode === 'stale' ? 'closed' : mode === 'empty' ? 'waiting' : 'open',
    lastSeenAt: mode === 'stale' ? now - 240_000 : now, serverTime: now, demo: true };
}
