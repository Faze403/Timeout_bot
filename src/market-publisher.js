const { STOCK_RULES, STOCKS, validMarket } = require('./stock-market');

const HEARTBEAT_MS = 60_000;

// Deliberately construct a public DTO instead of serializing EconomyStore.data.
function publicSnapshot(store) {
  const market = store.data?.stockMarket;
  if (!validMarket(market) || market.history.at(-1).prices.length !== STOCKS.length) {
    throw new Error('Public market has no valid price history.');
  }
  return {
    schemaVersion: 1,
    intervalMs: STOCK_RULES.intervalMs,
    updatedAt: market.updatedAt,
    coins: STOCKS.map(({ id, name, color, description }) => ({ id, name, color, description })),
    history: market.history.map(({ at, prices }) => ({ at, prices: [...prices] })),
  };
}

function createMarketPublisher(store, { url, secret, fetch: request = globalThis.fetch,
  now = Date.now, schedule = setInterval, cancel = clearInterval, logger = console } = {}) {
  if (!url && !secret) return null;
  try {
    const parsed = new URL(url);
    if (!secret || secret.length < 32 || parsed.username || parsed.password || parsed.search || parsed.hash
      || parsed.pathname !== '/api/publish'
      || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)))) {
      throw new Error('Invalid publisher configuration.');
    }
  } catch {
    logger.error('코인 웹 연동을 사용하지 않습니다. MARKET_PUBLISH_URL과 32자 이상의 MARKET_PUBLISH_SECRET을 확인해 주세요.');
    return null;
  }

  let timer;
  let running;
  let closing = false;
  let lastSentAt = 0;
  let acknowledgedRevision;
  let started = false;
  let stopPromise;

  async function send(status) {
    try {
      const snapshot = publicSnapshot(store);
      const revision = JSON.stringify(snapshot);
      const sentAt = Math.max(now(), lastSentAt + 1);
      lastSentAt = sentAt;
      const full = revision !== acknowledgedRevision;
      const response = await request(url, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ sentAt, status, ...(full ? { snapshot } : {}) }),
        signal: AbortSignal.timeout(4_000),
      });
      if (!response.ok) {
        // The cloud database may have been reset. Resend the full snapshot next time.
        if (response.status === 409) acknowledgedRevision = undefined;
        throw new Error('Market endpoint rejected the update.');
      }
      acknowledgedRevision = revision;
      return true;
    } catch {
      // Do not log request objects, headers, URLs, or secrets.
      logger.error('코인 웹 시세 전송에 실패했습니다. 봇 거래는 계속되며 다음 생존 신호 때 재시도합니다.');
      return false;
    }
  }

  function publish() {
    if (closing) return Promise.resolve(false);
    if (running) return running;
    running = (async () => {
      do {
        if (!await send('open')) return false;
        // Changes made while a request was in flight must follow immediately.
        if (closing || JSON.stringify(publicSnapshot(store)) === acknowledgedRevision) return true;
      } while (!closing);
      return true;
    })().finally(() => { running = undefined; });
    return running;
  }

  return {
    publish,
    start() {
      if (started || closing) return;
      started = true;
      void publish();
      timer = schedule(() => { void publish(); }, HEARTBEAT_MS);
      timer.unref?.();
    },
    stop() {
      if (stopPromise) return stopPromise;
      closing = true;
      cancel(timer);
      // Order the close after any in-flight heartbeat, so it cannot reopen the market.
      stopPromise = (async () => {
        await running;
        return send('closed');
      })();
      return stopPromise;
    },
  };
}

module.exports = { HEARTBEAT_MS, publicSnapshot, createMarketPublisher };
