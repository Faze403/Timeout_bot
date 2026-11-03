import { validSnapshot, syncStatus, tier } from './weapons.mjs';
const $ = (selector) => document.querySelector(selector);
const number = (v) => v.toLocaleString('ko-KR');
const PAGE_SIZE = 24;
let data = null, selectedGuild = '', selectedTier = 'all', page = 1, loading = false;
const tierNames = { normal: 'NORMAL', rare: 'RARE', epic: 'EPIC', legend: 'LEGENDARY' };
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function render() {
  const snapshot = data?.snapshot;
  const members = snapshot?.guilds.find((g) => g.key === selectedGuild)?.members ?? [];
  const highest = members.reduce((level, m) => Math.max(level, m.level), 0);
  $('#total').textContent = `${number(members.length)}개`;
  $('#highest').textContent = members.length ? `+${highest}강` : '—';
  $('#average').textContent = members.length ? `${(members.reduce((sum, m) => sum + m.level, 0) / members.length).toFixed(1)}강` : '—';
  $('#legend-count').textContent = `${number(members.filter((m) => m.level >= 16).length)}개`;
  const query = $('#search').value.trim().toLocaleLowerCase('ko');
  const filtered = members.filter((m) => (!query || m.name.toLocaleLowerCase('ko').includes(query)) && (selectedTier === 'all' || tier(m.level) === selectedTier)).sort((a, b) => b.level - a.level || a.name.localeCompare(b.name, 'ko') || a.key.localeCompare(b.key));
  const levels = [...new Set(members.map((m) => m.level))].sort((a, b) => b - a);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  page = Math.min(page, pages);
  $('#members').replaceChildren(...filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((member) => {
    const rarity = tier(member.level);
    const card = element('article', `member ${rarity}`);
    const top = element('div', 'member-top');
    top.append(element('span', 'tier-tag', tierNames[rarity]), element('span', 'rank', `#${levels.indexOf(member.level) + 1}`));
    const info = element('div', 'weapon-info');
    const icon = element('span', 'weapon-icon', '⚔'); icon.setAttribute('aria-hidden', 'true');
    const weapon = element('div'); weapon.append(element('p', 'weapon-name', snapshot.weaponName), element('strong', 'level', `+${member.level}강`));
    info.append(icon, weapon);
    const owner = element('div', 'owner'); owner.append(element('span', 'owner-name', member.name), element('span', 'attempts', `강화 ${number(member.attempts)}회`));
    card.append(top, info, owner); return card;
  }));
  $('#result-count').textContent = `${number(filtered.length)}개`;
  $('#empty').hidden = filtered.length > 0;
  $('#empty').textContent = !snapshot ? '아직 무기 현황이 도착하지 않았어요. 봇이 연결되면 기본 0강 무기부터 표시됩니다.' : !members.length ? '이 서버에는 표시할 멤버가 없습니다.' : '검색 조건에 맞는 무기가 없습니다.';
  $('#pagination').hidden = pages <= 1;
  $('#page-label').textContent = `${page} / ${pages}`;
  $('#previous').disabled = page === 1; $('#next').disabled = page === pages;
  const status = data ? syncStatus(data, data.serverTime) : 'waiting';
  $('#sync-status').textContent = status === 'open' ? '실시간 동기화' : status === 'closed' ? '마지막 기록' : '첫 동기화 대기';
  $('#sync-status').className = status === 'open' ? 'online' : '';
  $('#notice').hidden = status !== 'closed';
  $('#notice').textContent = '봇과 연결이 잠시 끊겼어요. 마지막으로 저장된 무기 현황을 표시합니다.';
  $('#updated').textContent = snapshot ? `마지막 동기화 ${new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' }).format(snapshot.updatedAt)} KST · 1분마다 확인` : '1분마다 자동으로 새로 확인합니다.';
}
async function refresh() {
  if (loading) return;
  loading = true; $('#refresh').disabled = true;
  try {
    const response = await fetch('/api/weapons' + (location.hostname === '127.0.0.1' ? location.search : ''), { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error('response');
    const next = await response.json();
    if (!next || !['open', 'closed', 'waiting'].includes(next.status) || !Number.isSafeInteger(next.serverTime) || (next.snapshot !== null && (!validSnapshot(next.snapshot) || !Number.isSafeInteger(next.lastSeenAt)))) throw new Error('snapshot');
    data = next;
    if (!data.snapshot?.guilds.some((g) => g.key === selectedGuild)) selectedGuild = data.snapshot?.guilds[0]?.key ?? '';
    $('#guild').replaceChildren(...(data.snapshot?.guilds.length ? data.snapshot.guilds.map((guild) => { const option = element('option', '', guild.name); option.value = guild.key; return option; }) : [element('option', '', '서버 연결 대기')]));
    $('#guild').value = selectedGuild;
    $('#error').hidden = true;
    render();
  } catch {
    $('#error').hidden = false;
    $('#error').textContent = data ? '연결을 확인할 수 없어 마지막으로 불러온 현황을 표시합니다. 잠시 후 다시 시도해 주세요.' : '무기 현황을 불러오지 못했습니다. 새로고침으로 다시 시도해 주세요.';
    $('#sync-status').textContent = '연결 확인 필요'; $('#sync-status').className = '';
  } finally { loading = false; $('#refresh').disabled = false; $('#loading').hidden = true; }
}
$('#refresh').addEventListener('click', refresh);
$('#guild').addEventListener('change', () => { selectedGuild = $('#guild').value; page = 1; render(); });
$('#search').addEventListener('input', () => { page = 1; render(); });
document.querySelectorAll('[data-tier]').forEach((button) => button.addEventListener('click', () => { selectedTier = button.dataset.tier; page = 1; document.querySelectorAll('[data-tier]').forEach((b) => b.setAttribute('aria-pressed', String(b === button))); render(); }));
$('#previous').addEventListener('click', () => { page = Math.max(1, page - 1); render(); });
$('#next').addEventListener('click', () => { page += 1; render(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
setInterval(() => { if (!document.hidden) void refresh(); }, 60_000);
void refresh();
