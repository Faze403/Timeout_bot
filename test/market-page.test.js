const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const html = fs.readFileSync(path.resolve(__dirname, '../web/index.html'), 'utf8');
const source = fs.readFileSync(path.resolve(__dirname, '../web/app.mjs'), 'utf8')
  .replace(/^import .*?from '\.\/market\.mjs(?:\?[^']*)?';/m, 'const { validSnapshot, marketStatus, quote, PERIODS } = market;');
const clock = Date.UTC(2026, 9, 16, 12);
const flush = () => new Promise(setImmediate);

test('delisted and relisted coins show safe charts and percentages, including zero-baseline comparisons', async () => {
  const view = await page('empty'); const $ = (s) => view.document.querySelector(s);
  const next = view.demoMarket('open', clock);
  next.snapshot.history = [-2, -1, 0].map((tick) => ({ at: next.snapshot.updatedAt + tick * 300_000, prices: [300, 0, 300, 300, 300] }));
  view.setData(next);
  await view.click('[data-refresh]');
  await view.click('[data-coin="hamster"]');
  assert.match($('[data-coin="hamster"]').textContent, /상폐/);
  assert.match($('#coin-caption').textContent, /상장폐지.*10%.*100P/);
  assert.equal($('#coin-price').textContent, '0');
  assert.equal($('#period-percent').textContent, '0.00%');
  assert.doesNotMatch($('#price-chart').innerHTML, /NaN|Infinity/);
  next.snapshot.history.at(-1).prices[1] = 100;
  view.setData(next);
  await view.click('[data-refresh]');
  assert.equal($('#coin-price').textContent, '100');
  assert.match($('#period-percent').textContent, /산정 불가/);
  assert.match($('[data-coin="hamster"]').textContent, /산정 불가/);
  assert.doesNotMatch($('#coin-caption').textContent, /상장폐지/);
  await view.key('Home');
  await view.key('End', true);
  assert.match($('#range-change').textContent, /산정 불가/);
  assert.doesNotMatch($('#range-change').textContent, /NaN|Infinity/);
  assert.doesNotMatch($('#price-chart').innerHTML, /NaN|Infinity/);
});

async function page(mode = 'open') {
  const [market, { demoMarket }] = await Promise.all([import('../web/market.mjs'), import('../scripts/market-demo.mjs')]);
  const { window } = parseHTML(html); const { document } = window;
  let activeElement = null; let hidden = false; let requests = 0; let next = demoMarket(mode, clock); let failure = mode === 'error';
  const scheduled = [];
  const captures = new Set();
  const chart = document.querySelector('#price-chart');
  chart.setPointerCapture = (id) => captures.add(id);
  chart.hasPointerCapture = (id) => captures.has(id);
  chart.releasePointerCapture = (id) => captures.delete(id);
  Object.defineProperty(document, 'activeElement', { get: () => activeElement });
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  window.HTMLElement.prototype.focus = function () { activeElement = this; };
  vm.runInNewContext(source, { document, location: new URL('https://market.example'), market, Intl, Date, URLSearchParams, AbortSignal,
    setTimeout(fn, ms) { const timer = { fn, ms }; scheduled.push(timer); return timer; }, clearTimeout(timer) { if (timer) timer.cancelled = true; },
    setInterval() {}, fetch: async () => {
      requests += 1; if (failure) throw new Error('offline');
      return { ok: true, json: async () => structuredClone(next) };
    },
  });
  await flush();
  return { document, market, demoMarket, scheduled, captures,
    get requests() { return requests; }, setData(data) { next = data; }, setFailure(value) { failure = value; },
    async click(selector) { document.querySelector(selector).dispatchEvent(new window.Event('click')); await flush(); },
    async hide(value) { hidden = value; document.dispatchEvent(new window.Event('visibilitychange')); await flush(); },
    async key(key, shiftKey = false, type = 'keydown') { document.querySelector('#price-chart').dispatchEvent(Object.assign(new window.Event(type), { key, shiftKey })); await flush(); },
    async focusChart() { document.querySelector('#price-chart').dispatchEvent(new window.Event('focus')); await flush(); },
    async pointer(type, x, pointerType = 'mouse', options = {}) {
      const chart = document.querySelector('#price-chart');
      chart.getBoundingClientRect = () => ({ left: 100, width: 800 });
      chart.dispatchEvent(Object.assign(new window.Event(type), { clientX: x + 100, pointerType, pointerId: 1, button: 0, isPrimary: true, ...options })); await flush();
    },
  };
}

