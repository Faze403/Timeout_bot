const {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle,
  EmbedBuilder, MessageFlags, PermissionFlagsBits, escapeMarkdown,
} = require('discord.js');
const { renderPersonalCard, renderLeaderboardCard, cleanText } = require('./stats-cards');
const { emptyWeapon, WEAPON_NAME, weaponSalePrice } = require('./weapon-rules');

const PAGE_SIZE = 10;
const number = (value) => value.toLocaleString('ko-KR');
const isLeaderboardButton = (id) => /^timeout-rank:[1-9]\d{0,8}$/.test(id);

function profileFrom(userId, member, user) {
  const avatarOptions = { extension: 'png', size: 256 };
  return {
    userId,
    displayName: cleanText(member?.displayName ?? member?.nick ?? user?.globalName ?? user?.username ?? user?.tag ?? `유저 ${userId}`),
    avatarURL: member?.displayAvatarURL?.(avatarOptions) ?? user?.displayAvatarURL?.(avatarOptions) ?? null,
  };
}

async function resolveProfile(interaction, userId) {
  if (userId === interaction.user.id) return profileFrom(userId, interaction.member, interaction.user);
  let member = interaction.guild.members.cache?.get(userId);
  if (!member) {
    try { member = await interaction.guild.members.fetch(userId); } catch { /* A former member still has a record. */ }
  }
  let user = member?.user ?? interaction.client?.users.cache?.get(userId);
  if (!user && !member?.displayName) {
    try { user = await interaction.client?.users.fetch(userId); } catch { /* Use an identifiable fallback. */ }
  }
  return profileFrom(userId, member, user);
}

function navigation(page, pageCount, prefix = 'timeout-rank') {
  if (pageCount <= 1) return [];
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${prefix}:${Math.max(1, page - 1)}`)
      .setLabel('이전 페이지').setStyle(ButtonStyle.Secondary).setDisabled(page === 1),
    new ButtonBuilder().setCustomId(`${prefix}:${Math.min(pageCount, page + 1)}`)
      .setLabel('다음 페이지').setStyle(ButtonStyle.Secondary).setDisabled(page === pageCount),
  )];
}

function textPayload(interaction, embed, components) {
  if (interaction.appPermissions?.has(PermissionFlagsBits.EmbedLinks) === false) {
    const data = embed.toJSON();
    return {
      content: [data.title, data.description, ...(data.fields ?? []).map((field) => `${field.name}: ${field.value}`), data.footer?.text].filter(Boolean).join('\n'),
      embeds: [], files: [], components, allowedMentions: { parse: [] },
    };
  }
  return { embeds: [embed], files: [], components, allowedMentions: { parse: [] } };
}

async function sendCard(interaction, { embed, render, filename, alt, components = [], logger,
  send = (payload) => interaction.editReply(payload) }) {
  const fallback = textPayload(interaction, embed, components);
  if (interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles) === false
    || interaction.appPermissions?.has(PermissionFlagsBits.EmbedLinks) === false) {
    await send({ ...fallback, attachments: [] });
    return;
  }
  try {
    const image = await render();
    const file = new AttachmentBuilder(image, { name: filename, description: alt.slice(0, 1024) });
    const imageEmbed = new EmbedBuilder().setColor(0x5865F2)
      .setTitle(embed.data.title).setImage(`attachment://${filename}`);
    await send({ embeds: [imageEmbed], files: [file], attachments: [], components, allowedMentions: { parse: [] } });
  } catch (error) {
    logger.error('Failed to show timeout image card; falling back to text:', error);
    await send({ ...fallback, attachments: [] });
  }
}

