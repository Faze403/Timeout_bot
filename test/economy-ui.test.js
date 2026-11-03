const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const discord = require('discord.js');
const { EconomyStore } = require('../src/economy-store');
const { createEconomyHandler } = require('../src/economy-ui');
const { createHarness } = require('../test-support/bot-harness');

const clock = new Date('2026-10-14T04:00:00Z');
function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-economy-ui-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  return { store, filePath, ...createHarness({ economyStore: store, now: () => clock, ...options }) };
}

async function startDraw(harness, userId = 'member') {
  const start = harness.createInteraction('뽑기', { userId });
  await harness.interact(start);
  assert.equal(start.replies[0].components.length, 1);
  assert.equal(start.deferrals[0].flags, discord.MessageFlags.Ephemeral);
  return start;
}

function button(harness, start, { userId = start.user.id, cancel = false } = {}) {
  const interaction = harness.createInteraction('뽑기', { userId });
  interaction.isChatInputCommand = () => false;
  interaction.isButton = () => true;
  interaction.customId = start.replies[0].components[0].components[cancel ? 1 : 0].data.custom_id;
  return interaction;
}

test('attendance and balance remain available while gambling is closed without changing points', async (t) => {
  const harness = setup(t);
  const attendance = harness.createInteraction('출석');
  await harness.interact(attendance);
  assert.match(attendance.replies.at(-1).content, /9,007,199,254,740,991P/);
  assert.match(attendance.replies.at(-1).content, /잔액을 최대치까지/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, Number.MAX_SAFE_INTEGER);
  assert.equal(attendance.deferrals[0].flags, discord.MessageFlags.Ephemeral);
  assert.equal(attendance.deliveries[0].method, 'editReply');
  assert.equal(attendance.deliveries[0].ephemeral, true);
  assert.equal(attendance.deliveries.at(-1).ephemeral, false);
  assert.equal(attendance.replyDeleted, true);
  harness.store.adjustPoints('guild', 'member', 'set', 1000, 'owner', 'gamble-seed', clock);
  const gamble = harness.createInteraction('도박', { amount: 50, choice: 'heads' });
  await harness.interact(gamble);
  assert.match(gamble.replies.at(-1).content, /도박은 폐장/);
  assert.equal(gamble.deliveries[0].method, 'editReply');
  assert.equal(gamble.deliveries.at(-1).ephemeral, true);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 1000);
  assert.equal(harness.calls.timeouts.length, 0);
  const balance = harness.createInteraction('포인트');
  await harness.interact(balance);
  assert.equal(balance.deferrals[0].flags, discord.MessageFlags.Ephemeral);
  assert.match(balance.replies[0].content, /1,000P/);
  const probabilities = harness.createInteraction('뽑기확률');
  await harness.interact(probabilities);
  assert.equal(probabilities.deferrals[0].flags, discord.MessageFlags.Ephemeral);
  assert.match(probabilities.replies[0].content, /70\.01012499999999989875%/);
  assert.match(probabilities.replies[0].content, /0\.00000000000000000125%/);
  const duplicate = harness.createInteraction('출석');
  await harness.interact(duplicate);
  assert.match(duplicate.replies[0].content, /이미 출석/);
  assert.equal(duplicate.deliveries[0].ephemeral, true);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 1000);
});

