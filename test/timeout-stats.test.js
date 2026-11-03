const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const discord = require('discord.js');
const { TimeoutStatsStore } = require('../src/timeout-stats');
const { createHarness } = require('../test-support/bot-harness');

function createStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-bot-stats-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'data', 'timeout-counts.json');
  return { filePath, store: new TimeoutStatsStore(filePath) };
}

test('counts survive a restart and remain separate for each guild', (t) => {
  const { store, filePath } = createStore(t);
  store.recordTimeout('guild-a', 'member');
  store.recordTimeout('guild-a', 'member');
  store.recordTimeout('guild-b', 'member');

  const restarted = new TimeoutStatsStore(filePath);
  assert.deepEqual(restarted.getGuildStats('guild-a'), {
    total: 2, entries: [{ userId: 'member', count: 2, rank: 1 }],
  });
  assert.equal(restarted.getGuildStats('guild-b').total, 1);
  assert.deepEqual(restarted.getGuildStats('unknown'), { total: 0, entries: [] });
  assert.equal(fs.existsSync(`${filePath}.tmp`), false);
});

test('leaderboard sorts descending and assigns shared ranks for ties', (t) => {
  const { store } = createStore(t);
  for (const userId of ['b', 'a', 'c', 'b', 'a', 'b', 'a']) store.recordTimeout('guild', userId);
  assert.deepEqual(store.getGuildStats('guild'), {
    total: 7,
    entries: [
      { userId: 'a', count: 3, rank: 1 },
      { userId: 'b', count: 3, rank: 1 },
      { userId: 'c', count: 1, rank: 2 },
    ],
  });
});

test('dense timeout ranks do not skip places when a tied group spans a page', (t) => {
  const { store } = createStore(t);
  for (let index = 1; index <= 12; index += 1) {
    const userId = String(index).padStart(2, '0');
    store.recordTimeout('guild', userId);
    if (index <= 10) store.recordTimeout('guild', userId);
  }
  const { entries } = store.getGuildStats('guild');
  assert.ok(entries.slice(0, 10).every((entry) => entry.rank === 1));
  assert.deepEqual(entries.slice(10).map((entry) => entry.rank), [2, 2]);
});