async function handleStatsInteraction(interaction, store, { logger = console, economyStore } = {}) {
  try {
    if (!interaction.guild) {
      await interaction.reply({ content: '이 명령어는 서버에서만 사용할 수 있습니다.', flags: MessageFlags.Ephemeral });
      return;
    }
    const { total, entries } = store.getGuildStats(interaction.guild.id);
    const isButton = interaction.isButton?.() ?? false;
    const isPersonal = !isButton && interaction.commandName === '내프로필';
    const pageCount = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
    const requestedPage = isPersonal ? 1 : isButton
      ? Number(interaction.customId.split(':')[1]) : interaction.options.getInteger('페이지') ?? 1;
    if (!Number.isInteger(requestedPage) || requestedPage < 1 || requestedPage > pageCount) {
      await interaction.reply({ content: `페이지는 1부터 ${pageCount}까지 선택할 수 있습니다.`, flags: MessageFlags.Ephemeral });
      return;
    }
    // Acknowledge immediately, before profile requests and image generation.
    if (isButton) await interaction.deferUpdate();
    else await interaction.deferReply();

    if (isPersonal) {
      const profile = await resolveProfile(interaction, interaction.user.id);
      const entry = entries.find(({ userId }) => userId === interaction.user.id);
      const count = entry?.count ?? 0;
      const rankLabel = entry ? `${entry.rank}위 / ${entries.length}명` : '아직 기록이 없습니다.';
      const weapon = economyStore?.getWeapon?.(interaction.guild.id, interaction.user.id, count)
        ?? { ...emptyWeapon(), timeoutsAvailable: count };
      const balance = economyStore?.getWallet?.(interaction.guild.id, interaction.user.id)?.balance ?? 0;
      const weaponServiceClosed = economyStore?.weaponServiceClosed;
      const weaponDetail = weaponServiceClosed ? '강화 종료 기록'
        : weapon.level ? `판매가: ${number(weaponSalePrice(weapon.level))}P` : '0강은 판매 불가';
      const title = `${profile.displayName}님의 프로필`;
      const embed = new EmbedBuilder().setTitle(title).setColor(0x5865F2)
        .setDescription(`**${WEAPON_NAME} +${weapon.level}강**\n`
          + `누적 랜덤 타임아웃 횟수: **${number(count)}회**\n`
          + `포인트: **${number(balance)}P** · ${weaponDetail}`)
        .addFields(
          { name: '서버 내 순위', value: rankLabel, inline: true },
        );
      if (profile.avatarURL) embed.setThumbnail(profile.avatarURL);
      await sendCard(interaction, {
        embed, logger, filename: 'weapon-profile.png',
        alt: `${title} · ${WEAPON_NAME} +${weapon.level}강 · 누적 랜덤 타임아웃 ${number(count)}회 · 서버 내 ${rankLabel} · 포인트 ${number(balance)}P · ${weaponDetail}`,
        render: () => renderPersonalCard({ profile, count, rank: entry?.rank, weapon, balance, weaponServiceClosed }),
      });
      return;
    }

    const pageEntries = entries.slice((requestedPage - 1) * PAGE_SIZE, requestedPage * PAGE_SIZE);
    const profiles = await Promise.all(pageEntries.map((entry) => resolveProfile(interaction, entry.userId)));
    const rows = pageEntries.map((entry, index) => ({ ...entry, profile: profiles[index] }));
    const lines = rows.map((entry) => `**${entry.rank}위** · ${escapeMarkdown(entry.profile.displayName)} · **${number(entry.count)}회**`);
    const embed = new EmbedBuilder().setTitle('타임아웃 리더보드').setColor(0x5865F2)
      .setDescription([
        `서버 누적 랜덤 타임아웃: **${number(total)}회**`, `기록된 유저: **${entries.length}명**`, '',
        ...(lines.length ? lines : ['아직 랜덤 타임아웃 기록이 없습니다.']),
      ].join('\n')).setFooter({ text: `${requestedPage}/${pageCount} 페이지` });
    await sendCard(interaction, {
      embed, logger, filename: 'timeout-leaderboard.png', components: navigation(requestedPage, pageCount),
      alt: `서버 누적 ${number(total)}회 · ${entries.length}명 · ${requestedPage}/${pageCount} 페이지\n${rows.map((entry) => `${entry.rank}위 ${entry.profile.displayName} ${number(entry.count)}회`).join('\n') || '아직 랜덤 타임아웃 기록이 없습니다.'}`,
      render: () => renderLeaderboardCard({ entries: rows, total, page: requestedPage, pageCount, viewerId: interaction.user.id }),
    });
  } catch (error) {
    logger.error('Failed to show timeout stats:', error);
    const content = '타임아웃 기록을 조회하는 중 오류가 발생했습니다.';
    if (interaction.deferred) await interaction.editReply({ content, embeds: [], files: [], attachments: [], components: [] });
    else if (!interaction.replied) await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }
}

module.exports = { handleStatsInteraction, isLeaderboardButton, resolveProfile, navigation, sendCard };
