const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const { EconomyStore } = require('../src/economy-store');
const { STOCK_COMMANDS } = require('../src/stock-ui');
const { STOCK_RULES } = require('../src/stock-market');
const { renderStockChart } = require('../src/stock-chart');
const { createHarness } = require('../test-support/bot-harness');

const clock = new Date('2026-10-16T03:00:00Z');
function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-stock-ui-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  return { store, filePath, ...createHarness({ economyStore: store, now: () => clock, ...options }) };
}
function assertPrivate(interaction) {
  assert.ok(interaction.deliveries.length > 0);
  assert.ok(interaction.deliveries.every(({ ephemeral }) => ephemeral));
  assert.equal(interaction.deferrals[0].flags, MessageFlags.Ephemeral);
}

test('coin commands register optional market overview and exact decimal quantity input', () => {
  assert.deepEqual(STOCK_COMMANDS.map((command) => command.name), ['코인시세', '매수', '매도', '내코인']);
  for (const command of STOCK_COMMANDS.map((item) => item.toJSON())) {
    assert.equal(command.dm_permission, false);
    assert.equal(command.default_member_permissions, null);
    if (command.name === '내코인') continue;
    assert.equal(command.options[0].required, command.name !== '코인시세');
    assert.deepEqual(command.options[0].choices.map((choice) => choice.value),
      command.name === '코인시세' ? ['all', 'parrot', 'hamster', 'mung'] : ['parrot', 'hamster', 'mung']);
    if (command.name === '코인시세') {
      assert.deepEqual(command.options[1].choices.map((choice) => choice.value), ['1h', '24h', '7d']);
    } else {
      assert.equal(command.options[1].name, '수량');
      assert.equal(command.options[1].type, 3);
      assert.equal(command.options[1].max_length, 19);
    }
  }
});

test('omitting the coin or selecting all shows three prices from one snapshot without rendering charts', async (t) => {
  const harness = setup(t, { stockRender: () => assert.fail('An overview needs no image generation.') });
  harness.store.refreshStockMarket(clock);
  const snapshot = fs.readFileSync(harness.filePath, 'utf8');
  for (const stockId of [null, 'all']) {
    const interaction = harness.createInteraction('코인시세', { stockId, period: '7d' });
    await harness.interact(interaction);
    const published = interaction.deliveries.at(-1);
    assert.equal(interaction.deliveries[0].ephemeral, true);
    assert.equal(published.ephemeral, false);
    const embed = published.payload.embeds[0].data;
    assert.equal(embed.title, '코인 전체 시세 · 최근 7일');
    assert.ok(embed.fields.every((field) => field.value.includes('0~30% 랜덤')));
    assert.deepEqual(embed.fields.map((field) => field.name), ['앵무새 짹짹코인', '햄스터 볼따구코인', '뭉뭉코인']);
    for (const [index, price] of [100, 200, 300].entries()) assert.match(embed.fields[index].value, new RegExp(`현재가 \\*\\*${price}P`));
    assert.equal(published.payload.files, undefined);
    assert.equal(interaction.replyDeleted, true);
    assert.equal(fs.readFileSync(harness.filePath, 'utf8'), snapshot);
  }
});

test('the market overview stays readable without embeds and invalid overview periods remain private', async (t) => {
  const harness = setup(t);
  const text = harness.createInteraction('코인시세', { stockId: null });
  text.appPermissions = { has() { return false; } };
  await harness.interact(text);
  const published = text.deliveries.at(-1);
  assert.equal(published.ephemeral, false);
  assert.match(published.payload.content, /앵무새 짹짹코인/);
  assert.match(published.payload.content, /햄스터 볼따구코인/);
  assert.match(published.payload.content, /뭉뭉코인/);
  assert.ok(published.payload.content.length < 2000);
  const invalid = harness.createInteraction('코인시세', { stockId: 'all', period: 'bad' });
  await harness.interact(invalid);
  assertPrivate(invalid);
  assert.match(invalid.replies.at(-1).content, /기간/);
});

