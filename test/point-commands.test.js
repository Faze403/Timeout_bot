const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MessageFlags } = require('discord.js');
const { EconomyStore } = require('../src/economy-store');
const { ECONOMY_COMMANDS } = require('../src/economy-ui');
const { withMemberLock } = require('../src/economy-rules');
const { createHarness } = require('../test-support/bot-harness');

const clock = new Date('2026-10-14T04:00:00Z');
const adminCommands = ['포인트추가', '포인트차감', '포인트설정'];
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-point-commands-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  return { store, filePath, ...createHarness({ economyStore: store, now: () => clock }) };
}

function assertPrivate(interaction) {
  assert.ok(interaction.deliveries.length > 0);
  assert.ok(interaction.deliveries.every(({ ephemeral }) => ephemeral));
  for (const { payload } of interaction.deliveries) assert.deepEqual(payload.allowedMentions, { parse: [] });
}

test('all point commands register for everyone, guild-only with required targets and integer limits', () => {
  for (const name of [...adminCommands, '포인트전달']) {
    const command = ECONOMY_COMMANDS.find((item) => item.name === name).toJSON();
    assert.equal(command.dm_permission, false);
    assert.equal(command.default_member_permissions, null);
    assert.doesNotMatch(command.description, /서버장 전용/);
    assert.equal(command.options[0].name, '유저');
    assert.equal(command.options[0].required, true);
    assert.equal(command.options[1].name, '금액');
    assert.equal(command.options[1].required, true);
    assert.equal(command.options[1].min_value, name === '포인트설정' ? 0 : 1);
    assert.equal(command.options[1].max_value, Number.MAX_SAFE_INTEGER);
    if (adminCommands.includes(name)) {
      assert.equal(command.options[2].name, '사유');
      assert.equal(command.options[2].max_length, 200);
      assert.notEqual(command.options[2].required, true);
    }
  }
});

test('owner can add, remove and set a member balance to zero with private results and readable history', async (t) => {
  const harness = setup(t);
  for (const [name, amount, balance] of [['포인트추가', 500, 500], ['포인트차감', 100, 400], ['포인트설정', 0, 0]]) {
    const interaction = harness.createInteraction(name, { userId: 'owner', targetUserId: 'member', amount, reason: '행사 정산' });
    await harness.interact(interaction);
    assert.equal(interaction.deferrals[0].flags, MessageFlags.Ephemeral);
    assertPrivate(interaction);
    assert.match(interaction.replies.at(-1).content, /완료/);
    assert.equal(harness.store.getWallet('guild', 'member').balance, balance);
  }
  const wallet = harness.createInteraction('포인트');
  await harness.interact(wallet);
  assertPrivate(wallet);
  assert.match(wallet.replies[0].content, /포인트 추가/);
  assert.match(wallet.replies[0].content, /포인트 차감/);
  assert.match(wallet.replies[0].content, /포인트 설정/);
  assert.match(wallet.replies[0].content, /실행자: <@owner>/);
  assert.match(wallet.replies[0].content, /행사 정산/);
  assert.equal(new EconomyStore(harness.filePath).getWallet('guild', 'member').balance, 0);
  assert.equal(harness.calls.errors.length, 0);
});

test('ordinary members and administrators can change their own, other members and owner balances', async (t) => {
  const harness = setup(t);
  for (const command of adminCommands) {
    for (const userId of ['member', 'administrator']) {
      for (const targetUserId of [userId, 'other', 'owner']) {
        harness.store.adjustPoints('guild', targetUserId, 'set', 100, 'owner', `seed-${command}-${userId}-${targetUserId}`, clock);
        const interaction = harness.createInteraction(command, { userId, targetUserId, amount: 50 });
        interaction.memberPermissions = { has() { return userId === 'administrator'; } };
        await harness.interact(interaction);
        assert.match(interaction.replies.at(-1).content, /완료/);
        assertPrivate(interaction);
        const wallet = new EconomyStore(harness.filePath).getWallet('guild', targetUserId);
        assert.equal(wallet.balance, command === '포인트추가' ? 150 : 50);
        assert.equal(wallet.receipts.at(-1).actorId, userId);
      }
    }
  }
  const history = harness.createInteraction('포인트', { userId: 'owner' });
  await harness.interact(history);
  assert.match(history.replies[0].content, /실행자: <@administrator>/);
  assert.equal(harness.calls.errors.length, 0);
});

