const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Events } = require('discord.js');
const { EconomyStore } = require('../src/economy-store');
const { createHarness } = require('../test-support/bot-harness');

test('removed gambling and coin commands cannot change persisted balances, holdings or market history', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-closure-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  const past = new Date('2026-10-01T00:00:00Z');
  store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', past);
  store.transact('guild', 'member', 'legacy-fixture', 'legacy', past, wallet => { wallet.stocks = { parrot: { quantity: 1, cost: 300 } }; wallet.balance -= 300; return {}; });
  const snapshot = fs.readFileSync(filePath, 'utf8');
  const harness = createHarness({ economyStore: store });
  for (const method of ['gamble', 'tradeStock', 'refreshStockMarket', 'getStockQuote', 'getStockPortfolio']) {
    store[method] = () => assert.fail(`Closed commands must not call ${method}`);
  }
  for (const command of ['도박', '코인시세', '매수', '매도', '내코인']) {
    for (let retry = 0; retry < 2; retry += 1) {
      const interaction = harness.createInteraction(command);
      interaction.options = new Proxy({}, { get() { assert.fail('Closed commands must not read order options'); } });
      await harness.interact(interaction);
      assert.match(interaction.replies.at(-1).content, /폐장/);
      assert.ok(interaction.deliveries.every(({ ephemeral }) => ephemeral));
      assert.equal(fs.readFileSync(filePath, 'utf8'), snapshot);
    }
  }
  assert.equal(harness.calls.errors.length, 0);
  const wallet = harness.createInteraction('포인트');
  await harness.interact(wallet);
  assert.match(wallet.replies.at(-1).content, /700P/);
  assert.equal(store.getWallet('guild', 'member').stocks.parrot.quantity, 1);
  assert.equal(fs.readFileSync(filePath, 'utf8'), snapshot);
});

test('ready and guild join replace commands with points and draws, without starting the market', async () => {
  const harness = createHarness();
  const registrations = [];
  const guild = { id: 'guild', commands: { async set(commands) { registrations.push(commands); } } };
  harness.handlers.get(Events.ClientReady)({ user: { tag: 'test' }, guilds: { cache: new Map([['guild', guild]]) } });
  harness.handlers.get(Events.GuildCreate)(guild);
  await new Promise(setImmediate);
  assert.equal(registrations.length, 2);
  for (const commands of registrations) {
    const names = commands.map(({ name }) => name);
    for (const name of ['도박', '코인시세', '매수', '매도', '내코인']) assert.ok(!names.includes(name));
    for (const name of ['출석', '포인트', '포인트랭킹', '포인트추가', '포인트차감', '포인트설정',
      '포인트전달', '뽑기', '뽑기확률', '경품', 'to', '내프로필', '타임아웃랭킹', '강화', '강화확률', '무기판매']) assert.ok(names.includes(name));
    assert.equal(commands.find(({ name }) => name === '뽑기').options[0].min_value, 1);
  }
  assert.equal(harness.calls.marketStarts, 0);
  assert.equal(harness.calls.errors.length, 0);
});
