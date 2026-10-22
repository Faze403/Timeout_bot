const path = require('node:path');
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');
const { PERIODS, STOCK_RULES } = require('./stock-market');

GlobalFonts.registerFromPath(path.resolve(__dirname, '..', 'assets', 'fonts', 'NotoSansKR.ttf'), 'Stock Sans');
const number = (value) => value.toLocaleString('ko-KR');
const cache = new Map();
const timeLabel = (at, days = false) => new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', ...(days ? { month: '2-digit', day: '2-digit' } : {}),
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(at));

async function renderStockChart(quote) {
  const key = `${quote.stock.id}:${quote.period}:${quote.updatedAt}:${quote.startedAt}`;
  if (cache.has(key)) return cache.get(key);
  const canvas = createCanvas(1000, 620);
  const ctx = canvas.getContext('2d');
  const write = (value, x, y, size = 20, color = '#F4F5FA', weight = 400, align = 'left') => {
    ctx.font = `${weight} ${size}px "Stock Sans"`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(value, x, y);
  };
  ctx.fillStyle = '#181B24';
  ctx.fillRect(0, 0, 1000, 620);
  ctx.fillStyle = quote.stock.color;
  ctx.fillRect(36, 36, 5, 35);
  write(quote.stock.name, 56, 63, 28, '#F4F5FA', 700);
  write(quote.label, 960, 61, 20, '#B5BDD0', 400, 'right');
  write(quote.stock.description, 36, 92, 17, '#B5BDD0');
  write(`${number(quote.price)} P${quote.delisted ? ' · 상장폐지' : ''}`, 36, 148, 48, '#F4F5FA', 700);
  const changeColor = quote.change > 0 ? '#FF9894' : quote.change < 0 ? '#89B8FF' : '#B5BDD0';
  const signed = quote.change > 0 ? '+' : '';
  const percent = quote.changePercent === null ? '산정 불가 · 기준가 0P' : `${signed}${quote.changePercent.toFixed(2)}%`;
  write(`${signed}${number(quote.change)}P (${percent})`, 36, 185, 23, changeColor, 700);
  write(quote.partialRange ? '기간 기록 부족 · 첫 기록 대비' : '표시 기간의 첫 기록 대비', 960, 185, 17, '#B5BDD0', 400, 'right');
  const left = 112;
  const right = 960;
  const top = 220;
  const bottom = 454;
  const padding = Math.max(2, (quote.high - quote.low) * 0.15);
  const min = Math.max(0, quote.low - padding);
  const max = quote.high + padding;
  const firstAt = quote.points.length <= 1 ? quote.updatedAt - STOCK_RULES.intervalMs
    : Math.max(quote.endAt - PERIODS[quote.period].durationMs, quote.startedAt);
  const lastAt = Math.max(firstAt + STOCK_RULES.intervalMs, quote.updatedAt);
  const x = (at) => left + (at - firstAt) / (lastAt - firstAt) * (right - left);
  const y = (price) => bottom - (price - min) / (max - min) * (bottom - top);
  for (let index = 0; index <= 4; index += 1) {
    const price = min + (max - min) * index / 4;
    const rowY = y(price);
    ctx.strokeStyle = '#34394B';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(left, rowY); ctx.lineTo(right, rowY); ctx.stroke();
    write(number(Math.round(price)), left - 15, rowY + 6, 16, '#B5BDD0', 400, 'right');
  }
  for (let index = 0; index <= 4; index += 1) {
    const at = firstAt + (lastAt - firstAt) * index / 4;
    write(timeLabel(at, quote.period === '7d'), left + (right - left) * index / 4, 487,
      quote.period === '7d' ? 14 : 16, '#B5BDD0', 400, index === 0 ? 'left' : index === 4 ? 'right' : 'center');
  }
  // Leave an actual gap if the bot was offline. A sampled hourly segment is continuous.
  const segments = [];
  for (const point of quote.points) {
    const segment = segments.at(-1);
    if (!segment || point.at - segment.at(-1).at > PERIODS[quote.period].sampleMs * 1.5) segments.push([point]);
    else segment.push(point);
  }
  for (const segment of segments) {
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, `${quote.stock.color}3D`);
    gradient.addColorStop(1, `${quote.stock.color}00`);
    ctx.beginPath();
    ctx.moveTo(x(segment[0].at), bottom);
    for (const point of segment) ctx.lineTo(x(point.at), y(point.price));
    ctx.lineTo(x(segment.at(-1).at), bottom); ctx.closePath();
    ctx.fillStyle = gradient; ctx.fill();
    ctx.strokeStyle = quote.stock.color; ctx.lineWidth = 3;
    ctx.beginPath();
    for (const [index, point] of segment.entries()) {
      if (index === 0) ctx.moveTo(x(point.at), y(point.price));
      else ctx.lineTo(x(point.at), y(point.price));
    }
    ctx.stroke();
    const point = segment.at(-1);
    ctx.beginPath(); ctx.arc(x(point.at), y(point.price), 4, 0, Math.PI * 2);
    ctx.fillStyle = quote.stock.color; ctx.fill();
  }
  if (quote.points.length <= 1) write('첫 시세입니다. 다음 갱신부터 그래프가 쌓입니다.', 560, 333, 21, '#B5BDD0', 400, 'center');
  write(`기간 최저 ${number(quote.low)}P  ·  최고 ${number(quote.high)}P`, 36, 535, 20);
  write(`가격 기준 ${timeLabel(quote.updatedAt)} KST  ·  5분마다 갱신`, 960, 535, 17, '#B5BDD0', 400, 'right');
  write(`${quote.period === '7d' ? '시간당 마지막 가격 표시' : '5분 간격 기록 표시'}  ·  기록이 있는 구간만 표시  ·  포인트 모의 코인`, 36, 585, 17, '#B5BDD0');
  const buffer = await canvas.encode('png');
  // At most nine images (three stocks x three periods), replaced on each new quote.
  for (const old of cache.keys()) if (old.startsWith(`${quote.stock.id}:${quote.period}:`)) cache.delete(old);
  cache.set(key, buffer);
  return buffer;
}

module.exports = { renderStockChart };