test('point changes remain available after ownership changes and still wait for the target wallet lock', async (t) => {
  for (const stage of ['fetch', 'lock']) {
    await t.test(stage, async (subtest) => {
      const harness = setup(subtest);
      const interaction = harness.createInteraction('포인트추가', { userId: 'member', amount: 50 });
      if (stage === 'fetch') {
        interaction.guild.members.fetch = async () => {
          interaction.guild.ownerId = 'new-owner';
          return { id: 'member', user: { bot: false } };
        };
        await harness.interact(interaction);
      } else {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const holding = withMemberLock('guild', 'member', () => gate);
        const pending = harness.interact(interaction);
        await new Promise(setImmediate);
        assert.equal(fs.existsSync(harness.filePath), false);
        interaction.guild.ownerId = 'new-owner';
        release();
        await Promise.all([holding, pending]);
      }
      assert.match(interaction.replies.at(-1).content, /완료/);
      assertPrivate(interaction);
      assert.equal(new EconomyStore(harness.filePath).getWallet('guild', 'member').balance, 50);
    });
  }
});

test('all point changes reject bots, users outside this guild and DMs without changing balances', async (t) => {
  const harness = setup(t);
  for (const command of [...adminCommands, '포인트전달']) {
    for (const mode of ['bot', 'outside', 'dm']) {
      const interaction = harness.createInteraction(command, {
        userId: 'owner', targetUserId: 'recipient', amount: 1, targetBot: mode === 'bot',
      });
      if (mode === 'outside') interaction.guild.members.fetch = async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); };
      if (mode === 'dm') interaction.guild = null;
      await harness.interact(interaction);
      assert.match(interaction.replies.at(-1).content, mode === 'bot' ? /봇의 포인트/ : mode === 'outside' ? /이 서버/ : /서버에서만/);
      assertPrivate(interaction);
    }
  }
  assert.equal(fs.existsSync(harness.filePath), false);
});

test('members transfer without fees, can receive on a new account and see both sides in private history', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const transfer = harness.createInteraction('포인트전달', { targetUserId: 'recipient', amount: 60 });
  await harness.interact(transfer);
  assertPrivate(transfer);
  assert.match(transfer.replies[0].content, /60P.*전달/);
  assert.match(transfer.replies[0].content, /수수료 없음/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 40);
  assert.equal(harness.store.getWallet('guild', 'recipient').balance, 60);
  assert.equal(harness.store.getGuildRanking('guild').total, 100n);
  for (const [userId, pattern, counterpart] of [['member', /포인트 전달 -60P/, 'recipient'], ['recipient', /포인트 받음 \+60P/, 'member']]) {
    const wallet = harness.createInteraction('포인트', { userId });
    await harness.interact(wallet);
    assert.match(wallet.replies[0].content, pattern);
    assert.ok(wallet.replies[0].content.includes(`상대: <@${counterpart}>`));
    assertPrivate(wallet);
  }
  assert.equal(harness.calls.errors.length, 0);
});

test('invalid amounts, overdrafts and self transfers produce private errors without changing the save', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const before = fs.readFileSync(harness.filePath, 'utf8');
  for (const [command, options, pattern] of [
    ['포인트추가', { userId: 'owner', amount: 0 }, /정수/],
    ['포인트차감', { userId: 'owner', amount: 101 }, /잔액보다/],
    ['포인트설정', { userId: 'owner', amount: -1 }, /정수/],
    ['포인트전달', { amount: 101, targetUserId: 'recipient' }, /부족/],
    ['포인트전달', { amount: 0, targetUserId: 'recipient' }, /정수/],
    ['포인트전달', { amount: 1.5, targetUserId: 'recipient' }, /정수/],
    ['포인트전달', { amount: 1 }, /자기 자신/],
  ]) {
    const interaction = harness.createInteraction(command, options);
    await harness.interact(interaction);
    assert.match(interaction.replies.at(-1).content, pattern);
    assertPrivate(interaction);
    assert.equal(fs.readFileSync(harness.filePath, 'utf8'), before);
  }
});