test('web page renders all coins and explores chart records directly with the keyboard', async () => {
  const view = await page(); const $ = (s) => view.document.querySelector(s);
  assert.equal(view.document.querySelectorAll('.coin-button').length, 5);
  assert.equal($('#market-content').hidden, false); assert.equal($('#loading').hidden, true);
  assert.equal($('#market-status').textContent, '시장 개장');
  assert.equal($('#coin-name').textContent, '앵무새의 비상');
  assert.equal($('#coin-caption').textContent, '하늘을 난다는 뜻.');
  assert.equal($('.price-summary').contains($('#updated-at')), true);
  assert.ok($('#updated-at').getAttribute('datetime'));
  assert.equal($('.chart-note'), null);
  assert.equal($('.refresh').textContent, '');
  assert.equal($('.quote-header').contains($('.refresh')), true);
  assert.equal($('.refresh').getAttribute('aria-label'), '시세 새로고침');
  const ticks = Array.from(view.document.querySelectorAll('.price-tick'));
  assert.equal(ticks[0].textContent, '0');
  assert.ok(ticks.every(tick => Number(tick.getAttribute('x')) < 80));
  assert.equal($('#period-change').children.length, 2);
  await view.click('[data-coin="mung"]'); assert.equal($('#coin-name').textContent, '뭉뭉코인');
  await view.click('[data-period="1h"]'); assert.equal($('#period-label').textContent, '최근 1시간');
  assert.equal($('#chart-scrubber'), null);
  assert.equal(Number($('#price-chart').getAttribute('aria-valuemax')), 12);
  await view.key('Home'); assert.match($('#price-chart').getAttribute('aria-valuetext'), /포인트/);
  assert.equal($('#inspect-price').textContent, `${view.market.quote(view.demoMarket('open', clock).snapshot, 'mung', '1h').points[0].price.toLocaleString('ko-KR')} P`);
  await view.key('ArrowLeft'); assert.equal($('#price-chart').getAttribute('aria-valuenow'), '0');
  await view.key('ArrowRight'); assert.equal($('#price-chart').getAttribute('aria-valuenow'), '1');
  await view.key('End'); assert.equal($('#price-chart').getAttribute('aria-valuenow'), '12');
  await view.key('ArrowRight'); assert.equal($('#price-chart').getAttribute('aria-valuenow'), '12');
  await view.key('Escape'); assert.equal($('#chart-inspection').getAttribute('visibility'), 'hidden');
  await view.click('[data-period="7d"]'); assert.ok(Number($('#price-chart').getAttribute('aria-valuemax')) < 170);
  assert.ok($('#price-chart').querySelectorAll('path').length > 0);
  await view.click('[data-coin="menhera"]');
  assert.equal($('#coin-name').textContent, '멘헤라코인');
  assert.equal($('[data-coin="menhera"] .coin-symbol').textContent, '💔');
  assert.ok($('#price-chart').querySelectorAll('path').length > 0);
  await view.click('[data-coin="hamster"]');
  assert.equal($('#coin-name').textContent, '햄스터의 챗바퀴');
  assert.equal($('#coin-caption').textContent, '자금을 끊임없이 굴린다는 뜻.');
  await view.click('[data-coin="jackpotdukong"]');
  assert.equal($('#coin-name').textContent, '잭팟두콩');
  assert.equal($('[data-coin="jackpotdukong"] .coin-symbol').textContent, '🎰');
  assert.ok($('#price-chart').querySelectorAll('path').length > 0);
});

