const path = require('node:path');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');
const { weaponSalePrice } = require('./weapon-rules');

GlobalFonts.registerFromPath(path.resolve(__dirname, '..', 'assets', 'fonts', 'NotoSansKR.ttf'), 'Timeout Sans');

const COLORS = {
  background: '#181B24', surface: '#222633', line: '#34394B',
  text: '#F4F5FA', muted: '#B5BDD0', accent: '#5865F2',
  selected: '#2B3152', gold: '#F3CF78', silver: '#CDD7EA', bronze: '#DBA88B',
};
const avatarCache = new Map();
const AVATAR_CACHE_LIMIT = 128;
const number = (value) => value.toLocaleString('ko-KR');

function cleanText(value) {
  return String(value ?? '').replace(/[\r\n\t\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
}

function text(ctx, value, x, y, size = 24, color = COLORS.text, weight = 400, maxWidth = 800, align = 'left') {
  ctx.font = `${weight} ${size}px "Timeout Sans"`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  let label = cleanText(value);
  if (ctx.measureText(label).width > maxWidth) {
    const characters = Array.from(label);
    while (characters.length && ctx.measureText(`${characters.join('')}…`).width > maxWidth) characters.pop();
    label = `${characters.join('')}…`;
  }
  ctx.fillText(label, x, y);
}

function box(ctx, x, y, width, height, color, radius = 12) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fill();
}

function fitNumber(ctx, value, x, y, size, maxWidth, color = COLORS.text, align = 'left') {
  let fittedSize = size;
  do {
    ctx.font = `700 ${fittedSize}px "Timeout Sans"`;
    if (ctx.measureText(value).width <= maxWidth) break;
    fittedSize -= 1;
  } while (fittedSize > 14);
  text(ctx, value, x, y, fittedSize, color, 700, maxWidth, align);
}

async function fetchAvatar(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(parsed.hostname)) return null;
    const cached = avatarCache.get(url);
    if (cached && cached.expiresAt > Date.now()) return cached.image;

    const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('image/')) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error('Avatar exceeds the image size limit.');
      chunks.push(chunk);
    }
    const image = await loadImage(Buffer.concat(chunks));
    if (avatarCache.size >= AVATAR_CACHE_LIMIT) avatarCache.delete(avatarCache.keys().next().value);
    avatarCache.set(url, { image, expiresAt: Date.now() + 60 * 60 * 1000 });
    return image;
  } catch {
    return null;
  }
}

function drawAvatar(ctx, profile, image, x, y, diameter) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x + diameter / 2, y + diameter / 2, diameter / 2, 0, Math.PI * 2);
  ctx.clip();
  if (image) {
    const side = Math.min(image.width, image.height);
    ctx.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, x, y, diameter, diameter);
  } else {
    ctx.fillStyle = COLORS.accent;
    ctx.fillRect(x, y, diameter, diameter);
    const initial = Array.from(cleanText(profile.displayName))[0] ?? '?';
    text(ctx, initial, x + diameter / 2, y + diameter * 0.66, diameter * 0.42, '#FFFFFF', 600, diameter * 0.8, 'center');
  }
  ctx.restore();
}

function baseCanvas(height) {
  const canvas = createCanvas(960, height);
  const ctx = canvas.getContext('2d');
  box(ctx, 0, 0, 960, height, COLORS.background, 16);
  return { canvas, ctx };
}

async function renderPersonalCard({ profile, count, rank, weapon, balance = 0, weaponServiceClosed = false }) {
  const avatar = await fetchAvatar(profile.avatarURL);
  const { canvas, ctx } = baseCanvas(weapon ? 384 : 288);
  drawAvatar(ctx, profile, avatar, 40, 56, 176);
  ctx.strokeStyle = COLORS.accent;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(128, 144, 91, 0, Math.PI * 2);
  ctx.stroke();
  text(ctx, profile.displayName, 264, 96, 42, COLORS.text, 700, 648);

  const metrics = [
    ['타임아웃', `${number(count)}회`, COLORS.text],
    ['순위', rank ? `#${number(rank)}` : '순위 없음', COLORS.text],
  ];
  for (const [index, [label, value, color]] of metrics.entries()) {
    const x = 264 + index * 336;
    text(ctx, label, x, 159, 24, COLORS.muted, 500, 300);
    fitNumber(ctx, value, x, 220, 56, 300, color);
  }
  if (weapon) {
    text(ctx, `앵무새의 검 +${weapon.level}강`, 40, 302, 36, COLORS.accent, 700, 880);
    const detail = weaponServiceClosed ? '강화 종료 기록'
      : weapon.level ? `판매가 ${number(weaponSalePrice(weapon.level))}P` : '0강은 판매 불가';
    text(ctx, detail, 920, 302, 24, COLORS.muted, 500, 460, 'right');
    text(ctx, `포인트 ${number(balance)}P`, 40, 350, 24, COLORS.text, 500, 880);
  }
  return canvas.encode('png');
}

async function renderLeaderboardCard({ entries, total, page, pageCount, metric = 'timeout' }) {
  const isPoints = metric === 'points';
  const avatars = await Promise.all(entries.map((entry) => fetchAvatar(entry.profile.avatarURL)));
  const rowHeight = 76;
  const rowGap = 12;
  const rowsHeight = Math.max(2 * rowHeight,
    entries.length * rowHeight + Math.max(0, entries.length - 1) * rowGap);
  const height = 108 + rowsHeight + 24;
  const { canvas, ctx } = baseCanvas(height);
  text(ctx, isPoints ? '포인트 랭킹' : '타임아웃 리더보드', 40, 66, 36, COLORS.text, 700, 470);
  const pointTotal = String(total).length > 12
    ? `약 ${new Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 }).format(total)}`
    : number(total);
  if (isPoints) {
    fitNumber(ctx, `총 ${pointTotal}P`, 790, 66, 26, 280, COLORS.muted, 'right');
    fitNumber(ctx, `${page}/${pageCount}`, 920, 66, 26, 100, COLORS.muted, 'right');
  } else {
    fitNumber(ctx, `누적 ${number(total)}회 · ${page}/${pageCount}`, 920, 66, 26, 370, COLORS.muted, 'right');
  }

  for (const [index, entry] of entries.entries()) {
    const y = 108 + index * (rowHeight + rowGap);
    const rankColor = [COLORS.gold, COLORS.silver, COLORS.bronze][entry.rank - 1] ?? COLORS.muted;
    fitNumber(ctx, entry.rank <= 3 ? `${entry.rank}위` : `#${entry.rank}`, 84, y + 47, 30, 80, rankColor, 'center');
    drawAvatar(ctx, entry.profile, avatars[index], 140, y + 5, 60);
    text(ctx, entry.profile.displayName, 224, y + 47, 30, COLORS.text, 600, 470);
    fitNumber(ctx, isPoints ? `${number(entry.balance)}P` : `${number(entry.count)}회`, 904, y + 47, 32, 194, COLORS.text, 'right');
  }
  if (!entries.length) {
    text(ctx, isPoints ? '아직 포인트 기록이 없습니다.' : '아직 타임아웃 기록이 없습니다.', 480, 198, 30, COLORS.text, 600, 820, 'center');
  }
  return canvas.encode('png');
}

module.exports = { renderPersonalCard, renderLeaderboardCard, fetchAvatar, cleanText, COLORS };
