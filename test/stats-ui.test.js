const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PermissionFlagsBits, MessageFlags } = require('discord.js');
const { loadImage } = require('@napi-rs/canvas');
const { createHarness } = require('../test-support/bot-harness');
const { resolveProfile, isLeaderboardButton } = require('../src/stats-ui');
const { renderPersonalCard, renderLeaderboardCard, fetchAvatar } = require('../src/stats-cards');

const entries = Array.from({ length: 12 }, (_, index) => ({ userId: String(index + 1), count: 12 - index, rank: index + 1 }));
const statsStore = { getGuildStats() { return { total: 78, entries }; } };

test('profile resolution prefers guild identity, including a guild-specific avatar', async () => {
  const harness = createHarness();
  const interaction = harness.createInteraction('내프로필');
  interaction.member = {
    displayName: '서버 닉네임',
    displayAvatarURL(options) {
      assert.equal(options.extension, 'png');
      return 'https://cdn.discordapp.com/guilds/example/users/example/avatars/profile.png';
    },
  };
  interaction.user.globalName = '일반 표시 이름';
  const own = await resolveProfile(interaction, 'member');
  assert.equal(own.displayName, '서버 닉네임');
  assert.match(own.avatarURL, /guilds\/example/);

  interaction.guild.members.fetch = async () => { throw new Error('Unknown Member'); };
  interaction.client = { users: { async fetch(id) { return { id, username: 'former_member', globalName: '떠난 멤버' }; } } };
  assert.equal((await resolveProfile(interaction, 'former')).displayName, '떠난 멤버');
  interaction.client.users.fetch = async () => { throw new Error('Unknown User'); };
  assert.equal((await resolveProfile(interaction, 'unknown')).displayName, '유저 unknown');
});

test('any member can use page buttons and updates remove the previous attachment', async () => {
  const harness = createHarness({ statsStore });
  const interaction = harness.createInteraction('타임아웃랭킹', { userId: 'another-viewer' });
  interaction.isChatInputCommand = () => false;
  interaction.isButton = () => true;
  interaction.customId = 'timeout-rank:2';
  await harness.interact(interaction);
  assert.deepEqual(interaction.deferrals, ['update']);
  const reply = interaction.replies[0];
  assert.deepEqual(reply.attachments, []);
  assert.match(reply.files[0].description, /2\/2 페이지/);
  assert.match(reply.files[0].description, /11위 멤버 11 2회/);
  assert.equal(reply.components[0].components[0].data.disabled, false);
  assert.equal(reply.components[0].components[1].data.disabled, true);
  assert.equal(statsStore.getGuildStats().total, 78);
  assert.equal(isLeaderboardButton('timeout-rank:0'), false);
  assert.equal(isLeaderboardButton('another-button:2'), false);
});

test('missing attachment permission preserves the public text record and navigation', async () => {
  const harness = createHarness({ statsStore });
  const interaction = harness.createInteraction('타임아웃랭킹');
  interaction.appPermissions = { has(permission) { return permission !== PermissionFlagsBits.AttachFiles; } };
  await harness.interact(interaction);
  const reply = interaction.replies[0];
  assert.equal(reply.files.length, 0);
  assert.match(reply.embeds[0].toJSON().description, /\*\*78회\*\*/);
  assert.match(reply.embeds[0].toJSON().description, /멤버 1/);
  assert.equal(reply.components.length, 1);
  assert.equal(reply.flags, undefined);
  assert.deepEqual(reply.allowedMentions, { parse: [] });
});

test('missing embed permission returns plain text without changing visibility', async () => {
  const harness = createHarness({ statsStore });
  const interaction = harness.createInteraction('내프로필', { userId: '1' });
  interaction.appPermissions = { has(permission) { return permission !== PermissionFlagsBits.EmbedLinks; } };
  await harness.interact(interaction);
  const reply = interaction.replies[0];
  assert.match(reply.content, /1님의 프로필/);
  assert.match(reply.content, /12회/);
  assert.doesNotMatch(reply.content, /강화 시도|실패 시|사용 가능|강화에 사용/);
  assert.equal(reply.embeds.length, 0);
  assert.equal(reply.files.length, 0);
  assert.equal(reply.flags, undefined);
});

test('an image upload failure retries with the text record', async () => {
  const harness = createHarness();
  const interaction = harness.createInteraction('내프로필');
  const editReply = interaction.editReply.bind(interaction);
  interaction.editReply = async (payload) => {
    if (payload.files?.length) throw new Error('Attachments unavailable');
    return editReply(payload);
  };
  await harness.interact(interaction);
  assert.equal(harness.calls.errors.length, 1);
  assert.match(interaction.replies[0].embeds[0].toJSON().description, /0회/);
  assert.equal(interaction.replies[0].files.length, 0);
});

test('invalid button pages reply privately without editing the public leaderboard', async () => {
  const harness = createHarness({ statsStore });
  const interaction = harness.createInteraction('타임아웃랭킹');
  interaction.isButton = () => true;
  interaction.customId = 'timeout-rank:3';
  await harness.interact(interaction);
  assert.equal(interaction.deferred, false);
  assert.equal(interaction.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(interaction.replies[0].content, /1부터 2까지/);
});

test('cards generate valid PNGs for long Korean names and empty records', async () => {
  const profile = { displayName: '아주긴한국어닉네임도화면밖으로넘어가지않도록표시합니다', username: 'long_name' };
  const personal = await renderPersonalCard({ profile, guildName: '테스트', count: 0, userCount: 0, total: 0 });
  const image = await loadImage(personal);
  assert.equal(image.width, 960);
  assert.equal(image.height, 288);
  const board = await renderLeaderboardCard({ guildName: '테스트', entries: [], total: 0, userCount: 0, page: 1, pageCount: 1 });
  assert.equal((await loadImage(board)).height, 284);
});

test('avatar downloads fall back safely and successful images are cached', async (t) => {
  const previousFetch = global.fetch;
  t.after(() => { global.fetch = previousFetch; });
  let requests = 0;
  const avatar = await renderPersonalCard({ profile: { displayName: '샘플' }, guildName: '테스트', count: 0, userCount: 0, total: 0 });
  global.fetch = async () => {
    requests += 1;
    return new Response(avatar, { headers: { 'content-type': 'image/png' } });
  };
  assert.equal(await fetchAvatar('https://example.com/avatar.png'), null);
  assert.equal(requests, 0);
  const url = 'https://cdn.discordapp.com/avatars/test/cache-test.png';
  assert.equal((await fetchAvatar(url)).width, 960);
  assert.equal((await fetchAvatar(url)).width, 960);
  assert.equal(requests, 1);
  global.fetch = async () => { throw new Error('Network unavailable'); };
  assert.equal(await fetchAvatar('https://cdn.discordapp.com/avatars/test/unavailable.png'), null);
});