test('buy, sell and portfolio commands use real points privately and show stock details in point history', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', clock);
  const buy = harness.createInteraction('매수', { stockId: 'hamster', quantity: 2 });
  await harness.interact(buy);
  assertPrivate(buy);
  assert.match(buy.replies.at(-1).content, /매수 완료.*햄스터 볼따구코인/);
  assert.match(buy.replies.at(-1).content, /200P × 2개 = 400P/);
  const portfolio = harness.createInteraction('내코인');
  await harness.interact(portfolio);
  assertPrivate(portfolio);
  assert.match(portfolio.replies.at(-1).content, /총자산: \*\*1,000P/);
  assert.match(portfolio.replies.at(-1).content, /평균 매수가 200P/);
  const sell = harness.createInteraction('매도', { stockId: 'hamster', quantity: 1 });
  await harness.interact(sell);
  assertPrivate(sell);
  assert.match(sell.replies.at(-1).content, /매도 완료/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 800);
  const points = harness.createInteraction('포인트');
  await harness.interact(points);
  assert.match(points.replies.at(-1).content, /코인 매수.*햄스터 볼따구코인 2개 × 200P/);
  assert.match(points.replies.at(-1).content, /코인 매도.*햄스터 볼따구코인 1개 × 200P/);
  assert.equal(harness.calls.errors.length, 0);
});

test('existing stock holdings and receipts display as coins without resetting or rewriting saved data', async (t) => {
  const { filePath } = setup(t);
  const legacy = { version: 1, guilds: { guild: { prizes: {}, users: { member: {
    balance: 800, attendanceDay: null, attendanceCount: 0, timeoutDay: null, timeoutRewards: 0, shields: 0,
    stocks: { parrot: { quantity: 2, cost: 200 } },
    receipts: [{ id: 'old-stock-purchase', type: 'stock-buy', delta: -200, balance: 800,
      at: clock.toISOString(), stockId: 'parrot', quantity: 2, price: 100 }],
  } } } }, stockMarket: { updatedAt: clock.getTime(), history: [{ at: clock.getTime(), prices: [100, 200, 300] }] } };
  const content = JSON.stringify(legacy);
  fs.writeFileSync(filePath, content);
  const store = new EconomyStore(filePath);
  const harness = createHarness({ economyStore: store, now: () => clock });
  const portfolio = harness.createInteraction('내코인');
  const history = harness.createInteraction('포인트');
  await harness.interact(portfolio);
  await harness.interact(history);
  assertPrivate(portfolio);
  assert.match(portfolio.replies.at(-1).content, /앵무새 짹짹코인 · 2개/);
  assert.match(portfolio.replies.at(-1).content, /총자산: \*\*1,000P/);
  assert.match(history.replies.at(-1).content, /코인 매수.*앵무새 짹짹코인 2개 × 100P/);
  assert.deepEqual(store.data, legacy);
  assert.equal(fs.readFileSync(filePath, 'utf8'), content);
});

test('quote publishes a PNG chart with current price, defaults to 24 hours and reuses its cached render', async (t) => {
  const harness = setup(t);
  const quote = harness.createInteraction('코인시세');
  await harness.interact(quote);
  assert.equal(quote.deliveries[0].ephemeral, true);
  const published = quote.deliveries.at(-1);
  assert.equal(published.ephemeral, false);
  assert.equal(published.payload.files[0].name, 'coin-parrot-24h.png');
  assert.equal(published.payload.files[0].attachment.readUInt32BE(0), 0x89504e47);
  assert.match(published.payload.files[0].description, /현재 100P/);
  assert.match(published.payload.embeds[0].data.description, /다음 갱신/);
  assert.equal(quote.replyDeleted, true);
  const data = harness.store.getStockQuote('parrot', '24h', clock);
  const cached = await renderStockChart(data);
  assert.equal(cached, published.payload.files[0].attachment);
  assert.equal(cached.readUInt32BE(16), 1000);
  assert.equal(cached.readUInt32BE(20), 620);
  assert.equal(harness.calls.errors.length, 0);
});

