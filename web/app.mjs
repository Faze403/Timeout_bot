import { validSnapshot, marketStatus, quote, PERIODS } from './market.mjs?v=20261018-delist';

const $ = (selector) => document.querySelector(selector);
const number = (value) => value.toLocaleString('ko-KR');
const time = (at, full = false) => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(full ? { year: 'numeric' } : {}) }).format(at);
const sign = (n) => n > 0 ? '+' : n < 0 ? '−' : '';
const tone = (n) => n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
const percent = (n) => n === null ? '산정 불가 · 기준가 0P' : `${sign(n)}${Math.abs(n).toFixed(2)}%`;
const symbols = { parrot: '🦜', hamster: '🐹', mung: '🟣', menhera: '💔', jackpotdukong: '🎰' };
const svgNS = 'http://www.w3.org/2000/svg';
let data;
let coinId = 'parrot';
let period = '24h';
let offset = 0;
let inFlight = false;
let timer;
let networkFailed = false;
let renderedSnapshot;
let currentQuote;
let coordinates;
let inspectedIndex = -1;
let rangeDrag = null;
let keyboardAnchor = null;

function node(tag, attributes, content) {
  const element = document.createElementNS(svgNS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (content !== undefined) element.textContent = content;
  return element;
}

function inspect(index) {
  if (!currentQuote) return;
  inspectedIndex = Math.max(0, Math.min(currentQuote.points.length - 1, index));
  const point = currentQuote.points[inspectedIndex];
  const svg = $('#price-chart');
  svg.setAttribute('aria-valuenow', inspectedIndex);
  svg.setAttribute('aria-valuetext', `${time(point.at)}, ${number(point.price)}포인트`);
  $('#inspect-time').textContent = `${time(point.at)} KST`;
  $('#inspect-price').textContent = `${number(point.price)} P`;
  const atX = coordinates.x(point.at); const atY = coordinates.y(point.price);
  const text = $('#chart-tooltip-text');
  const labelWidth = Math.min(coordinates.width - 16, (text.getBBox?.().width || text.textContent.length * 7 + 8) + 24);
  const tooltipX = Math.max(8, Math.min(coordinates.width - labelWidth - 8, atX - labelWidth / 2));
  const tooltipY = atY - 46;
  $('#chart-tooltip').setAttribute('transform', `translate(${tooltipX},${tooltipY})`);
  $('#chart-tooltip-background').setAttribute('width', labelWidth);
  const guide = $('#chart-guide');
  guide.setAttribute('x1', atX); guide.setAttribute('x2', atX);
  guide.setAttribute('y1', tooltipY + 32);
  $('#chart-marker').setAttribute('cx', atX);
  $('#chart-marker').setAttribute('cy', atY);
  $('#chart-inspection').setAttribute('visibility', 'visible');
}

function hideInspection() {
  inspectedIndex = -1;
  $('#chart-inspection')?.setAttribute('visibility', 'hidden');
}

function pointerIndex(event) {
  const bounds = event.currentTarget.getBoundingClientRect();
  const atX = (event.clientX - bounds.left) / bounds.width * coordinates.width;
  return currentQuote.points.reduce((best, point, index, points) => Math.abs(coordinates.x(point.at) - atX) < Math.abs(coordinates.x(points[best].at) - atX) ? index : best, 0);
}

function hideRange() {
  $('#chart-range')?.setAttribute('visibility', 'hidden');
  $('#range-comparison').hidden = true;
}

function inspectRange(anchor, endpoint) {
  inspectedIndex = endpoint;
  if (anchor === endpoint) { hideRange(); inspect(endpoint); return; }
  const start = currentQuote.points[Math.min(anchor, endpoint)];
  const end = currentQuote.points[Math.max(anchor, endpoint)];
  const change = end.price - start.price;
  const rate = start.price === 0 ? (end.price === 0 ? 0 : null) : change / start.price * 100;
  $('#chart-inspection').setAttribute('visibility', 'hidden');
  $('#range-change').textContent = `${sign(change)}${number(Math.abs(change))} P (${percent(rate)}) ${change > 0 ? '↑' : change < 0 ? '↓' : '→'}`;
  $('#range-times').textContent = `${time(start.at)} – ${time(end.at)} KST`;
  const comparison = $('#range-comparison');
  comparison.className = `range-comparison ${tone(change)}`;
  comparison.hidden = false;
  const startX = coordinates.x(start.at); const endX = coordinates.x(end.at);
  const width = comparison.getBoundingClientRect().width || Math.min(300, coordinates.width - 16);
  const chartWidth = $('#price-chart').getBoundingClientRect().width || coordinates.width;
  const center = (startX + endX) / 2 / coordinates.width * chartWidth;
  comparison.style.left = `${Math.max(8, Math.min(chartWidth - width - 8, center - width / 2))}px`;
  for (const [name, point, x] of [['start', start, startX], ['end', end, endX]]) {
    const guide = $(`#range-${name}-guide`);
    guide.setAttribute('x1', x); guide.setAttribute('x2', x);
    const marker = $(`#range-${name}-marker`);
    marker.setAttribute('cx', x); marker.setAttribute('cy', coordinates.y(point.price));
  }
  $('#range-shade').setAttribute('x', startX);
  $('#range-shade').setAttribute('width', endX - startX);
  $('#chart-range').setAttribute('visibility', 'visible');
  $('#price-chart').setAttribute('aria-valuenow', endpoint);
  $('#price-chart').setAttribute('aria-valuetext', `${time(start.at)} ${number(start.price)}포인트부터 ${time(end.at)} ${number(end.price)}포인트까지, ${sign(change)}${number(Math.abs(change))}포인트, ${percent(rate)}`);
}

function inspectPointer(event) {
  if (!currentQuote || (rangeDrag && rangeDrag.pointerId !== event.pointerId)) return;
  const index = pointerIndex(event);
  if (rangeDrag) {
    rangeDrag.end = index;
    inspectRange(rangeDrag.start, index);
  } else { keyboardAnchor = null; hideRange(); inspect(index); }
}

function startRange(event) {
  if (!currentQuote || rangeDrag || event.isPrimary === false || (event.button !== undefined && event.button !== 0)) return;
  keyboardAnchor = null;
  const index = pointerIndex(event);
  rangeDrag = { pointerId: event.pointerId, start: index, end: index };
  $('#price-chart').dataset.dragging = 'true';
  event.currentTarget.setPointerCapture?.(event.pointerId);
  inspectRange(index, index);
}

function clearRange() {
  const drag = rangeDrag;
  rangeDrag = null; keyboardAnchor = null;
  delete $('#price-chart').dataset.dragging;
  hideRange();
  if (drag && $('#price-chart').hasPointerCapture?.(drag.pointerId)) $('#price-chart').releasePointerCapture(drag.pointerId);
}

function finishRange(event, cancelled = false) {
  if (!rangeDrag || rangeDrag.pointerId !== event.pointerId) return;
  const endpoint = rangeDrag.end;
  clearRange();
  if (JSON.stringify(data.snapshot) !== renderedSnapshot) {
    render(); renderedSnapshot = JSON.stringify(data.snapshot);
  }
  if (cancelled) hideInspection();
  else inspect(endpoint);
}

function drawChart(value) {
  currentQuote = value;
  const svg = $('#price-chart');
  svg.replaceChildren();
  svg.setAttribute('aria-label', `${value.coin.name}, ${PERIODS[period].label} 가격 기록`);
  svg.setAttribute('aria-valuemax', value.points.length - 1);
  const width = Math.max(280, svg.clientWidth || 800);
  svg.setAttribute('viewBox', `0 0 ${width} 280`);
  // Keep only the 32px tooltip and its 14px gap above the highest possible point.
  const top = 64; const bottom = 238;
  const first = value.points[0].at;
  const last = Math.max(first + 300_000, value.points.at(-1).at);
  const high = Math.max(1, Math.ceil(value.high * 1.02));
  const rawStep = Math.max(1, high / 4);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step = Math.ceil(rawStep / magnitude) * magnitude;
  // Size the left axis for the actual labels, including the maximum supported price.
  const axisProbe = node('text', {}, number(high));
  svg.append(axisProbe);
  const axisWidth = axisProbe.getBBox?.().width || axisProbe.textContent.length * 7;
  axisProbe.remove();
  const left = Math.max(36, Math.ceil(axisWidth) + 14); const right = width - 10;
  const x = (at) => left + (at - first) / (last - first) * (right - left);
  const y = (price) => bottom - price / high * (bottom - top);
  coordinates = { x, y, width };
  for (let price = 0; price <= high; price += step) {
    svg.append(node('line', { x1: left, y1: y(price), x2: right, y2: y(price), stroke: 'var(--line)', 'stroke-width': .7 }),
      node('text', { x: left - 12, y: y(price) + 4, 'text-anchor': 'end', class: 'price-tick' }, number(price)));
  }
  const tickCount = width < 500 ? 2 : 3;
  for (let i = 0; i <= tickCount; i += 1) {
    const at = first + (last - first) * i / tickCount;
    const label = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', ...(period === '7d' ? { month: 'numeric', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
    svg.append(node('text', { x: x(at), y: 268, 'text-anchor': i === 0 ? 'start' : i === tickCount ? 'end' : 'middle' }, label));
  }
  const defs = node('defs', {}); const gradient = node('linearGradient', { id: 'chart-fill', x1: 0, y1: 0, x2: 0, y2: 1 });
  gradient.append(node('stop', { offset: '0%', 'stop-color': value.coin.color, 'stop-opacity': .17 }), node('stop', { offset: '100%', 'stop-color': value.coin.color, 'stop-opacity': 0 }));
  defs.append(gradient); svg.append(defs);
  for (const segment of value.segments) {
    const path = segment.map((point, i) => `${i ? 'L' : 'M'}${x(point.at)},${y(point.price)}`).join(' ');
    if (segment.length > 1) svg.append(node('path', { d: `${path} L${x(segment.at(-1).at)},${bottom} L${x(segment[0].at)},${bottom} Z`, fill: 'url(#chart-fill)' }));
    svg.append(node('path', { d: path, fill: 'none', stroke: value.coin.color, 'stroke-width': 2.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  }
  const selection = node('g', { id: 'chart-range', visibility: 'hidden', 'pointer-events': 'none', 'aria-hidden': 'true' });
  selection.append(node('rect', { id: 'range-shade', y: top, height: bottom - top, fill: value.coin.color, 'fill-opacity': .1 }));
  for (const name of ['start', 'end']) {
    selection.append(node('line', { id: `range-${name}-guide`, y1: top, y2: bottom, stroke: 'var(--muted)', 'stroke-width': 1, 'stroke-dasharray': '2 3' }),
      node('circle', { id: `range-${name}-marker`, r: 4, fill: value.coin.color, stroke: 'var(--surface)', 'stroke-width': 2 }));
  }
  svg.append(selection);
  const inspection = node('g', { id: 'chart-inspection', visibility: 'hidden', 'pointer-events': 'none', 'aria-hidden': 'true' });
  inspection.append(node('line', { id: 'chart-guide', y2: bottom, stroke: 'var(--muted)', 'stroke-width': 1, 'stroke-dasharray': '2 3' }),
    node('circle', { id: 'chart-marker', r: 5, fill: value.coin.color, stroke: 'var(--surface)', 'stroke-width': 2 }));
  const tooltip = node('g', { id: 'chart-tooltip' });
  const label = node('text', { id: 'chart-tooltip-text', x: 12, y: 21 });
  label.append(node('tspan', { id: 'inspect-price' }), node('tspan', { id: 'inspect-time', dx: 8 }));
  tooltip.append(node('rect', { id: 'chart-tooltip-background', height: 32, rx: 4 }), label);
  inspection.append(tooltip); svg.append(inspection);
  $('#chart-hint').hidden = value.points.length > 1;
  $('#chart-hint').textContent = '첫 시세입니다. 다음 갱신부터 그래프가 쌓입니다.';
  if (rangeDrag) inspectRange(rangeDrag.start, rangeDrag.end);
  else if (keyboardAnchor !== null) inspectRange(keyboardAnchor, inspectedIndex);
  else {
    inspect(value.points.length - 1);
    if (document.activeElement !== svg) hideInspection();
  }
}

function render() {
  clearRange();
  const focusedCoin = document.activeElement?.dataset.coin;
  const snapshot = data.snapshot;
  $('#loading').hidden = true;
  $('#empty-state').hidden = Boolean(snapshot);
  $('#market-content').hidden = !snapshot;
  if (!snapshot) return;
  const buttons = $('#coin-buttons');
  buttons.replaceChildren();
  $('#list-period').textContent = `${PERIODS[period].label} 대비`;
  for (const coin of snapshot.coins) {
    const coinQuote = quote(snapshot, coin.id, period);
    const latest = coinQuote.price;
    const delta = coinQuote.percent;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'coin-button'; button.dataset.coin = coin.id;
    button.setAttribute('aria-pressed', coin.id === coinId);
    // All text from the network is assigned through textContent.
    const icon = document.createElement('span'); icon.className = 'coin-symbol'; icon.textContent = symbols[coin.id]; icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span'); title.className = 'coin-title'; title.textContent = `${coin.name}${coinQuote.delisted ? ' · 상폐' : ''}`;
    const price = document.createElement('span'); price.className = 'coin-value';
    const amount = document.createElement('strong'); amount.textContent = `${number(latest)} P`;
    const change = document.createElement('small'); change.className = tone(delta); change.textContent = `${delta > 0 ? '▲ ' : delta < 0 ? '▼ ' : ''}${percent(delta)}`;
    price.append(amount, change); button.append(icon, title, price);
    button.addEventListener('click', () => {
      coinId = coin.id; render(); $(`[data-coin="${coin.id}"]`).focus({ preventScroll: true });
    }); buttons.append(button);
  }
  const value = quote(snapshot, coinId, period);
  $('#coin-name').textContent = value.coin.name;
  $('#coin-caption').textContent = value.delisted ? '상장폐지 · 거래 중단 · 갱신마다 10% 확률로 100P 복구 · 복구 실패 시 잔여 수량 10% 소각' : value.coin.description;
  $('#coin-price').textContent = number(value.price);
  $('#period-percent').textContent = value.percent === null ? '산정 불가 · 기준가 0P'
    : `${value.change > 0 ? '↑ ' : value.change < 0 ? '↓ ' : ''}${Math.abs(value.percent).toFixed(2)}%`;
  $('#period-amount').textContent = `${sign(value.change)}${number(Math.abs(value.change))} P`;
  $('#period-change').className = `price-change ${tone(value.change)}`;
  $('#period-label').textContent = PERIODS[period].label;
  $('#change-basis').textContent = `${time(value.startedAt)} KST · ${number(value.startPrice)} P 대비`
    + (value.partialRange ? ' · 기간 기록 부족으로 첫 기록부터 계산' : '');
  document.querySelectorAll('[data-period]').forEach((button) => button.setAttribute('aria-pressed', button.dataset.period === period));
  $('#period-low').textContent = `${number(value.low)} P`;
  $('#period-high').textContent = `${number(value.high)} P`;
  $('#updated-at').textContent = time(snapshot.updatedAt, true);
  $('#updated-at').setAttribute('datetime', new Date(snapshot.updatedAt).toISOString());
  drawChart(value);
  if (focusedCoin) $(`[data-coin="${focusedCoin}"]`)?.focus({ preventScroll: true });
}

function renderStatus() {
  const status = marketStatus(data, Date.now() + offset);
  const element = $('#market-status');
  element.dataset.state = status;
  element.textContent = networkFailed ? '연결 확인 중' : status === 'open' ? '시장 개장' : status === 'closed' ? '시장 휴장' : '첫 개장 대기';
  if (networkFailed) $('#next-update').textContent = '마지막 수신 데이터를 표시합니다.';
  else if (status === 'open') {
    const seconds = Math.ceil((data.snapshot.updatedAt + data.snapshot.intervalMs - (Date.now() + offset)) / 1000);
    $('#next-update').textContent = seconds > 0 ? `다음 가격까지 ${Math.floor(seconds / 60)}분 ${String(seconds % 60).padStart(2, '0')}초` : '다음 시세 수신 대기';
  } else $('#next-update').textContent = status === 'closed' ? '다음 개장까지 마지막 시세를 유지합니다.' : '봇의 첫 시세를 기다립니다.';
  const notice = $('#notice');
  notice.hidden = !data?.demo && status !== 'closed';
  notice.textContent = data?.demo ? '미리보기 · 예시 가격입니다. 실제 봇 시세와 연결되지 않았습니다.' : '지금은 시장이 쉬고 있어요. 봇이 돌아오면 마지막 가격에서 다시 시작합니다.';
  $('#sync-info').textContent = data?.lastSeenAt ? `봇 신호 ${time(data.lastSeenAt)} KST · 시세 5분 간격` : '가격은 봇이 운영하는 동안 5분마다 바뀝니다.';
}

async function refresh() {
  if (inFlight) return;
  inFlight = true;
  document.querySelectorAll('[data-refresh]').forEach((button) => { button.disabled = true; });
  try {
    const query = new URLSearchParams(location.search);
    const mode = query.get('preview');
    const response = await fetch(`/api/market${mode ? `?preview=${encodeURIComponent(mode)}` : ''}`, { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error('fetch');
    const next = await response.json();
    if (!next || !Number.isSafeInteger(next.serverTime) || (next.snapshot !== null && !validSnapshot(next.snapshot))
      || !['waiting', 'open', 'closed'].includes(next.status)
      || (next.snapshot && !Number.isSafeInteger(next.lastSeenAt))) throw new Error('data');
    offset = next.serverTime - Date.now();
    const snapshotRevision = JSON.stringify(next.snapshot);
    const changed = snapshotRevision !== renderedSnapshot;
    data = next; networkFailed = false;
    $('#connection-error').hidden = true;
    // Keep the comparison anchored to the same records while a pointer is held.
    if (changed && !rangeDrag) { render(); renderedSnapshot = snapshotRevision; }
    $('#loading').hidden = true;
  } catch {
    networkFailed = true;
    $('#loading').hidden = true;
    const error = $('#connection-error'); error.hidden = false;
    error.textContent = data?.snapshot ? '시세 서버에 연결하지 못했습니다. 마지막 수신 가격을 표시하며 잠시 후 다시 확인합니다.' : '시세를 불러오지 못했습니다. 잠시 후 새로고침해 주세요.';
  } finally {
    inFlight = false;
    document.querySelectorAll('[data-refresh]').forEach((button) => { button.disabled = false; });
    renderStatus();
    clearTimeout(timer);
    // Only visible tabs poll; the one-second countdown makes no network requests.
    if (!document.hidden) timer = setTimeout(refresh, 60_000);
  }
}

document.querySelectorAll('[data-period]').forEach((button) => button.addEventListener('click', () => { period = button.dataset.period; render(); }));
document.querySelectorAll('[data-refresh]').forEach((button) => button.addEventListener('click', refresh));
const chart = $('#price-chart');
chart.addEventListener('pointermove', inspectPointer);
chart.addEventListener('pointerdown', startRange);
chart.addEventListener('pointerup', (event) => finishRange(event));
chart.addEventListener('pointerleave', (event) => { if (!rangeDrag && event.pointerType !== 'touch') { clearRange(); hideInspection(); } });
chart.addEventListener('pointercancel', (event) => finishRange(event, true));
chart.addEventListener('lostpointercapture', (event) => finishRange(event, true));
chart.addEventListener('focus', () => { if (currentQuote && inspectedIndex < 0 && !rangeDrag) inspect(currentQuote.points.length - 1); });
chart.addEventListener('blur', () => { clearRange(); hideInspection(); });
chart.addEventListener('keydown', (event) => {
  if (!currentQuote) return;
  const last = currentQuote.points.length - 1;
  const index = inspectedIndex < 0 ? last : inspectedIndex;
  const next = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: last }[event.key];
  if (event.key === 'Escape') { clearRange(); hideInspection(); event.preventDefault(); }
  else if (next !== undefined) {
    if (rangeDrag) return;
    const endpoint = Math.max(0, Math.min(last, next));
    if (event.shiftKey) { keyboardAnchor ??= index; inspectRange(keyboardAnchor, endpoint); }
    else { keyboardAnchor = null; hideRange(); inspect(endpoint); }
    event.preventDefault();
  }
});
chart.addEventListener('keyup', (event) => {
  if (event.key === 'Shift' && keyboardAnchor !== null) { keyboardAnchor = null; hideRange(); inspect(inspectedIndex); }
});
document.addEventListener('visibilitychange', () => { clearTimeout(timer); if (document.hidden) { clearRange(); hideInspection(); } else void refresh(); });
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => { if (currentQuote) drawChart(currentQuote); }).observe($('#price-chart'));
}
setInterval(() => { if (!document.hidden) renderStatus(); }, 1_000);
void refresh();