test('drawing needs explicit confirmation, cancellation does not debit, and button theft does not consume it', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const start = await startDraw(harness);
  assert.match(start.replies[0].content, /본인에게 24시간/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
  const stolen = button(harness, start, { userId: 'other' });
  await harness.interact(stolen);
  assert.match(stolen.replies[0].content, /본인만/);
  const cancel = button(harness, start, { cancel: true });
  await harness.interact(cancel);
  assert.match(cancel.replies[0].content, /취소/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
});

test('validation and unexpected errors are private even for otherwise public commands', async (t) => {
  for (const [name, command, options, pattern, change] of [
    ['closed gambling with insufficient balance', '도박', { amount: 50 }, /폐장/],
    ['insufficient draw balance', '뽑기', {}, /100P가 필요/],
    ['closed gambling with invalid bet', '도박', { amount: 0 }, /폐장/],
    ['closed gambling with invalid choice', '도박', { choice: 'invalid' }, /폐장/],
    ['prize permissions', '경품', {}, /서버장만/],
    ['failed attendance save', '출석', {}, /처리 중 오류/, (harness) => {
      harness.store.attend = () => { throw new Error('Disk full'); };
    }],
  ]) {
    await t.test(name, async (subtest) => {
      const harness = setup(subtest);
      change?.(harness);
      const interaction = harness.createInteraction(command, options);
      await harness.interact(interaction);
      assert.match(interaction.replies.at(-1).content, pattern);
      assert.equal(interaction.deferrals[0].flags, discord.MessageFlags.Ephemeral);
      assert.equal(interaction.deliveries.length, 1);
      assert.equal(interaction.deliveries[0].ephemeral, true);
      assert.equal(harness.store.getWallet('guild', 'member').balance, 0);
    });
  }
});

test('balance spent after draw confirmation produces only a private error when the button is clicked', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const start = await startDraw(harness);
  harness.store.adjustPoints('guild', 'member', 'remove', 100, 'owner', 'spend', clock);
  const click = button(harness, start);
  await harness.interact(click);
  assert.match(click.replies.at(-1).content, /뽑기 포인트가 부족/);
  assert.ok(click.deliveries.every((delivery) => delivery.ephemeral));
  assert.equal(harness.store.getWallet('guild', 'member').balance, 0);
  assert.equal(harness.store.getWallet('guild', 'member').receipts.filter((receipt) => receipt.type === 'draw').length, 0);
});

test('simultaneous repeated clicks charge once and preserve a saved result after announcement failure', async (t) => {
  const harness = setup(t, { economyRoll: 776_000 });
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const start = await startDraw(harness);
  const first = button(harness, start);
  const second = button(harness, start);
  await Promise.all([harness.interact(first), harness.interact(second)]);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 200);
  assert.equal(harness.store.getWallet('guild', 'member').receipts.filter((receipt) => receipt.type === 'draw').length, 1);
  assert.match(first.replies.at(-1).content, /소소한 당첨/);
  assert.equal(first.replies.at(-1).flags, 0);
  assert.equal(first.replies[0].components.length, 0);
  assert.match(second.replies[0].content, /이미 사용/);

  const next = await startDraw(harness);
  const failing = button(harness, next);
  failing.followUp = async () => { throw new Error('upload failure'); };
  await harness.interact(failing);
  assert.equal(new EconomyStore(harness.filePath).getWallet('guild', 'member').balance, 300);
});