test('charts fall back to public text on missing permissions, rendering failures and attachment upload failures', async (t) => {
  for (const failure of ['attach', 'embed', 'render', 'upload']) {
    await t.test(failure, async (subtest) => {
      const harness = setup(subtest, { stockRender: async () => {
        if (failure === 'render') throw new Error('canvas unavailable');
        if (['attach', 'embed'].includes(failure)) assert.fail('Do not render without image permissions.');
        return Buffer.from('test image');
      } });
      const interaction = harness.createInteraction('코인시세', { stockId: 'mung', period: '7d' });
      interaction.appPermissions = { has(permission) {
        return !((failure === 'attach' && permission === PermissionFlagsBits.AttachFiles)
          || (failure === 'embed' && permission === PermissionFlagsBits.EmbedLinks));
      } };
      const followUp = interaction.followUp.bind(interaction);
      interaction.followUp = async (payload) => {
        if (failure === 'upload' && payload.files?.length) throw new Error('upload failed');
        return followUp(payload);
      };
      await harness.interact(interaction);
      const published = interaction.deliveries.at(-1);
      assert.equal(published.ephemeral, false);
      const content = published.payload.content ?? published.payload.embeds[0].data.description;
      assert.match(content, /현재 가격: \*\*300P/);
      assert.equal(published.payload.files.length, 0);
    });
  }
});

test('DM, bad options, insufficient points or shares and unexpected failures stay private', async (t) => {
  const harness = setup(t);
  for (const [command, options, pattern] of [
    ['매수', {}, /부족/], ['매도', {}, /부족/], ['매수', { quantity: 0 }, /0.01/],
    ['매수', { stockId: 'unknown' }, /종목/], ['코인시세', { period: 'bad' }, /기간/],
  ]) {
    const interaction = harness.createInteraction(command, options);
    await harness.interact(interaction);
    assertPrivate(interaction);
    assert.match(interaction.replies.at(-1).content, pattern);
  }
  const dm = harness.createInteraction('내코인');
  dm.guild = null;
  await harness.interact(dm);
  assertPrivate(dm);
  assert.match(dm.replies.at(-1).content, /서버에서만/);
  harness.store.refreshStockMarket = () => { throw new Error('disk full'); };
  const broken = harness.createInteraction('내코인');
  await harness.interact(broken);
  assertPrivate(broken);
  assert.match(broken.replies.at(-1).content, /오류/);
});

test('simultaneous buy and transfer cannot double-spend points; repeated sales cannot create points', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'set', 100, 'owner', 'seed', clock);
  const buy = harness.createInteraction('매수');
  const transfer = harness.createInteraction('포인트전달', { targetUserId: 'other', amount: 100 });
  await Promise.all([harness.interact(buy), harness.interact(transfer)]);
  const wallet = harness.store.getWallet('guild', 'member');
  const shares = wallet.stocks?.parrot?.quantity ?? 0;
  assert.equal(wallet.balance + shares * 100 + harness.store.getWallet('guild', 'other').balance, 100);
  assert.equal(shares, 1);
  const sell = harness.createInteraction('매도');
  const duplicate = harness.createInteraction('매도');
  duplicate.id = sell.id;
  await Promise.all([harness.interact(sell), harness.interact(duplicate)]);
  assert.match(duplicate.replies.at(-1).content, /이미 처리/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
  assert.equal(harness.store.getWallet('guild', 'member').stocks.parrot, undefined);
});

test('trade executes at the price when its wallet lock is acquired, without stale quote prices', async (t) => {
  let current = clock;
  const harness = setup(t, { now: () => current });
  harness.store.adjustPoints('guild', 'member', 'set', 500, 'owner', 'seed', clock);
  harness.store.refreshStockMarket(clock);
  current = new Date(clock.getTime() + STOCK_RULES.intervalMs);
  harness.store.refreshStockMarket(current, (max) => max === 2 ? 1 : 300);
  const buy = harness.createInteraction('매수');
  await harness.interact(buy);
  assert.match(buy.replies.at(-1).content, /103P × 1개/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 397);
});