test('concurrent outgoing transfers cannot overdraw and duplicated interaction IDs are charged only once', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const first = harness.createInteraction('포인트전달', { amount: 60, targetUserId: 'recipient' });
  const second = harness.createInteraction('포인트전달', { amount: 60, targetUserId: 'other' });
  await Promise.all([harness.interact(first), harness.interact(second)]);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 40);
  assert.equal(harness.store.getWallet('guild', 'recipient').balance + harness.store.getWallet('guild', 'other').balance, 60);
  assert.ok([first, second].some((interaction) => /부족/.test(interaction.replies.at(-1).content)));
  const duplicate = harness.createInteraction('포인트전달', { amount: 1, targetUserId: 'recipient' });
  duplicate.id = first.id;
  await harness.interact(duplicate);
  assert.match(duplicate.replies.at(-1).content, /이미 처리/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 40);
  assertPrivate(duplicate);
});

test('point updates wait for a draw using the target wallet and then use the current balance', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const drawing = withMemberLock('guild', 'member', async () => {
    await gate;
    harness.store.draw('guild', 'member', 776_000, 'draw', clock);
  });
  const adjust = harness.createInteraction('포인트차감', { userId: 'owner', amount: 150 });
  await new Promise(setImmediate);
  const pending = harness.interact(adjust);
  await new Promise(setImmediate);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
  release();
  await Promise.all([drawing, pending]);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 50);
  assert.match(adjust.replies[0].content, /200P → \*\*50P/);
});

test('failed saves are private and failed reply delivery cannot cause a repeated point transfer', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const first = harness.createInteraction('포인트전달', { amount: 25, targetUserId: 'recipient' });
  first.editReply = async () => { throw new Error('Discord unavailable'); };
  await harness.interact(first);
  const duplicate = harness.createInteraction('포인트전달', { amount: 25, targetUserId: 'recipient' });
  duplicate.id = first.id;
  await harness.interact(duplicate);
  assert.match(duplicate.replies[0].content, /이미 처리/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 75);
  assert.equal(harness.store.getWallet('guild', 'recipient').balance, 25);
  fs.mkdirSync(`${harness.filePath}.tmp`);
  for (const [command, options] of [['포인트전달', { amount: 10, targetUserId: 'recipient' }],
    ['포인트추가', { userId: 'owner', amount: 10 }]]) {
    const failure = harness.createInteraction(command, options);
    await harness.interact(failure);
    assert.match(failure.replies[0].content, /처리 중 오류/);
    assertPrivate(failure);
  }
  assert.equal(harness.store.getWallet('guild', 'member').balance, 75);
  assert.equal(harness.store.getWallet('guild', 'recipient').balance, 25);
});

test('long reasons keep five receipts within the Discord message limit and never ping mentions', async (t) => {
  const harness = setup(t);
  const targetUserId = '12345678901234567890';
  const userId = '98765432109876543210';
  for (let index = 0; index < 5; index += 1) {
    const interaction = harness.createInteraction('포인트설정', {
      userId, targetUserId, amount: Number.MAX_SAFE_INTEGER - index, reason: '*'.repeat(200),
    });
    interaction.guild.ownerId = userId;
    await harness.interact(interaction);
    assertPrivate(interaction);
  }
  const wallet = harness.createInteraction('포인트', { userId: targetUserId });
  await harness.interact(wallet);
  assert.ok(wallet.replies[0].content.length <= 2000);
  assert.match(wallet.replies[0].content, /…/);
  assertPrivate(wallet);
  assert.equal(harness.store.getWallet('guild', targetUserId).receipts.at(-1).reason.length, 200);
});
