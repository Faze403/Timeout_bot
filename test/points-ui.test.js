const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const { loadImage } = require('@napi-rs/canvas');
const { EconomyStore } = require('../src/economy-store');
const { renderLeaderboardCard } = require('../src/stats-cards');
const { isPointsLeaderboardButton } = require('../src/points-ui');
const { createHarness } = require('../test-support/bot-harness');

function setup(t, count = 0) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-points-rank-'));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const filePath = path.join(directory, 'economy.json');
  const store = new EconomyStore(filePath);
  const date = new Date('2026-10-15T00:00:00Z');
  for (let index = 1; index <= count; index += 1) {
    const userId = String(index).padStart(2, '0');
    store.transact('guild', userId, 'fixture', `seed-${userId}`, date, (wallet) => {
      wallet.balance = (count - index + 1) * 100;
      return {};
    });
  }
  return { store, filePath, ...createHarness({ economyStore: store }) };
}

test('points ranking posts a public profile card with current balances and private acknowledgement', async (t) => {
  const harness = setup(t, 23);
  for (const [page, expectedRows] of [[undefined, 10], [2, 10], [3, 3]]) {
    const interaction = harness.createInteraction('포인트랭킹', { page, userId: '01' });
    interaction.member = { displayName: '앵탱이' };
    await harness.interact(interaction);
    assert.equal(interaction.deferrals[0].flags, MessageFlags.Ephemeral);
    const delivery = interaction.deliveries.at(-1);
    assert.equal(delivery.ephemeral, false);
    assert.equal(delivery.payload.embeds[0].data.title, '포인트 랭킹');
    assert.equal(delivery.payload.embeds[0].data.image.url, 'attachment://points-leaderboard.png');
    assert.deepEqual(delivery.payload.allowedMentions, { parse: [] });
    const alt = delivery.payload.files[0].description;
    assert.match(alt, /27,600P/);
    assert.match(alt, new RegExp(`${page ?? 1}/3 페이지`));
    assert.equal(alt.split('\n').length - 1, expectedRows);
    if (!page) assert.match(alt, /1위 앵탱이 2,300P/);
    assert.match(alt, /내 순위: 1위/);
    assert.match(delivery.payload.components[0].components[0].data.custom_id, /^points-rank:/);
    assert.equal(delivery.payload.components[0].components[0].data.disabled, !page);
    assert.equal(delivery.payload.components[0].components[1].data.disabled, page === 3);
    assert.equal(interaction.replyDeleted, true);
  }
});

test('any user can change points pages and invalid pages do not edit the public message', async (t) => {
  const harness = setup(t, 12);
  const interaction = harness.createInteraction('포인트랭킹', { userId: 'viewer' });
  interaction.isChatInputCommand = () => false;
  interaction.isButton = () => true;
  interaction.customId = 'points-rank:2';
  const edits = [];
  interaction.message = { async edit(payload) { edits.push(payload); } };
  await harness.interact(interaction);
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].attachments, []);
  assert.match(edits[0].files[0].description, /2\/2 페이지/);
  assert.match(edits[0].files[0].description, /11위 멤버 11 200P/);
  assert.equal(edits[0].components[0].components[1].data.disabled, true);
  const invalid = harness.createInteraction('포인트랭킹');
  invalid.isButton = () => true;
  invalid.customId = 'points-rank:3';
  invalid.message = interaction.message;
  await harness.interact(invalid);
  assert.equal(edits.length, 1);
  assert.ok(invalid.deliveries.every((delivery) => delivery.ephemeral));
  assert.match(invalid.replies[0].content, /1부터 2까지/);
  assert.equal(isPointsLeaderboardButton('points-rank:0'), false);
  assert.equal(isPointsLeaderboardButton('timeout-rank:2'), false);
});

test('empty rankings render clearly and out-of-range slash commands stay private', async (t) => {
  const harness = setup(t);
  const empty = harness.createInteraction('포인트랭킹');
  await harness.interact(empty);
  assert.match(empty.deliveries.at(-1).payload.files[0].description, /아직 포인트 기록/);
  assert.equal(empty.deliveries.at(-1).payload.components.length, 0);
  const invalid = harness.createInteraction('포인트랭킹', { page: 2 });
  await harness.interact(invalid);
  assert.match(invalid.replies[0].content, /1부터 1까지/);
  assert.equal(invalid.deliveries[0].ephemeral, true);
});

