const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const flush = () => new Promise(setImmediate);
async function page(mode) {
  const weapons = await import('../web/weapons.mjs');
  const { demoWeapons } = await import('../scripts/weapons-demo.mjs');
  const { window } = parseHTML(fs.readFileSync(path.resolve(__dirname, '../web/index.html'), 'utf8'));
  const { document } = window;
  // linkedom's select exposes a getter only; browsers expose a writable value.
  const select = document.querySelector('#guild'); let selected = '';
  Object.defineProperty(select, 'value', { get: () => selected, set: value => { selected = value; } });
  let data = demoWeapons(mode), failure = mode === 'error', requests = 0, hidden = false;
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  let tick;
  const source = fs.readFileSync(path.resolve(__dirname, '../web/app.mjs'), 'utf8').replace(/^import .*?from '\.\/weapons\.mjs';/m, 'const { validSnapshot, syncStatus, tier } = weapons;');
  vm.runInNewContext(source, { document, location: { hostname: 'example.com' }, weapons, Intl, AbortSignal,
    setInterval(fn) { tick = fn; }, async fetch() { requests++; return { ok: !failure, json: async () => structuredClone(data) }; } });
  await flush();
  return { document, setData: value => { data = value; }, setFailure: value => { failure = value; }, get requests() { return requests; },
    async click(selector) { document.querySelector(selector).dispatchEvent(new window.Event('click')); await flush(); },
    async search(value) { const input = document.querySelector('#search'); input.value = value; input.dispatchEvent(new window.Event('input')); await flush(); },
    async guild(key) { select.value = key; select.dispatchEvent(new window.Event('change')); await flush(); },
    async visibility(value) { hidden = value; document.dispatchEvent(new window.Event('visibilitychange')); await flush(); },
    async tick() { tick(); await flush(); },
  };
}

test('armory shows rankings, zero-level members, search, stage filters, server switch and pagination', async () => {
  const view = await page('open'), $ = s => view.document.querySelector(s);
  assert.match($('#total').textContent, /34/); assert.match($('#highest').textContent, /20강/);
  assert.equal(view.document.querySelectorAll('.member').length, 24);
  assert.match($('#members').textContent, /앵무새의 검/);
  await view.click('#next'); assert.equal(view.document.querySelectorAll('.member').length, 10);
  assert.match($('#members').textContent, /\+0강/);
  await view.click('[data-tier="legend"]'); assert.equal(view.document.querySelectorAll('.member').length, 5);
  await view.search('없는 이름'); assert.match($('#empty').textContent, /검색 조건/);
  await view.search(''); await view.click('[data-tier="all"]');
  await view.guild('bbbbbbbbbbbbbbbb'); assert.match($('#total').textContent, /1개/); assert.match($('#members').textContent, /새로운 모험가/);
});

test('untrusted names are text, connection failures retain the last data, hidden tabs do not poll', async () => {
  const view = await page('open'); const { demoWeapons } = await import('../scripts/weapons-demo.mjs');
  const data = demoWeapons(); data.snapshot.guilds[0].members[0].name = '<img src=x onerror=alert(1)>';
  view.setData(data); await view.click('#refresh');
  assert.equal(view.document.querySelector('#members img'), null);
  assert.match(view.document.querySelector('#members').textContent, /<img/);
  const before = view.document.querySelector('#members').textContent;
  view.setFailure(true); await view.click('#refresh');
  assert.equal(view.document.querySelector('#members').textContent, before);
  assert.match(view.document.querySelector('#error').textContent, /마지막/);
  await view.visibility(true); const requests = view.requests; await view.tick(); assert.equal(view.requests, requests);
  view.setFailure(false); await view.visibility(false); assert.equal(view.requests, requests + 1);
});

test('waiting, offline and initial API failure are explained without invented data', async () => {
  const empty = await page('empty'); assert.match(empty.document.querySelector('#empty').textContent, /아직 무기 현황/);
  const offline = await page('closed'); assert.match(offline.document.querySelector('#sync-status').textContent, /마지막 기록/);
  assert.equal(offline.document.querySelector('#notice').hidden, false);
  assert.match(offline.document.querySelector('h1').textContent, /무기 강화 서비스 종료/);
  assert.match(offline.document.querySelector('#guide').textContent, /포인트 환불 안내/);
  const error = await page('error'); assert.match(error.document.querySelector('#error').textContent, /불러오지 못/);
  assert.equal(error.document.querySelectorAll('.member').length, 0);
});
