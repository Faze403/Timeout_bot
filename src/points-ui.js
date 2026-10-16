const { EmbedBuilder, MessageFlags, SlashCommandBuilder, escapeMarkdown } = require('discord.js');
const { resolveProfile, navigation, sendCard } = require('./stats-ui');
const { renderLeaderboardCard } = require('./stats-cards');

const POINTS_LEADERBOARD_COMMAND = new SlashCommandBuilder().setName('포인트랭킹')
  .setDescription('이 서버의 현재 보유 포인트 순위를 확인합니다. 동률은 공동 순위입니다.')
  .setDefaultMemberPermissions(null).setDMPermission(false)
  .addIntegerOption((option) => option.setName('페이지').setDescription('확인할 페이지 (페이지당 10명)').setMinValue(1));
const isPointsLeaderboardButton = (id) => /^points-rank:[1-9]\d{0,8}$/.test(id ?? '');
const number = (value) => value.toLocaleString('ko-KR');
const PAGE_SIZE = 10;

async function handlePointsLeaderboard(interaction, store, { logger = console } = {}) {
  try {
    // Start privately, including page buttons: errors must not replace a public board.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guild) {
      await interaction.editReply({ content: '이 명령어는 서버에서만 사용할 수 있습니다.' });
      return;
    }
    const isButton = interaction.isButton?.() ?? false;
    const { total, entries } = store.getGuildRanking(interaction.guild.id);
    const pageCount = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
    const page = isButton ? Number(interaction.customId.split(':')[1]) : interaction.options.getInteger('페이지') ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > pageCount) {
      await interaction.editReply({ content: `페이지는 1부터 ${pageCount}까지 선택할 수 있습니다.` });
      return;
    }
    const pageEntries = entries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const profiles = await Promise.all(pageEntries.map((entry) => resolveProfile(interaction, entry.userId)));
    const rows = pageEntries.map((entry, index) => ({ ...entry, profile: profiles[index] }));
    const viewer = entries.find((entry) => entry.userId === interaction.user.id);
    const viewerSummary = viewer ? `내 순위: ${viewer.rank}위 · ${number(viewer.balance)}P` : '내 포인트 기록이 아직 없습니다.';
    const lines = rows.map((entry) => `**${entry.rank}위** · ${escapeMarkdown(entry.profile.displayName)} · **${number(entry.balance)}P**`);
    const embed = new EmbedBuilder().setTitle('포인트 랭킹').setColor(0x5865F2)
      .setDescription([
        `서버 보유 포인트 합계: **${number(total)}P**`, `기록된 유저: **${entries.length}명**`, viewerSummary, '',
        ...(lines.length ? lines : ['아직 포인트 기록이 없습니다.']),
      ].join('\n')).setFooter({ text: `${page}/${pageCount} 페이지 · 현재 잔액 기준 · 동률은 공동 순위` });
    if (!isButton) {
      // Resolve the deferred response before publishing a separate public follow-up.
      await interaction.editReply({ content: '포인트 랭킹을 채널에 표시합니다.' });
    }
    await sendCard(interaction, {
      embed, logger, filename: 'points-leaderboard.png', components: navigation(page, pageCount, 'points-rank'),
      alt: `서버 보유 ${number(total)}P · ${entries.length}명 · ${page}/${pageCount} 페이지 · ${viewerSummary}\n${rows.map((entry) => `${entry.rank}위 ${entry.profile.displayName} ${number(entry.balance)}P`).join('\n') || '아직 포인트 기록이 없습니다.'}`,
      render: () => renderLeaderboardCard({ entries: rows, total, page, pageCount, viewerId: interaction.user.id, metric: 'points' }),
      send: (payload) => isButton ? interaction.message.edit(payload) : interaction.followUp({ ...payload, flags: 0 }),
    });
    try { await interaction.deleteReply(); } catch (error) {
      logger.error('Failed to remove private points ranking acknowledgement:', error);
    }
  } catch (error) {
    logger.error('Failed to show points ranking:', error);
    const payload = { content: '포인트 랭킹을 조회하는 중 오류가 발생했습니다.', allowedMentions: { parse: [] } };
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    } catch (replyError) { logger.error('Failed to send points ranking error:', replyError); }
  }
}

module.exports = { POINTS_LEADERBOARD_COMMAND, isPointsLeaderboardButton, handlePointsLeaderboard };