test('expired confirmations, insufficient balance and permission changes do not charge', async (t) => {
  const harness = setup(t);
  let now = new Date(clock);
  const ui = createEconomyHandler(harness.store, { now: () => now, randomInteger: () => 0 });
  const empty = harness.createInteraction('뽑기');
  await ui.handle(empty);
  assert.match(empty.replies[0].content, /100P가 필요/);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const start = harness.createInteraction('뽑기');
  await ui.handle(start);
  now = new Date(clock.getTime() + 120_001);
  const expired = button(harness, start);
  await ui.handle(expired);
  assert.match(expired.replies[0].content, /만료/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
  const active = await startDraw(harness);
  const click = button(harness, active);
  click.guild.members.fetch = async () => ({ id: 'member', moderatable: false });
  await harness.interact(click);
  assert.match(click.replies.at(-1).content, /타임아웃할 수/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
});

test('24-hour prize times out the roller, does not give compensation or statistics, and ignores a shield', async (t) => {
  const harness = setup(t, { economyRoll: 760_000 });
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  harness.store.draw('guild', 'member', 799_200, 'shield', clock);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'next-day', new Date(clock.getTime() + 86_400_000));
  const start = await startDraw(harness);
  const click = button(harness, start);
  await harness.interact(click);
  assert.equal(harness.calls.timeouts.length, 1);
  assert.equal(harness.calls.timeouts[0].endsAt, clock.getTime() + 86_400_000);
  assert.match(harness.calls.timeouts[0].reason, /앵무새/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 0);
  assert.equal(harness.store.getWallet('guild', 'member').shields, 1);
  assert.equal(harness.calls.records.length, 0);
  assert.equal(harness.store.getPrizes('guild')[0].status, 'fulfilled');
  assert.match(click.replies.at(-1).content, /본인에게 24시간 타임아웃을 적용/);
});

test('messages queued during a draw preserve its timeout even when the Discord member cache is stale', async (t) => {
  for (const [name, options, shield] of [
    ['30-second timeout', { timeoutRoll: 0, timeoutOutcomeRoll: 0 }, false],
    ['one-minute timeout', { timeoutRoll: 0, timeoutOutcomeRoll: 1 }, false],
    ['lottery kick', { lottoRoll: 0 }, false],
    ['shield use', { timeoutRoll: 0 }, true],
  ]) {
    await t.test(name, async (subtest) => {
      const now = new Date();
      const harness = setup(subtest, { ...options, economyRoll: 760_000, now: () => now });
      const client = new discord.Client({ intents: [] });
      subtest.after(() => client.destroy());
      client.user = client.users._add({ id: '100000000000000004', username: 'bot', discriminator: '0', bot: true });
      const guild = client.guilds._add({ id: '100000000000000001', name: 'test',
        owner_id: '100000000000000003', roles: [], emojis: [], stickers: [] });
      const userId = '100000000000000002';
      const memberData = { user: { id: userId, username: 'test', discriminator: '0' },
        roles: [], joined_at: now.toISOString(), communication_disabled_until: null };
      const member = guild.members._add(memberData);
      Object.defineProperty(member, 'moderatable', { get: () => true });
      Object.defineProperty(member, 'kickable', { get: () => true });
      let serverDeadline = null;
      const deadlines = [];
      let kicks = 0;
      let signalTimeoutStarted;
      const timeoutStarted = new Promise((resolve) => { signalTimeoutStarted = resolve; });
      let releaseTimeout;
      const timeoutGate = new Promise((resolve) => { releaseTimeout = resolve; });
      subtest.after(() => releaseTimeout());
      // Use real discord.js member edits: their REST response updates a clone,
      // leaving the cache stale without a GuildMemberUpdate gateway event.
      client.rest.get = async () => ({ ...memberData, communication_disabled_until: serverDeadline });
      client.rest.patch = async (_route, { body }) => {
        serverDeadline = body.communication_disabled_until;
        deadlines.push(Date.parse(serverDeadline));
        if (deadlines.length === 1) { signalTimeoutStarted(); await timeoutGate; }
        return { ...memberData, communication_disabled_until: serverDeadline };
      };
      client.rest.delete = async () => { kicks += 1; };
      harness.store.adjustPoints(guild.id, userId, 'add', 100, 'owner', 'seed', now);
      if (shield) {
        harness.store.draw(guild.id, userId, 799_200, 'shield', now);
        harness.store.adjustPoints(guild.id, userId, 'add', 100, 'owner', 'next-day', new Date(now.getTime() + 86_400_000));
      }
      const start = harness.createInteraction('뽑기', { userId });
      start.guild = guild;
      await harness.interact(start);
      const click = button(harness, start);
      click.guild = guild;
      const drawing = harness.interact(click);
      await timeoutStarted;
      assert.equal(member.isCommunicationDisabled(), false);
      const queued = harness.createMessage();
      queued.guild = guild;
      queued.member = member;
      queued.author.id = userId;
      const processing = harness.handle(queued);
      releaseTimeout();
      await Promise.all([drawing, processing]);
      assert.deepEqual(deadlines, [now.getTime() + 86_400_000]);
      assert.equal(kicks, 0);
      assert.equal(harness.calls.records.length, 0);
      assert.equal(harness.calls.messages.length, 0);
      assert.equal(harness.calls.errors.length, 0);
      const wallet = harness.store.getWallet(guild.id, userId);
      assert.equal(wallet.balance, 0);
      assert.equal(wallet.shields, shield ? 1 : 0);
      assert.equal(wallet.timeoutRewards, 0);
      assert.equal(harness.store.getPrizes(guild.id)[0].status, 'fulfilled');
    });
  }
});

test('failed timeout stays durable and blocks further games until the owner retries or refunds', async (t) => {
  const harness = setup(t, { economyRoll: 760_000, timeoutError: new Error('Missing Permissions') });
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const start = await startDraw(harness);
  const click = button(harness, start);
  await harness.interact(click);
  assert.match(click.replies.at(-1).content, /적용을 완료하지 못/);
  assert.equal(click.deliveries.at(-1).ephemeral, true);
  const publicResults = click.deliveries.filter((delivery) => !delivery.ephemeral);
  assert.equal(publicResults.length, 1);
  assert.match(publicResults[0].payload.content, /24시간 타임아웃/);
  assert.doesNotMatch(publicResults[0].payload.content, /적용을 완료하지 못|재시도|비용 환불/);
  const pending = new EconomyStore(harness.filePath).getPrizes('guild', { pendingOnly: true });
  assert.equal(pending.length, 1);
  const refund = harness.createInteraction('경품', { userId: 'owner', subcommand: '처리', prizeId: pending[0].id, prizeAction: 'refunded' });
  await harness.interact(refund);
  assert.match(refund.replies[0].content, /100P를 환불/);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
  const again = harness.createInteraction('경품', { userId: 'owner', subcommand: '처리', prizeId: pending[0].id, prizeAction: 'refunded' });
  await harness.interact(again);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
});

test('timeout recovery uses original deadline and does not shorten or extend an existing timeout', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const draw = harness.store.draw('guild', 'member', 760_000, 'draw', clock);
  const restarted = new EconomyStore(harness.filePath);
  const ui = createEconomyHandler(restarted, { now: () => clock });
  let applied;
  const guild = { id: 'guild', members: { async fetch() { return { moderatable: true,
    async disableCommunicationUntil(deadline) { applied = deadline; } }; } } };
  await ui.recoverTimeoutPrizes(guild);
  assert.equal(applied, clock.getTime() + 86_400_000);
  assert.equal(restarted.getPrizes('guild')[0].id, draw.prizeId);
  await ui.recoverTimeoutPrizes(guild);
  const other = setup(t);
  other.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  other.store.draw('guild', 'member', 760_000, 'draw', clock);
  let unexpected = false;
  await createEconomyHandler(other.store, { now: () => clock }).recoverTimeoutPrizes({ id: 'guild', members: { async fetch() {
    return { communicationDisabledUntilTimestamp: clock.getTime() + 2 * 86_400_000,
      async disableCommunicationUntil() { unexpected = true; } };
  } } });
  assert.equal(unexpected, false);
  assert.equal(other.store.getPrizes('guild')[0].status, 'fulfilled');
});

