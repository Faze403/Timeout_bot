const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EconomyStore } = require('../src/economy-store');
const { STOCK_RULES } = require('../src/stock-market');
const { positionUnits } = require('../src/coin-amounts');
const { createHarness } = require('../test-support/bot-harness');

const start = new Date('2026-10-16T03:00:00Z');
const clock = new Date(start.getTime() + STOCK_RULES.intervalMs);
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-fractional-coins-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'seed', start);
  store.refreshStockMarket(start);
  store.refreshStockMarket(clock, (max) => max === 2 ? 1 : 300);
  return { store, filePath };
}

test('fractional buys round up, sales round down and split sales allocate every remaining point of cost across restart', (t) => {
  const { store, filePath } = setup(t);
  const buy = store.tradeStock('guild', 'member', 'buy', 'parrot', '0.29', 'buy', clock);
  assert.equal(buy.grossHundredths, '2987');
  assert.equal(buy.amount, 30);
  assert.equal(buy.balance, 970);
  assert.deepEqual(store.getWallet('guild', 'member').stocks.parrot, { units: '29', cost: 30 });
  const portfolio = store.getStockPortfolio('guild', 'member');
  assert.equal(portfolio.value, 29n);
  assert.equal(portfolio.profit, -1n);
  assert.equal(portfolio.totalAssets, 999n);
  const restarted = new EconomyStore(filePath);
  const partial = restarted.tradeStock('guild', 'member', 'sell', 'parrot', '0.11', 'partial', clock);
  assert.equal(partial.amount, 11);
  assert.equal(partial.costBasis, 11);
  assert.equal(partial.holdingUnits, '18');
  const full = restarted.tradeStock('guild', 'member', 'sell', 'parrot', '0.18', 'full', clock);
  assert.equal(full.amount, 18);
  assert.equal(full.costBasis, 19);
  assert.equal(full.balance, 999);
  assert.equal(full.holdingUnits, '0');
  assert.deepEqual(restarted.getWallet('guild', 'member').stocks, {});
  const receipts = new EconomyStore(filePath).getWallet('guild', 'member').receipts;
  assert.ok(receipts.every((receipt) => Number.isSafeInteger(receipt.delta) && Number.isSafeInteger(receipt.balance)));
});

test('whole and fractional holdings combine and return to the legacy whole format without losing cost', (t) => {
  const { store, filePath } = setup(t);
  store.tradeStock('guild', 'member', 'buy', 'parrot', 1, 'whole', clock);
  store.tradeStock('guild', 'member', 'buy', 'parrot', '0.25', 'fraction', clock);
  assert.deepEqual(store.getWallet('guild', 'member').stocks.parrot, { units: '125', cost: 129 });
  const restarted = new EconomyStore(filePath);
  const sell = restarted.tradeStock('guild', 'member', 'sell', 'parrot', '0.25', 'sell', clock);
  assert.equal(sell.costBasis, 25);
  assert.deepEqual(restarted.getWallet('guild', 'member').stocks.parrot, { quantity: 1, cost: 104 });
});

test('repeating fractional round trips or splitting orders never creates points through rounding', (t) => {
  const { store } = setup(t);
  for (let index = 0; index < 25; index += 1) {
    store.tradeStock('guild', 'member', 'buy', 'parrot', '0.01', `buy-${index}`, clock);
    store.tradeStock('guild', 'member', 'sell', 'parrot', '0.01', `sell-${index}`, clock);
  }
  assert.equal(store.getWallet('guild', 'member').balance, 975);
  assert.deepEqual(store.getWallet('guild', 'member').stocks, {});
  store.tradeStock('guild', 'member', 'buy', 'parrot', '0.10', 'split-buy', clock);
  for (let index = 0; index < 10; index += 1) store.tradeStock('guild', 'member', 'sell', 'parrot', '0.01', `split-${index}`, clock);
  assert.equal(store.getWallet('guild', 'member').balance, 974);
});

test('invalid precision, unsafe quantities and duplicate fractional requests leave memory and disk unchanged', (t) => {
  const { store, filePath } = setup(t);
  store.tradeStock('guild', 'member', 'buy', 'parrot', '0.29', 'buy', clock);
  const before = fs.readFileSync(filePath, 'utf8');
  const snapshot = structuredClone(store.data);
  for (const quantity of ['0', '0.001', '1.234', '-0.1', '1e3', 'NaN', 'Infinity', '1,000.25',
    '9007199254740991.01', 0.1 + 0.2, {}, null]) {
    assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'parrot', quantity, 'bad', clock), /0.01/);
  }
  assert.throws(() => store.tradeStock('guild', 'member', 'sell', 'parrot', '0.30', 'short', clock), /부족/);
  assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'parrot', '0.29', 'buy', clock), /이미 처리/);
  assert.deepEqual(store.data, snapshot);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
});