test('hover and touch show a tooltip above the selected point without additional requests or endpoint dots', async () => {
  const view = await page('closed'); const $ = (s) => view.document.querySelector(s);
  assert.equal($('#chart-inspection').getAttribute('visibility'), 'hidden');
  assert.equal(view.document.querySelectorAll('#chart-inspection circle').length, 1);
  assert.equal($('#chart-range').getAttribute('visibility'), 'hidden');
  const requests = view.requests;
  for (const x of [0, 300, 800]) {
    await view.pointer('pointermove', x);
    assert.equal($('#chart-inspection').getAttribute('visibility'), 'visible');
    const [tooltipX, tooltipY] = $('#chart-tooltip').getAttribute('transform').match(/[\d.]+/g).map(Number);
    assert.ok(tooltipX >= 8 && tooltipX + Number($('#chart-tooltip-background').getAttribute('width')) <= 792);
    assert.ok(tooltipY >= 0 && tooltipY + 32 < Number($('#chart-marker').getAttribute('cy')));
    assert.equal($('#chart-guide').getAttribute('x1'), $('#chart-marker').getAttribute('cx'));
  }
  await view.pointer('pointerleave', 800); assert.equal($('#chart-inspection').getAttribute('visibility'), 'hidden');
  await view.pointer('pointerdown', 300, 'touch');
  const selected = $('#price-chart').getAttribute('aria-valuenow');
  await view.focusChart(); assert.equal($('#price-chart').getAttribute('aria-valuenow'), selected);
  await view.pointer('pointerleave', 300, 'touch'); assert.equal($('#chart-inspection').getAttribute('visibility'), 'visible');
  await view.pointer('pointercancel', 300, 'touch'); assert.equal($('#chart-inspection').getAttribute('visibility'), 'hidden');
  assert.equal(view.requests, requests);
});

async function rangePage(prices = [100, 200, 50, 150]) {
  const view = await page('empty');
  const next = view.demoMarket('open', clock);
  next.snapshot.history = prices.map((price, index) => ({
    at: next.snapshot.updatedAt - (prices.length - index - 1) * 300_000,
    prices: next.snapshot.coins.map(() => price),
  }));
  view.setData(next); await view.click('[data-refresh]');
  return { view, next, $: (selector) => view.document.querySelector(selector) };
}

test('holding and dragging compares chronological endpoints, follows the pointer and restores hover on release', async () => {
  const { view, $ } = await rangePage();
  const requests = view.requests;
  const overall = $('#period-percent').textContent;
  await view.pointer('pointerdown', 36);
  assert.equal(view.captures.has(1), true);
  await view.pointer('pointermove', 287);
  assert.equal($('#range-comparison').hidden, false);
  assert.equal($('#range-change').textContent, '+100 P (+100.00%) ↑');
  assert.match($('#range-times').textContent, /20:45.*20:50 KST/);
  assert.match($('#price-chart').getAttribute('aria-valuetext'), /100포인트부터.*200포인트까지/);
  assert.equal($('#chart-inspection').getAttribute('visibility'), 'hidden');
  assert.equal($('#chart-range').getAttribute('visibility'), 'visible');
  assert.ok(Number($('#range-start-guide').getAttribute('x1')) < Number($('#range-end-guide').getAttribute('x1')));
  assert.equal($('#period-percent').textContent, overall);
  await view.pointer('pointerdown', 790, 'mouse', { pointerId: 2, isPrimary: false });
  await view.pointer('pointermove', 790, 'mouse', { pointerId: 2 });
  assert.equal($('#range-change').textContent, '+100 P (+100.00%) ↑');
  await view.pointer('pointermove', 539);
  assert.equal($('#range-change').textContent, '−50 P (−50.00%) ↓');
  assert.ok($('#range-comparison').className.includes('down'));
  await view.pointer('pointerleave', 900);
  assert.equal($('#range-comparison').hidden, false);
  await view.pointer('pointermove', 1000);
  assert.equal($('#range-change').textContent, '+50 P (+50.00%) ↑');
  await view.pointer('pointerup', 790);
  assert.equal(view.captures.size, 0);
  assert.equal($('#range-comparison').hidden, true);
  assert.equal($('#chart-range').getAttribute('visibility'), 'hidden');
  assert.equal($('#inspect-price').textContent, '150 P');
  // Reverse drags use the earlier timestamp as the denominator too.
  await view.pointer('pointerdown', 790);
  await view.pointer('pointermove', 287);
  assert.equal($('#range-change').textContent, '−50 P (−25.00%) ↓');
  assert.match($('#range-times').textContent, /20:50.*21:00 KST/);
  await view.pointer('pointerup', 287);
  assert.equal(view.requests, requests);
});