test('Steam ticket is saved, publicly announces 앵탱이, and can only be fulfilled by this guild owner', async (t) => {
  const harness = setup(t, { economyRoll: 799_999 });
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  const start = await startDraw(harness);
  const click = button(harness, start);
  await harness.interact(click);
  assert.match(click.replies.at(-1).content, /0\.00000000000000000125%/);
  assert.match(click.replies.at(-1).content, /앵탱이님/);
  const prize = new EconomyStore(harness.filePath).getPrizes('guild')[0];
  const unauthorized = harness.createInteraction('경품', { subcommand: '처리', prizeId: prize.id, prizeAction: 'fulfilled' });
  await harness.interact(unauthorized);
  assert.match(unauthorized.replies[0].content, /서버장만/);
  const complete = harness.createInteraction('경품', { userId: 'owner', subcommand: '처리', prizeId: prize.id, prizeAction: 'fulfilled' });
  await harness.interact(complete);
  assert.equal(harness.store.getPrizes('guild')[0].status, 'fulfilled');
  assert.equal(complete.deferrals[0].flags, discord.MessageFlags.Ephemeral);
});

test('only successful random timeouts give points, and a shield intercepts random moderation', async (t) => {
  const harness = setup(t, { timeoutRoll: 0 });
  for (let index = 0; index < 4; index += 1) {
    const message = harness.createMessage();
    message.id = `message-${index}`;
    await harness.handle(message);
  }
  assert.equal(harness.store.getWallet('guild', 'member').balance, 60);
  assert.match(harness.calls.messages[0], /위로금 20P/);
  const failed = setup(t, { timeoutRoll: 0, timeoutError: new Error('no permission') });
  await failed.handle(failed.createMessage());
  assert.equal(failed.store.getWallet('guild', 'member').balance, 0);
  const shielded = setup(t, { timeoutRoll: 0 });
  shielded.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  shielded.store.draw('guild', 'member', 799_200, 'draw', clock);
  await shielded.handle(shielded.createMessage());
  assert.equal(shielded.calls.timeouts.length, 0);
  assert.equal(shielded.calls.records.length, 0);
  assert.equal(shielded.store.getWallet('guild', 'member').shields, 0);
  assert.match(shielded.calls.messages[0], /사면권/);
});