test('quantities beyond Number decimal precision remain exact through text input, storage and partial sale', (t) => {
  const { store, filePath } = setup(t);
  store.adjustPoints('guild', 'member', 'set', Number.MAX_SAFE_INTEGER, 'owner', 'full', clock);
  const buy = store.tradeStock('guild', 'member', 'buy', 'parrot', '70368744177664.01', 'large', clock);
  assert.equal(buy.quantityUnits, '7036874417766401');
  assert.equal(positionUnits(store.getWallet('guild', 'member').stocks.parrot), 7036874417766401n);
  const restarted = new EconomyStore(filePath);
  const sale = restarted.tradeStock('guild', 'member', 'sell', 'parrot', '0.01', 'cent', clock);
  assert.equal(sale.holdingUnits, '7036874417766400');
  assert.equal(restarted.getWallet('guild', 'member').stocks.parrot.quantity, 70368744177664);
});

test('large legacy holdings can be sold fractionally even when scaled units exceed the safe integer range', (t) => {
  const { store, filePath } = setup(t);
  const data = structuredClone(store.data);
  data.guilds.guild.users.member.stocks = { parrot: { quantity: 900719925474099, cost: 9007199254740990 } };
  store.save(data);
  const restarted = new EconomyStore(filePath);
  const sale = restarted.tradeStock('guild', 'member', 'sell', 'parrot', '0.01', 'sell', clock);
  assert.equal(sale.holdingUnits, '90071992547409899');
  assert.equal(positionUnits(new EconomyStore(filePath).getWallet('guild', 'member').stocks.parrot), 90071992547409899n);
});

test('a sale below 1P is rejected without losing dust or changing its receipt history', (t) => {
  const { store, filePath } = setup(t);
  const data = structuredClone(store.data);
  data.stockMarket.history.at(-1).prices[0] = 10;
  store.save(data);
  store.tradeStock('guild', 'member', 'buy', 'parrot', '0.01', 'dust', clock);
  const before = fs.readFileSync(filePath, 'utf8');
  assert.throws(() => store.tradeStock('guild', 'member', 'sell', 'parrot', '0.01', 'too-small', clock), /1P 미만/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  assert.equal(positionUnits(store.getWallet('guild', 'member').stocks.parrot), 1n);
});

test('a failed fractional trade saves neither currency nor quantity changes and malformed unit data is rejected', (t) => {
  const { store, filePath } = setup(t);
  store.tradeStock('guild', 'member', 'buy', 'parrot', '0.29', 'buy', clock);
  const snapshot = structuredClone(store.data);
  const before = fs.readFileSync(filePath, 'utf8');
  fs.mkdirSync(`${filePath}.tmp`);
  assert.throws(() => store.tradeStock('guild', 'member', 'buy', 'parrot', '0.01', 'buy-failed', clock));
  assert.throws(() => store.tradeStock('guild', 'member', 'sell', 'parrot', '0.01', 'sell-failed', clock));
  assert.deepEqual(store.data, snapshot);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  for (const units of ['0', '-1', '1.1', '01', '999999999999999999999999', 29]) {
    const invalid = structuredClone(snapshot);
    invalid.guilds.guild.users.member.stocks.parrot.units = units;
    const content = JSON.stringify(invalid);
    fs.writeFileSync(filePath, content);
    assert.throws(() => new EconomyStore(filePath), /not been overwritten/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
  }
});

test('fractional command receipts show theoretical amounts, rounded settlement and exact holdings while balances stay integer', async (t) => {
  const { store } = setup(t);
  const harness = createHarness({ economyStore: store, now: () => clock });
  const buy = harness.createInteraction('매수', { quantity: '0.5' });
  await harness.interact(buy);
  assert.match(buy.replies.at(-1).content, /103P × 0.5개 = 51.5P/);
  assert.match(buy.replies.at(-1).content, /정산: \*\*52P\*\* \(1P 미만 올림\)/);
  assert.match(buy.replies.at(-1).content, /남은 포인트: \*\*948P/);
  assert.ok(buy.deliveries.every((delivery) => delivery.ephemeral));
  const portfolio = harness.createInteraction('내코인');
  await harness.interact(portfolio);
  assert.match(portfolio.replies.at(-1).content, /앵무새 짹짹코인 · 0.5개/);
  assert.match(portfolio.replies.at(-1).content, /총자산: \*\*999P/);
  const history = harness.createInteraction('포인트');
  await harness.interact(history);
  assert.match(history.replies.at(-1).content, /코인 매수 -52P.*0.5개 × 103P/);
  const sell = harness.createInteraction('매도', { quantity: '0.5' });
  await harness.interact(sell);
  assert.match(sell.replies.at(-1).content, /정산: \*\*51P\*\* \(1P 미만 버림\)/);
  assert.equal(store.getWallet('guild', 'member').balance, 999);
});