test('touch drags, equal prices, cancellation, lost capture and period changes leave no stuck comparison', async () => {
  const { view, $ } = await rangePage([100, 200, 50, 100]);
  await view.pointer('pointerdown', 36, 'mouse', { button: 2 });
  assert.equal(view.captures.size, 0);
  await view.pointer('pointerdown', 36, 'touch');
  await view.pointer('pointermove', 790, 'touch');
  assert.equal($('#range-change').textContent, '0 P (0.00%) →');
  await view.pointer('pointerleave', 790, 'touch');
  assert.equal($('#range-comparison').hidden, false);
  await view.pointer('pointercancel', 790, 'touch');
  assert.equal($('#range-comparison').hidden, true);
  assert.equal($('#chart-inspection').getAttribute('visibility'), 'hidden');
  assert.equal(view.captures.size, 0);
  for (const action of ['lostpointercapture', 'period', 'escape']) {
    await view.pointer('pointerdown', 36);
    await view.pointer('pointermove', 790);
    if (action === 'period') await view.click('[data-period="1h"]');
    else if (action === 'escape') await view.key('Escape');
    else await view.pointer(action, 790);
    assert.equal($('#range-comparison').hidden, true);
    assert.equal(view.captures.size, 0);
    await view.pointer('pointermove', 287);
    assert.equal($('#inspect-price').textContent, '200 P');
  }
});

test('new snapshots wait until a drag ends and keyboard users can hold Shift to compare a range', async () => {
  const { view, next, $ } = await rangePage();
  await view.pointer('pointerdown', 36);
  await view.pointer('pointermove', 790);
  const corrected = structuredClone(next);
  corrected.snapshot.history.at(-1).prices[0] = 300;
  view.setData(corrected); await view.click('[data-refresh]');
  assert.equal($('#coin-price').textContent, '150');
  assert.equal($('#range-change').textContent, '+50 P (+50.00%) ↑');
  await view.pointer('pointerup', 790);
  assert.equal($('#coin-price').textContent, '300');
  assert.equal($('#range-comparison').hidden, true);
  await view.key('Home');
  await view.key('End', true);
  assert.equal($('#range-change').textContent, '+200 P (+200.00%) ↑');
  await view.key('Shift', false, 'keyup');
  assert.equal($('#range-comparison').hidden, true);
  assert.equal($('#inspect-price').textContent, '300 P');
});

test('period selection updates every coin percentage and the chart from the same period baseline', async () => {
  const view = await page('empty'); const $ = (s) => view.document.querySelector(s);
  const next = view.demoMarket('open', clock);
  const at = next.snapshot.updatedAt;
  next.snapshot.history = [[-7 * 86400_000, 100], [-86400_000, 200], [-3600_000, 400], [-300_000, 550], [0, 500]]
    .map(([offset, price]) => ({ at: at + offset, prices: next.snapshot.coins.map(() => price) }));
  view.setData(next); await view.click('[data-refresh]');
  const requests = view.requests;
  for (const [period, expected, amount, baseline] of [['1h', '25.00', '100', 400], ['24h', '150.00', '300', 200], ['7d', '400.00', '400', 100]]) {
    await view.click(`[data-period="${period}"]`);
    assert.equal($('#period-percent').textContent, `↑ ${expected}%`);
    assert.equal($('#period-amount').textContent, `+${amount} P`);
    assert.equal($('#list-period').textContent, `${view.market.PERIODS[period].label} 대비`);
    for (const change of view.document.querySelectorAll('.coin-value small')) {
      assert.equal(change.textContent, `▲ +${expected}%`);
      assert.equal(change.className, 'up');
    }
    assert.ok($('#change-basis').textContent.includes(`${baseline} P 대비`));
    assert.ok(!$('#change-basis').textContent.includes('기록 부족'));
    await view.click('[data-coin="menhera"]');
    assert.equal($('#period-percent').textContent, `↑ ${expected}%`);
  }
  assert.equal(view.requests, requests);
});