test('corrupt or unsupported saved data is rejected without overwriting it', (t) => {
  const { filePath } = createStore(t);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  for (const content of [
    '{broken json',
    'null',
    '{"version":2,"guilds":{}}',
    '{"version":1,"guilds":{"guild":{"users":{"member":-1}}}}',
    '{"version":1,"guilds":{"guild":{"users":{"member":"3"}}}}',
  ]) {
    fs.writeFileSync(filePath, content);
    assert.throws(() => new TimeoutStatsStore(filePath), /timeout counts/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
  }
});

test('a failed save does not commit a count and cleans up the temporary snapshot', (t) => {
  const { filePath, store } = createStore(t);
  fs.mkdirSync(filePath, { recursive: true }); // A directory cannot be replaced by the snapshot file.
  assert.throws(() => store.recordTimeout('guild', 'member'));
  assert.equal(store.getGuildStats('guild').total, 0);
  assert.equal(fs.existsSync(`${filePath}.tmp`), false);
});

test('successful random timeouts are persisted before their announcement', async (t) => {
  const { filePath, store } = createStore(t);
  const harness = createHarness({ timeoutRoll: 0, statsStore: store });
  await harness.handle(harness.createMessage());
  await harness.handle(harness.createMessage());
  assert.equal(harness.calls.timeouts.length, 2);
  assert.equal(new TimeoutStatsStore(filePath).getGuildStats('guild').total, 2);
  assert.equal(harness.calls.errors.length, 0);
});

test('failed random timeouts are excluded', async (t) => {
  const { store } = createStore(t);
  const harness = createHarness({ timeoutRoll: 0, timeoutError: new Error('Missing Permissions'), statsStore: store });
  await harness.handle(harness.createMessage());
  assert.equal(store.getGuildStats('guild').total, 0);
  assert.equal(harness.calls.messages.length, 0);
  assert.equal(harness.calls.errors.length, 1);
});

test('announcement failure does not lose a successful timeout count', async (t) => {
  const { store } = createStore(t);
  const harness = createHarness({ timeoutRoll: 0, sendError: new Error('Missing Access'), statsStore: store });
  await harness.handle(harness.createMessage());
  assert.equal(store.getGuildStats('guild').total, 1);
  assert.equal(harness.calls.errors.length, 1);
});

test('saving failure is logged and still allows the timeout announcement', async () => {
  const harness = createHarness({
    timeoutRoll: 0,
    statsStore: { recordTimeout() { throw new Error('Disk full'); } },
  });
  await harness.handle(harness.createMessage());
  assert.equal(harness.calls.timeouts.length, 1);
  assert.equal(harness.calls.messages.length, 1);
  assert.match(harness.calls.errors[0][0], /save random timeout count/);
});

test('owner manual timeouts are excluded without changing existing random counts', async (t) => {
  const { store } = createStore(t);
  const harness = createHarness({ timeoutRoll: 0, statsStore: store });
  await harness.interact(harness.createInteraction('to', { userId: 'owner' }));
  assert.equal(harness.calls.timeouts.length, 1);
  assert.equal(store.getGuildStats('guild').total, 0);

  await harness.handle(harness.createMessage());
  await harness.interact(harness.createInteraction('to', { userId: 'owner' }));
  assert.equal(harness.calls.timeouts.length, 3);
  assert.equal(store.getGuildStats('guild').total, 1);
});

test('lottery owner exemptions and lottery kicks are excluded from timeout counts', async (t) => {
  for (const [name, lottoRoll, isOwner] of [
    ['owner lottery exemption', 0, true],
    ['lottery kick', 0, false],
  ]) {
    await t.test(name, async (subtest) => {
      const { store } = createStore(subtest);
      const harness = createHarness({ timeoutRoll: 0, lottoRoll, statsStore: store });
      const message = harness.createMessage();
      if (isOwner) message.author.id = 'owner';
      await harness.handle(message);
      assert.equal(store.getGuildStats('guild').total, 0);
    });
  }
});

test('owner random timeout wins persist and accumulate before announcement, without moderation, shields or compensation', async (t) => {
  const { store, filePath } = createStore(t);
  const harness = createHarness({ timeoutRoll: 0, statsStore: store, economyStore: {
    useShield() { assert.fail('Owner exemption must not spend a shield.'); },
    rewardTimeout() { assert.fail('Owner count alone must not grant actual-timeout compensation.'); },
    getPrizes() { return []; },
  } });
  const message = harness.createMessage();
  message.author.id = 'owner'; message.member.moderatable = false;
  message.channel.send = async content => {
    assert.ok(new TimeoutStatsStore(filePath).getGuildStats('guild').entries.some(e => e.userId === 'owner' && e.count > 0));
    harness.calls.messages.push(content);
  };
  await harness.handle(message); await harness.handle(message);
  assert.equal(new TimeoutStatsStore(filePath).getGuildStats('guild').entries[0].count, 2);
  assert.equal(store.getGuildStats('other-guild').total, 0);
  assert.equal(harness.calls.timeouts.length, 0);
  assert.equal(harness.calls.kicks.length, 0);
  assert.match(harness.calls.messages[0], /1회가 기록/);
  assert.equal(harness.calls.errors.length, 0);
});

test('owner losing draws and manual self-timeouts cannot create usable counts', async (t) => {
  const { store } = createStore(t);
  const harness = createHarness({ timeoutRoll: 0.008, statsStore: store });
  const message = harness.createMessage(); message.author.id = 'owner';
  await harness.handle(message);
  await harness.interact(harness.createInteraction('to', { userId: 'owner', targetUserId: 'owner' }));
  assert.equal(store.getGuildStats('guild').total, 0);
  assert.equal(harness.calls.timeouts.length, 0);
  assert.equal(harness.calls.errors.length, 0);
});

test('owner announcement failures preserve saved wins, while save failures clearly report that no count was earned', async (t) => {
  const { store } = createStore(t);
  const announcement = createHarness({ timeoutRoll: 0, statsStore: store, sendError: new Error('Missing Access') });
  const message = announcement.createMessage(); message.author.id = 'owner';
  await announcement.handle(message);
  assert.equal(store.getGuildStats('guild').total, 1);
  assert.equal(announcement.calls.errors.length, 1);

  const saving = createHarness({ timeoutRoll: 0, statsStore: { recordTimeout() { throw new Error('Disk full'); } } });
  const second = saving.createMessage(); second.author.id = 'owner';
  await saving.handle(second);
  assert.match(saving.calls.errors[0][0], /save owner random timeout count/);
  assert.match(saving.calls.messages[0], /저장에 실패/);
  assert.doesNotMatch(saving.calls.messages[0], /1회가 기록/);
});

test('both statistics commands register for everyone alongside the owner command', async () => {
  const harness = createHarness();
  let commands;
  const guild = { id: 'guild', commands: { async set(payload) { commands = payload; } } };
  harness.handlers.get(discord.Events.ClientReady)({ user: { tag: 'bot' }, guilds: { cache: new Map([['guild', guild]]) } });
  assert.equal(commands.length, 16);
  assert.deepEqual(Array.from(commands, (command) => command.name),
    ['to', '내프로필', '타임아웃랭킹', '강화', '강화확률', '무기판매', '출석', '포인트', '포인트랭킹',
      '포인트추가', '포인트차감', '포인트설정', '포인트전달', '뽑기', '뽑기확률', '경품']);
  assert.equal(harness.calls.marketStarts, 0);
  assert.equal(commands[0].default_member_permissions, discord.PermissionFlagsBits.Administrator.toString());
  assert.equal(commands[1].default_member_permissions, null);
  assert.equal(commands[2].default_member_permissions, null);
  commands = null;
  await harness.handlers.get(discord.Events.GuildCreate)(guild);
  assert.equal(commands.length, 16);
});

test('an ordinary member can publicly query their own count and rank', async (t) => {
  const { store } = createStore(t);
  store.recordTimeout('guild', 'member');
  store.recordTimeout('guild', 'other');
  store.recordTimeout('guild', 'other');
  store.recordTimeout('other-guild', 'member');
  const harness = createHarness({ statsStore: store });
  const interaction = harness.createInteraction('내프로필');
  interaction.member = { displayName: '테스트유저' };
  await harness.interact(interaction);
  const reply = interaction.replies[0];
  const embed = reply.embeds[0].toJSON();
  assert.equal(reply.flags, undefined);
  assert.equal(embed.title, '테스트유저님의 프로필');
  assert.equal(embed.image.url, 'attachment://weapon-profile.png');
  assert.match(reply.files[0].description, /랜덤 타임아웃 1회/);
  assert.match(reply.files[0].description, /2위 \/ 2명/);
  assert.doesNotMatch(reply.files[0].description, /강화 시도|실패 시|사용 가능|강화에 사용/);
  assert.equal(interaction.deferrals.length, 1);
  assert.equal(interaction.deferrals[0], undefined);
});

test('a user without a record gets zero and no rank', async (t) => {
  const { store } = createStore(t);
  store.recordTimeout('guild', 'other');
  const harness = createHarness({ statsStore: store });
  const interaction = harness.createInteraction('내프로필');
  await harness.interact(interaction);
  assert.match(interaction.replies[0].files[0].description, /랜덤 타임아웃 0회/);
  assert.match(interaction.replies[0].files[0].description, /아직 기록/);
});

test('public leaderboard shows totals and paginates all recorded users without pinging them', async (t) => {
  const { store } = createStore(t);
  for (let index = 1; index <= 23; index += 1) store.recordTimeout('guild', String(index).padStart(2, '0'));
  store.recordTimeout('guild', '01');
  const harness = createHarness({ statsStore: store });

  for (const [page, expectedRows] of [[undefined, 10], [2, 10], [3, 3]]) {
    const interaction = harness.createInteraction('타임아웃랭킹', { page });
    await harness.interact(interaction);
    const reply = interaction.replies[0];
    const embed = reply.embeds[0].toJSON();
    assert.equal(reply.flags, undefined);
    assert.equal(reply.allowedMentions.parse.length, 0);
    assert.equal(embed.image.url, 'attachment://timeout-leaderboard.png');
    const alt = reply.files[0].description;
    assert.match(alt, /서버 누적 24회/);
    assert.match(alt, /23명/);
    assert.equal(alt.split('\n').length - 1, expectedRows);
    assert.match(alt, new RegExp(`${page ?? 1}/3 페이지`));
    if (!page) assert.match(alt, /1위 멤버 01 2회/);
    const buttons = reply.components[0].components;
    assert.equal(buttons[0].data.disabled, !page);
    assert.equal(buttons[1].data.disabled, page === 3);
  }
});

test('empty leaderboard is readable and invalid pages get a private error', async () => {
  const harness = createHarness();
  const interaction = harness.createInteraction('타임아웃랭킹');
  await harness.interact(interaction);
  assert.match(interaction.replies[0].files[0].description, /아직 랜덤 타임아웃 기록/);

  for (const page of [0, 2]) {
    const invalid = harness.createInteraction('타임아웃랭킹', { page });
    await harness.interact(invalid);
    assert.match(invalid.replies[0].content, /1부터 1까지/);
    assert.equal(invalid.replies[0].flags, discord.MessageFlags.Ephemeral);
  }
});

test('statistics commands require a guild and the manual command still requires the owner', async () => {
  const harness = createHarness();
  for (const command of ['내프로필', '타임아웃랭킹']) {
    const interaction = harness.createInteraction(command);
    interaction.guild = null;
    await harness.interact(interaction);
    assert.match(interaction.replies[0].content, /서버에서만/);
  }
  const manual = harness.createInteraction('to');
  await harness.interact(manual);
  assert.match(manual.replies[0].content, /서버장만/);
  assert.equal(harness.calls.timeouts.length, 0);
});

test('a statistics lookup error returns a private error message', async () => {
  const harness = createHarness({ statsStore: { getGuildStats() { throw new Error('Unavailable'); } } });
  const interaction = harness.createInteraction('내프로필');
  await harness.interact(interaction);
  assert.match(interaction.replies[0].content, /조회하는 중 오류/);
  assert.equal(interaction.replies[0].flags, discord.MessageFlags.Ephemeral);
  assert.equal(harness.calls.errors.length, 1);
});