test('guild-only economy commands reject DMs, and non-owner administrators remain ineligible for draws', async (t) => {
  const harness = setup(t);
  const dm = harness.createInteraction('출석');
  dm.guild = null;
  await harness.interact(dm);
  assert.match(dm.replies[0].content, /서버에서만/);
  const administrator = harness.createInteraction('뽑기');
  harness.store.adjustPoints('guild', 'member', 'add', 100, 'owner', 'seed', clock);
  administrator.guild.members.fetch = async () => ({ id: 'member', moderatable: false });
  await harness.interact(administrator);
  assert.match(administrator.replies[0].content, /타임아웃할 수/);
  assert.equal(administrator.deliveries[0].ephemeral, true);
  assert.equal(harness.store.getWallet('guild', 'member').balance, 100);
});

test('owner probability tables are private and describe point replacements', async (t) => {
  const harness = setup(t);
  harness.store.adjustPoints('guild', 'owner', 'add', 100, 'owner', 'seed', clock);
  const table = harness.createInteraction('뽑기확률', { userId: 'owner' });
  await harness.interact(table);
  assert.equal(table.deliveries[0].ephemeral, true);
  assert.match(table.replies[0].content, /2% — 앵무새의 24시간 타임아웃 → 200P 지급/);
  assert.match(table.replies[0].content, /0\.00000000000000000125% — 스팀 1만 원 게임권 → 10,000P 지급/);
  const start = await startDraw(harness, 'owner');
  assert.match(start.replies[0].content, /서버장 전용/);
  assert.doesNotMatch(start.replies[0].content, /본인에게 24시간 타임아웃이 적용/);
  assert.match(start.replies[0].components[0].components[0].data.label, /서버장 대체 보상/);
});

test('owner timeout and Steam draws give points without moderation or real prize claims', async (t) => {
  for (const [name, economyRoll, expectedBalance] of [['timeout', 760_000, 200], ['steam', 799_999, 10_000]]) {
    await t.test(name, async (subtest) => {
      const harness = setup(subtest, { economyRoll });
      harness.store.adjustPoints('guild', 'owner', 'add', 100, 'owner', 'seed', clock);
      const start = await startDraw(harness, 'owner');
      const click = button(harness, start);
      click.guild.members.fetch = async () => { throw new Error('owner must not require moderation'); };
      await harness.interact(click);
      assert.match(click.replies.at(-1).content, /서버장 전용 대체 보상/);
      assert.equal(click.deliveries.at(-1).ephemeral, false);
      assert.equal(harness.store.getWallet('guild', 'owner').balance, expectedBalance);
      assert.equal(harness.calls.timeouts.length, 0);
      assert.equal(harness.store.getPrizes('guild').length, 0);
      assert.equal(harness.calls.errors.length, 0);
      assert.equal(new EconomyStore(harness.filePath).getWallet('guild', 'owner').balance, expectedBalance);
    });
  }
});

test('ownership changes between confirmation and draw require renewed consent without charging points', async (t) => {
  for (const [from, newOwnerId] of [['owner', 'other'], ['member', 'member']]) {
    await t.test(`${from} to ${newOwnerId}`, async (subtest) => {
      const harness = setup(subtest, { economyRoll: 760_000 });
      harness.store.adjustPoints('guild', from, 'add', 100, 'owner', 'seed', clock);
      const start = await startDraw(harness, from);
      const click = button(harness, start);
      click.guild.ownerId = newOwnerId;
      await harness.interact(click);
      assert.match(click.replies.at(-1).content, /서버장이 변경/);
      assert.ok(click.deliveries.every((delivery) => delivery.ephemeral));
      assert.equal(harness.store.getWallet('guild', from).balance, 100);
      assert.equal(harness.calls.timeouts.length, 0);
      assert.equal(harness.store.getPrizes('guild').length, 0);
    });
  }
});