test('ties across pages show consecutive shared ranks rather than row positions', async (t) => {
  const harness = setup(t, 12);
  for (let index = 1; index <= 12; index += 1) {
    harness.store.transact('guild', String(index).padStart(2, '0'), 'fixture', `tie-${index}`, new Date(), (wallet) => {
      wallet.balance = index <= 10 ? 200 : 100;
      return {};
    });
  }
  const interaction = harness.createInteraction('포인트랭킹', { page: 2 });
  await harness.interact(interaction);
  const alt = interaction.deliveries.at(-1).payload.files[0].description;
  assert.match(alt, /2위 멤버 11 100P/);
  assert.match(alt, /2위 멤버 12 100P/);
  assert.doesNotMatch(alt, /11위|12위/);
});

test('permission and upload failures retain public text ranking without mentioning users', async (t) => {
  const harness = setup(t, 12);
  for (const missing of [PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks]) {
    const interaction = harness.createInteraction('포인트랭킹');
    interaction.appPermissions = { has(permission) { return permission !== missing; } };
    await harness.interact(interaction);
    const publicReply = interaction.deliveries.at(-1);
    assert.equal(publicReply.ephemeral, false);
    assert.equal(publicReply.payload.files.length, 0);
    const text = publicReply.payload.content ?? publicReply.payload.embeds[0].data.description;
    assert.match(text, /7,800P/);
    assert.match(text, /1,200P/);
    assert.deepEqual(publicReply.payload.allowedMentions, { parse: [] });
  }
  const failingUpload = harness.createInteraction('포인트랭킹');
  const followUp = failingUpload.followUp.bind(failingUpload);
  failingUpload.followUp = async (payload) => {
    if (payload.files?.length) throw new Error('Cannot upload');
    return followUp(payload);
  };
  await harness.interact(failingUpload);
  assert.equal(failingUpload.deliveries.at(-1).payload.files.length, 0);
  assert.match(failingUpload.deliveries.at(-1).payload.embeds[0].data.description, /1,200P/);
});

test('points ranking reads fresh balances without changing the save and private errors preserve existing boards', async (t) => {
  const harness = setup(t, 2);
  const before = fs.readFileSync(harness.filePath, 'utf8');
  const query = harness.createInteraction('포인트랭킹');
  await harness.interact(query);
  assert.equal(fs.readFileSync(harness.filePath, 'utf8'), before);
  harness.store.adjustPoints('guild', '02', 'add', 100, 'owner', 'win');
  const fresh = harness.createInteraction('포인트랭킹');
  await harness.interact(fresh);
  assert.match(fresh.deliveries.at(-1).payload.files[0].description, /1위 멤버 02 200P/);
  let edits = 0;
  harness.store.getGuildRanking = () => { throw new Error('Unavailable'); };
  const failure = harness.createInteraction('포인트랭킹');
  failure.isButton = () => true;
  failure.customId = 'points-rank:1';
  failure.message = { async edit() { edits += 1; } };
  await harness.interact(failure);
  assert.equal(edits, 0);
  assert.ok(failure.deliveries.every((delivery) => delivery.ephemeral));
  assert.match(failure.replies[0].content, /조회하는 중 오류/);
});

test('point cards support large balances and long Korean names', async () => {
  const png = await renderLeaderboardCard({
    entries: [{ userId: 'viewer', rank: 1, balance: Number.MAX_SAFE_INTEGER,
      profile: { displayName: '아주긴한국어닉네임도포인트랭킹카드영역안에표시됩니다' } }],
    total: BigInt(Number.MAX_SAFE_INTEGER), page: 1, pageCount: 1, viewerId: 'viewer', metric: 'points',
  });
  const image = await loadImage(png);
  assert.equal(image.width, 960);
  assert.equal(image.height, 284);
});

test('points ranking requires a guild', async (t) => {
  const harness = setup(t);
  const dm = harness.createInteraction('포인트랭킹');
  dm.guild = null;
  await harness.interact(dm);
  assert.equal(dm.deliveries[0].ephemeral, true);
  assert.match(dm.replies[0].content, /서버에서만/);
});