test('short listing history discloses the actual baseline when long periods have the same return', async () => {
  const view = await page('empty'); const $ = (s) => view.document.querySelector(s);
  const next = view.demoMarket('open', clock);
  next.snapshot.history = [[-2 * 3600_000, 100], [-3600_000, 200], [0, 300]]
    .map(([offset, price]) => ({ at: next.snapshot.updatedAt + offset, prices: next.snapshot.coins.map(() => price) }));
  view.setData(next); await view.click('[data-refresh]');
  for (const period of ['24h', '7d']) {
    await view.click(`[data-period="${period}"]`);
    assert.equal($('#period-percent').textContent, '↑ 200.00%');
    assert.match($('#change-basis').textContent, /100 P 대비.*기록 부족/);
  }
  await view.click('[data-period="1h"]');
  assert.equal($('#period-percent').textContent, '↑ 50.00%');
  assert.ok(!$('#change-basis').textContent.includes('기록 부족'));
  // A newly listed coin has no prior tick; its list return must be 0%, not NaN.
  next.snapshot.history[0].prices.length = 3;
  next.snapshot.history[1].prices.length = 3;
  view.setData(next); await view.click('[data-refresh]');
  await view.click('[data-coin="menhera"]');
  assert.equal($('[data-coin="menhera"] .coin-value small').textContent, '0.00%');
  assert.equal($('#period-percent').textContent, '0.00%');
});

test('web page handles waiting, first-price and closed states without inventing prices', async () => {
  const empty = await page('empty'); assert.equal(empty.document.querySelector('#empty-state').hidden, false);
  assert.equal(empty.document.querySelector('#market-content').hidden, true);
  const first = await page('first'); assert.equal(first.document.querySelector('#chart-hint').hidden, false);
  assert.equal(first.document.querySelector('#price-chart').getAttribute('aria-valuemax'), '0');
  await first.key('Home'); assert.equal(first.document.querySelector('#chart-inspection').getAttribute('visibility'), 'visible');
  const closed = await page('closed'); assert.equal(closed.document.querySelector('#market-status').textContent, '시장 휴장');
  assert.equal(closed.document.querySelector('#market-content').hidden, false);
});

test('failed requests preserve the displayed price, disclose connection trouble and can recover', async () => {
  const view = await page(); const $ = (s) => view.document.querySelector(s);
  const price = $('#coin-price').textContent;
  view.setFailure(true); await view.click('[data-refresh]');
  assert.equal($('#coin-price').textContent, price); assert.equal($('#market-status').textContent, '연결 확인 중');
  assert.equal($('#connection-error').hidden, false);
  view.setFailure(false); await view.click('[data-refresh]');
  assert.equal($('#connection-error').hidden, true); assert.equal($('#market-status').textContent, '시장 개장');
  const failedFirst = await page('error'); assert.equal(failedFirst.document.querySelector('#connection-error').hidden, false);
});

test('corrected prices redraw the screen even when their update timestamp has not changed', async () => {
  const view = await page(); const $ = (s) => view.document.querySelector(s);
  const initial = $('#coin-price').textContent;
  const at = $('#updated-at').getAttribute('datetime');
  const next = view.demoMarket('open', clock);
  next.snapshot.history.at(-1).prices[0] = initial === '10' ? 11 : 10;
  view.setData(next); await view.click('[data-refresh]');
  assert.equal($('#coin-price').textContent, String(next.snapshot.history.at(-1).prices[0]));
  assert.equal($('#updated-at').getAttribute('datetime'), at);
  assert.notEqual($('#coin-price').textContent, initial);
});

test('untrusted names render as text and hidden tabs stop polling until visible again', async () => {
  const view = await page('empty');
  const next = view.demoMarket('open', clock); next.snapshot.coins[0].name = '<img src=x onerror=alert(1)>';
  view.setData(next); await view.click('[data-refresh]');
  assert.equal(view.document.querySelector('#coin-name').textContent, next.snapshot.coins[0].name);
  assert.equal(view.document.querySelector('#coin-name img'), null);
  const before = view.requests; await view.hide(true); assert.equal(view.requests, before);
  assert.equal(view.scheduled.at(-1).cancelled, true);
  await view.hide(false); assert.equal(view.requests, before + 1);
  assert.equal(view.scheduled.at(-1).ms, 60_000);
});
