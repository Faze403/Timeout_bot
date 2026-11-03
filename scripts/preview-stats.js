const fs = require('node:fs/promises');
const path = require('node:path');
const { renderPersonalCard, renderLeaderboardCard } = require('../src/stats-cards');

// Fictional records for visual review, never loaded into the real statistics store.
async function main() {
  const outputDir = path.resolve(__dirname, '..', 'data', 'ui-preview');
  await fs.mkdir(outputDir, { recursive: true });
  const names = ['별빛', '노을', '민트초코', '달빛산책', '고양이집사', '하루', '도토리', '구름', '잠깐쉬는중', '봄날'];
  const counts = [128, 96, 84, 84, 61, 53, 47, 32, 19, 12];
  let previousCount;
  let rank = 0;
  const entries = names.map((displayName, index) => {
    if (counts[index] !== previousCount) rank += 1;
    previousCount = counts[index];
    return {
      userId: String(index + 1), count: counts[index], rank,
      profile: {
        displayName, username: `sample_${index + 1}`,
        avatarURL: `https://cdn.discordapp.com/embed/avatars/${index % 6}.png`,
      },
    };
  });
  const remainingCounts = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1, 1];
  const total = [...counts, ...remainingCounts].reduce((sum, count) => sum + count, 0);
  const personal = await renderPersonalCard({
    profile: entries[4].profile, count: 61, rank: entries[4].rank,
    weapon: { level: 16, attempts: 72, timeoutsSpent: 4, timeoutsAvailable: 57 }, balance: 123_456_789,
  });
  const leaderboard = await renderLeaderboardCard({
    guildName: '타임아웃 라운지', entries, total, userCount: 23, page: 1, pageCount: 3, viewerId: '5',
  });
  const empty = await renderPersonalCard({
    profile: { displayName: '처음 오신 분', username: 'new_member' },
    count: 0,
    weapon: { level: 0, attempts: 0, timeoutsSpent: 0, timeoutsAvailable: 0 },
  });
  const longName = await renderPersonalCard({
    profile: { displayName: '한글닉네임이아주길어도카드영역을벗어나지않아야합니다', username: 'a_very_long_username_for_layout_review' },
    count: 999999, rank: 123456,
    weapon: { level: 20, attempts: 999999, timeoutsSpent: 999999, timeoutsAvailable: 0 }, balance: Number.MAX_SAFE_INTEGER,
  });
  const emptyLeaderboard = await renderLeaderboardCard({
    guildName: '타임아웃 라운지', entries: [], total: 0, userCount: 0, page: 1, pageCount: 1, viewerId: '5',
  });
  const pointBalances = [100_000, 32_500, 10_000, 10_000, 5_800, 1_200, 500, 200, 100, 0];
  const pointEntries = entries.map((entry, index) => ({ ...entry, balance: pointBalances[index] }));
  const pointsLeaderboard = await renderLeaderboardCard({
    entries: pointEntries, total: pointBalances.reduce((sum, value) => sum + BigInt(value), 0n),
    page: 1, pageCount: 1, viewerId: '5', metric: 'points',
  });
  const emptyPointsLeaderboard = await renderLeaderboardCard({
    entries: [], total: 0n, page: 1, pageCount: 1, metric: 'points',
  });
  const largePointsLeaderboard = await renderLeaderboardCard({
    entries: [{ userId: '1', rank: 1, balance: Number.MAX_SAFE_INTEGER,
      profile: { displayName: '한글닉네임이아주길어도포인트와겹치지않아야합니다' } }],
    total: BigInt(Number.MAX_SAFE_INTEGER), page: 1, pageCount: 1, viewerId: '1', metric: 'points',
  });
  for (const [filename, buffer] of [
    ['personal.png', personal], ['leaderboard.png', leaderboard], ['empty.png', empty],
    ['long-name.png', longName], ['empty-leaderboard.png', emptyLeaderboard],
    ['points-leaderboard.png', pointsLeaderboard], ['empty-points-leaderboard.png', emptyPointsLeaderboard],
    ['large-points-leaderboard.png', largePointsLeaderboard],
  ]) {
    const target = path.join(outputDir, filename);
    await fs.writeFile(target, buffer);
    console.log(target);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
