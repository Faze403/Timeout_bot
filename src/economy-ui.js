const { randomInt, randomUUID } = require('node:crypto');
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder, escapeMarkdown,
} = require('discord.js');
const { RULES, DRAW_PRIZES, ownerPrizePoints, withMemberLock, withMemberLocks } = require('./economy-rules');
const { drawPrizeCounts } = require('./draw-sampler');
const { EconomyError } = require('./economy-store');
const { POINTS_LEADERBOARD_COMMAND, isPointsLeaderboardButton, handlePointsLeaderboard } = require('./points-ui');
const { parseCoinQuantity, formatHundredths } = require('./coin-amounts');

const POINT_ADMIN_ACTIONS = { 포인트추가: 'add', 포인트차감: 'remove', 포인트설정: 'set' };
const pointActionNames = { add: '추가', remove: '차감', set: '설정' };
const POINT_ADMIN_COMMANDS = Object.entries(POINT_ADMIN_ACTIONS).map(([name, action]) =>
  new SlashCommandBuilder().setName(name).setDescription(`서버장 전용: 지정한 유저의 포인트를 ${pointActionNames[action]}합니다.`)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((option) => option.setName('유저').setDescription('포인트를 변경할 서버 유저').setRequired(true))
    .addIntegerOption((option) => option.setName('금액').setDescription(action === 'set' ? '변경 후 최종 잔액 (0 이상)' : '추가·차감할 금액 (1 이상)')
      .setMinValue(action === 'set' ? 0 : 1).setMaxValue(Number.MAX_SAFE_INTEGER).setRequired(true))
    .addStringOption((option) => option.setName('사유').setDescription('거래 내역에 남길 변경 사유 (선택)').setMaxLength(200)));

const ECONOMY_COMMANDS = [
  new SlashCommandBuilder().setName('출석').setDescription('하루 한 번 출석하고 100P를 받습니다. (한국 시간 기준)'),
  new SlashCommandBuilder().setName('포인트').setDescription('내 포인트, 사면권, 최근 거래와 식사·게임권 당첨 기록을 확인합니다.'),
  POINTS_LEADERBOARD_COMMAND,
  ...POINT_ADMIN_COMMANDS,
  new SlashCommandBuilder().setName('포인트전달').setDescription('같은 서버의 다른 유저에게 내 포인트를 수수료 없이 전달합니다.')
    .addUserOption((option) => option.setName('유저').setDescription('포인트를 받을 서버 유저').setRequired(true))
    .addIntegerOption((option) => option.setName('금액').setDescription('전달할 포인트 (1 이상)')
      .setMinValue(1).setMaxValue(Number.MAX_SAFE_INTEGER).setRequired(true)),
  new SlashCommandBuilder().setName('도박').setDescription('동전 앞·뒤 맞히기: 50% 확률로 베팅액의 2배를 받습니다.')
    .addIntegerOption((option) => option.setName('금액').setDescription('베팅할 포인트')
      .setMinValue(RULES.minimumBet).setMaxValue(RULES.maximumBet).setRequired(true))
    .addStringOption((option) => option.setName('선택').setDescription('앞 또는 뒤를 선택하세요.')
      .addChoices({ name: '앞', value: 'heads' }, { name: '뒤', value: 'tails' }).setRequired(true)),
  new SlashCommandBuilder().setName('뽑기').setDescription('1회 100P. 보유 포인트로 가능한 만큼 연차를 입력하고 확률 확인 후 진행합니다.')
    .addIntegerOption((option) => option.setName('연차').setDescription('뽑을 횟수 (예: 10, 90). 생략하면 1회, 보유 포인트만큼 가능')
      .setMinValue(1).setMaxValue(Math.floor(Number.MAX_SAFE_INTEGER / RULES.drawCost))),
  new SlashCommandBuilder().setName('뽑기확률').setDescription('뽑기의 가격, 보상과 정확한 확률을 확인합니다.'),
  new SlashCommandBuilder().setName('경품').setDescription('서버장이 게임권 지급과 미처리 타임아웃을 관리합니다.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((sub) => sub.setName('목록').setDescription('지급 대기 경품을 확인합니다.')
      .addIntegerOption((option) => option.setName('페이지').setDescription('페이지당 10건').setMinValue(1)))
    .addSubcommand((sub) => sub.setName('처리').setDescription('게임권 지급 완료, 타임아웃 재시도 또는 비용 환불을 기록합니다.')
      .addStringOption((option) => option.setName('번호').setDescription('목록에 표시된 경품 번호').setRequired(true))
      .addStringOption((option) => option.setName('처리').setDescription('게임권은 실제 선물 후 지급 완료를 선택하세요.')
        .addChoices({ name: '식사·스팀 경품 이행 완료', value: 'fulfilled' },
          { name: '타임아웃 적용 재시도', value: 'retry' }, { name: '미처리 타임아웃 비용 환불', value: 'refunded' })
        .setRequired(true))),
];
for (const command of ECONOMY_COMMANDS) {
  command.setDMPermission(false);
  if (command.name !== '경품' && !Object.hasOwn(POINT_ADMIN_ACTIONS, command.name)) command.setDefaultMemberPermissions(null);
}
const commandNames = new Set(ECONOMY_COMMANDS.map((command) => command.name));
const isEconomyButton = (id) => /^economy:(draw|cancel):[\w-]+$/.test(id ?? '');
const number = (value) => value.toLocaleString('ko-KR');
const transactionNames = { attendance: '출석', 'timeout-reward': '타임아웃 위로금',
  gamble: '도박', draw: '뽑기', 'shield-use': '사면권 사용', 'prize-settle': '경품 처리',
  'admin-add': '서버장 포인트 추가', 'admin-remove': '서버장 포인트 차감', 'admin-set': '서버장 포인트 설정',
  'transfer-out': '포인트 전달', 'transfer-in': '포인트 받음',
  'stock-buy': '코인 매수', 'stock-sell': '코인 매도',
  'draw-steal': '뽑기로 포인트 뺏김', 'draw-robbed': '뽑기로 포인트 받음' };
const eventDescriptions = {
  meal: '뽑은 분이 앵무새에게 식사를 사드립니다',
  steal: '다른 포인트 보유자 1명의 잔액 20%를 가져옵니다',
  robbed: '다른 유저 1명에게 내 잔액 20%를 뺏깁니다',
  'random-timeout': '본인을 제외한 랜덤 유저에게 1분 타임아웃',
};
const eventNotice = '포인트 감소·이동은 비용과 보상 정산 후 잔액 기준이며 소수점은 버립니다. 연차는 감소(10→20→50→100%) → 뺏기 → 강탈 순서로 횟수만큼 적용합니다. 대상이 없으면 해당 효과만 생략합니다. 식사권은 뽑은 분이 사드리는 상품입니다.';
const prizeName = (prize) => ({ timeout: '24시간 타임아웃', 'random-timeout': '랜덤 1분 타임아웃',
  meal: '앵무새와 한끼 식사권', steam: '스팀 1만 원 게임권' })[prize.type];
function receiptText(receipt) {
  const counterparty = receipt.counterpartyId ? ` · 상대: <@${receipt.counterpartyId}>` : '';
  const actor = receipt.actorId && receipt.type.startsWith('admin-') ? ` · 서버장: <@${receipt.actorId}>` : '';
  // Leave room for five receipts within Discord's 2,000-character message limit.
  const reason = receipt.reason ? `\n  사유: ${escapeMarkdown(receipt.reason.slice(0, 80))}${receipt.reason.length > 80 ? '…' : ''}` : '';
  const count = receipt.type === 'draw' && receipt.count > 1 ? ` ${number(receipt.count)}연차` : '';
  const stock = receipt.type.startsWith('stock-')
    ? ` · ${require('./stock-market').findStock(receipt.stockId)?.name ?? receipt.stockId} ${formatHundredths(receipt.quantityUnits ?? parseCoinQuantity(receipt.quantity))}개 × ${number(receipt.price)}P` : '';
  return `• ${transactionNames[receipt.type] ?? '거래'}${count} ${receipt.delta >= 0 ? '+' : ''}${number(receipt.delta)}P → ${number(receipt.balance)}P${stock}${counterparty}${actor}${reason}`;
}
const probabilityText = (isOwner = false) => DRAW_PRIZES.map((prize) => {
  const ownerPoints = isOwner ? ownerPrizePoints(prize.id) : 0;
  const description = ownerPoints ? `${prize.name} → ${number(ownerPoints)}P 지급 (서버장 대체 보상)`
    : `${prize.name}${prize.multiplier ? ` (${number(RULES.drawCost * prize.multiplier)}P 지급)`
      : prize.lossPercent ? ` (내 포인트 ${prize.lossPercent}% 감소)`
        : eventDescriptions[prize.id] ? ` (${eventDescriptions[prize.id]})` : ''}`;
  return `• ${prize.percent} — ${description}`;
}).join('\n');

function createEconomyHandler(store, { randomInteger = randomInt, now = () => new Date(), logger = console } = {}) {
  const confirmations = new Map();

  async function respond(interaction, content, { components = [], privateReply = false } = {}) {
    const payload = { content, components, allowedMentions: { parse: [] } };
    if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
    return interaction.reply({ ...payload, ...(privateReply ? { flags: MessageFlags.Ephemeral } : {}) });
  }

  async function publishResult(interaction, content, privateNotice) {
    // Resolve the deferred private response before sending a public follow-up;
    // Discord otherwise treats the first follow-up as an edit of that response.
    if (!interaction.replied) await respond(interaction, '처리가 완료되었습니다. 결과를 채널에 공개합니다.');
    await interaction.followUp({ content, flags: 0, allowedMentions: { parse: [] } });
    if (privateNotice) {
      await respond(interaction, privateNotice, { privateReply: true });
    } else {
      try { await interaction.deleteReply(); } catch (error) {
        logger.error('Failed to remove private economy acknowledgement:', error);
      }
    }
  }

  function assertPointOwner(interaction) {
    if (interaction.user.id !== interaction.guild.ownerId) throw new EconomyError('포인트 추가·차감·설정은 서버장만 사용할 수 있습니다.');
  }

  async function handlePointCommand(interaction) {
    const action = POINT_ADMIN_ACTIONS[interaction.commandName];
    if (action) assertPointOwner(interaction);
    const target = interaction.options.getUser('유저', true);
    if (target.bot) throw new EconomyError('봇의 포인트는 변경하거나 전달할 수 없습니다.');
    if (!action && target.id === interaction.user.id) throw new EconomyError('자기 자신에게는 포인트를 전달할 수 없습니다.');
    try {
      const member = await interaction.guild.members.fetch({ user: target.id, force: true });
      if (!member) throw new EconomyError('현재 이 서버에 있는 유저를 선택해 주세요.');
      if (member.user.bot) throw new EconomyError('봇의 포인트는 변경하거나 전달할 수 없습니다.');
    } catch (error) {
      if ([10007, 10013].includes(error.code)) throw new EconomyError('현재 이 서버에 있는 유저를 선택해 주세요.');
      throw error;
    }
    const amount = interaction.options.getInteger('금액', true);
    const guildId = interaction.guild.id;
    const userId = interaction.user.id;
    if (action) {
      const reason = interaction.options.getString('사유') ?? '';
      await withMemberLock(guildId, target.id, async () => {
        assertPointOwner(interaction);
        const result = store.adjustPoints(guildId, target.id, action, amount, userId, interaction.id, now(), reason);
        await respond(interaction, `<@${target.id}> 포인트 ${pointActionNames[action]} 완료: **${number(amount)}P**\n잔액: ${number(result.previousBalance)}P → **${number(result.balance)}P**${reason ? `\n사유: ${escapeMarkdown(reason)}` : ''}`);
      });
    } else {
      await withMemberLocks(guildId, [userId, target.id], async () => {
        const result = store.transferPoints(guildId, userId, target.id, amount, interaction.id, now());
        await respond(interaction, `<@${target.id}>님에게 **${number(amount)}P**를 전달했습니다. (수수료 없음)\n내 잔액: **${number(result.balance)}P**\n양쪽의 /포인트 최근 거래에 기록했습니다.`);
      });
    }
  }

  async function drawMember(interaction) {
    if (interaction.user.id === interaction.guild.ownerId) return null;
    const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    if (member.id === interaction.guild.ownerId) return null;
    if (!member.moderatable) {
      throw new EconomyError('본인 24시간 타임아웃 상품 때문에, 봇이 타임아웃할 수 있는 유저만 뽑기에 참여할 수 있습니다. 관리자·봇보다 높은 역할은 참여할 수 없습니다.');
    }
    if (member.isCommunicationDisabled()) throw new EconomyError('현재 타임아웃 중에는 뽑기에 참여할 수 없습니다.');
    return member;
  }

  async function drawTargets(interaction, counts) {
    if (!counts.steal && !counts.robbed && !counts['random-timeout']) return { memberIds: [], timeoutMemberIds: [] };
    const members = new Map();
    let after;
    try {
      while (true) {
        const page = await interaction.guild.members.list({ limit: 1000, after, cache: false });
        for (const member of page.values()) members.set(member.id, member);
        if (page.size < 1000) break;
        const next = page.last().id;
        if (next === after) throw new Error('Member pagination did not advance.');
        after = next;
      }
    } catch (error) {
      logger.error('Failed to list draw event candidates:', error);
      throw new EconomyError('랜덤 대상을 위한 서버 멤버 목록을 조회하지 못했습니다. Discord 개발자 포털의 Bot → Server Members Intent 설정을 확인해 주세요. 포인트는 사용하지 않았습니다.');
    }
    const others = [...members.values()].filter((member) => !member.user.bot && member.id !== interaction.user.id);
    return { memberIds: others.map((member) => member.id),
      timeoutMemberIds: counts['random-timeout'] ? others.filter((member) => member.id !== interaction.guild.ownerId && member.moderatable)
        .map((member) => member.id) : [] };
  }

  function pointEventText(result) {
    return result.events.map((event) => {
      const name = DRAW_PRIZES.find((prize) => prize.id === event.id).name;
      if (!event.targets) return `${name}: **-${number(event.amount)}P**`;
      const sign = event.id === 'steal' ? '+' : '-';
      const targets = event.targets.slice(0, 3).map((target) => `<@${target.userId}> ${number(target.amount)}P`).join(', ');
      return `${name}: **${sign}${number(event.amount)}P**${targets ? ` (${targets}${event.targets.length > 3 ? ' 외' : ''})` : ''}${event.noEffect ? ` · 효과 없음 ${number(event.noEffect)}회(대상 없음/1P 미만)` : ''}`;
    }).join('\n');
  }

  async function applyRandomTimeouts(interaction, result) {
    const applied = [];
    const failed = [];
    let expired = 0;
    for (const entry of result.randomTimeouts) {
      const prize = store.getPrizes(interaction.guild.id).find((item) => item.id === entry.prizeId);
      try {
        const status = await applyTimeoutPrize(interaction.guild, prize);
        if (status === 'fulfilled') applied.push(entry.targetId);
        if (status === 'expired') expired += 1;
      } catch (error) {
        logger.error(`Failed to apply random timeout prize ${prize.id}:`, error);
        failed.push(prize.id);
      }
    }
    let detail = applied.length ? `\n랜덤 1분 타임아웃: ${applied.slice(0, 3).map((id) => `<@${id}>`).join(', ')}${applied.length > 3 ? ` 외 ${number(applied.length - 3)}명` : ''}에게 적용했습니다. 같은 대상의 당첨 시간은 중첩되지 않습니다.` : '';
    if (result.randomTimeoutNoTarget) detail += '\n본인을 제외한 타임아웃 가능 유저가 없어 랜덤 타임아웃 효과를 생략했습니다.';
    if (failed.length) detail += `\n랜덤 타임아웃 ${number(failed.length)}건은 적용 대기 중입니다.`;
    if (expired) detail += `\n랜덤 타임아웃 ${number(expired)}건은 원래 종료 시각이 지나 만료 처리했습니다.`;
    return { detail, privateNotice: failed.length
      ? `랜덤 타임아웃 적용 대기 ${number(failed.length)}건이 저장됐습니다. 서버장은 /경품 목록에서 재시도 또는 해당 당첨분 비용 환불을 처리할 수 있습니다.\n번호: ${failed.slice(0, 3).map((id) => `\`${id}\``).join(', ')}` : '' };
  }

  async function applyTimeoutPrize(guild, prize, member) {
    if (prize.endsAt <= now().getTime()) {
      store.settlePrize(guild.id, prize.id, 'expired', 'bot', now());
      return 'expired';
    }
    const targetId = prize.targetId ?? prize.userId;
    const target = member?.id === targetId ? member : await guild.members.fetch({ user: targetId, force: true });
    // A crash after the Discord call can leave a pending record. Its absolute deadline
    // makes replay idempotent, and a longer existing moderation timeout is preserved.
    if ((target.communicationDisabledUntilTimestamp ?? 0) < prize.endsAt) {
      if (!target.moderatable) throw new EconomyError('봇의 권한 또는 역할 순서 때문에 타임아웃을 적용할 수 없습니다.');
      await target.disableCommunicationUntil(prize.endsAt, `앵무새의 ${prizeName(prize)} 뽑기 (${prize.id})`);
    }
    store.settlePrize(guild.id, prize.id, 'fulfilled', 'bot', now());
    return 'fulfilled';
  }

  async function recoverTimeoutPrizes(guild) {
    for (const prize of store.getPrizes(guild.id, { pendingOnly: true }).filter((entry) => ['timeout', 'random-timeout'].includes(entry.type))) {
      await withMemberLocks(guild.id, [prize.userId, prize.targetId ?? prize.userId], async () => {
        const current = store.getPrizes(guild.id, { pendingOnly: true }).find((entry) => entry.id === prize.id);
        if (!current) return;
        try { await applyTimeoutPrize(guild, current); } catch (error) {
          logger.error(`Failed to recover timeout prize ${prize.id}:`, error);
        }
      });
    }
  }

  async function handlePrizeCommand(interaction) {
    if (interaction.user.id !== interaction.guild.ownerId) throw new EconomyError('경품 관리는 서버장만 사용할 수 있습니다.');
    const guildId = interaction.guild.id;
    if (interaction.options.getSubcommand() === '목록') {
      const prizes = store.getPrizes(guildId, { pendingOnly: true });
      const page = interaction.options.getInteger('페이지') ?? 1;
      const pages = Math.max(1, Math.ceil(prizes.length / 10));
      if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new EconomyError(`페이지는 1~${pages}로 입력해 주세요.`);
      const lines = prizes.slice((page - 1) * 10, page * 10).map((prize) =>
        `${prizeName(prize)} × ${number(prize.quantity ?? 1)} · <@${prize.userId}>${prize.targetId ? ` → <@${prize.targetId}>` : ''}\n번호: \`${prize.id}\` · ${prize.createdAt}`);
      await respond(interaction, `**지급 대기 경품 (${page}/${pages})**\n${lines.join('\n\n') || '대기 중인 경품이 없습니다.'}\n\n게임권은 앵탱이님이 실제 선물한 뒤, 식사권은 뽑은 분이 앵무새에게 식사를 사드린 뒤 이행 완료를 기록해 주세요.`);
      return;
    }
    const prizeId = interaction.options.getString('번호', true);
    const action = interaction.options.getString('처리', true);
    const prize = store.getPrizes(guildId, { pendingOnly: true }).find((entry) => entry.id === prizeId);
    if (!prize) throw new EconomyError('해당 번호의 지급 대기 경품을 찾을 수 없습니다.');
    await withMemberLocks(guildId, [prize.userId, prize.targetId ?? prize.userId], async () => {
      const current = store.getPrizes(guildId, { pendingOnly: true }).find((entry) => entry.id === prizeId);
      if (!current) throw new EconomyError('이미 처리된 경품입니다.');
      const isTimeout = ['timeout', 'random-timeout'].includes(current.type);
      if (action === 'retry' && isTimeout) {
        const status = await applyTimeoutPrize(interaction.guild, current);
        await respond(interaction, status === 'expired' ? '원래 타임아웃 종료 시각이 지나 만료 처리했습니다.' : `<@${current.targetId ?? current.userId}>에게 원래 종료 시각까지 타임아웃을 적용했습니다.`);
      } else if ((action === 'fulfilled' && ['steam', 'meal'].includes(current.type)) || (action === 'refunded' && isTimeout)) {
        const result = store.settlePrize(guildId, prizeId, action, interaction.user.id, now());
        await respond(interaction, action === 'fulfilled' ? `${current.type === 'meal' ? '식사권' : '스팀 게임권'} ${number(current.quantity ?? 1)}장 ${current.type === 'meal' ? '이행' : '지급'} 완료를 기록했습니다.`
          : `미처리 타임아웃을 취소하고 뽑기 비용 ${number(current.cost)}P를 환불했습니다. 잔액: ${number(result.balance)}P`);
      } else throw new EconomyError('식사·게임권은 이행 완료, 타임아웃은 재시도 또는 환불을 선택해 주세요.');
    });
  }

  async function performMultiDraw(interaction, confirmation, member, options) {
    const result = store.drawMany(interaction.guild.id, interaction.user.id, confirmation.count,
      interaction.id, now(), { ownerId: interaction.guild.ownerId, randomInteger, ...options });
    const lines = DRAW_PRIZES.filter((prize) => result.counts[prize.id] > 0).map((prize) => {
      const replacement = result.ownerReplacement ? ownerPrizePoints(prize.id) : 0;
      return `• ${prize.name}: **${number(result.counts[prize.id])}회**${replacement ? ` (서버장 대체 보상: 회당 ${number(replacement)}P)` : ''}`;
    });
    let detail = '';
    let privateNotice;
    if (result.prizeIds.timeout) {
      const prize = store.getPrizes(interaction.guild.id).find((entry) => entry.id === result.prizeIds.timeout);
      try {
        await applyTimeoutPrize(interaction.guild, prize, member);
        detail += '\n**뽑기를 돌린 본인에게 24시간 타임아웃을 적용했습니다.** 여러 번 당첨되어도 시간은 중첩되지 않습니다.';
      } catch (error) {
        logger.error(`Failed to apply timeout prize ${prize.id}:`, error);
        detail += '\n뽑기를 돌린 본인에게 24시간 타임아웃 당첨!';
        privateNotice = `본인 24시간 타임아웃에 당첨됐지만 적용을 완료하지 못했습니다. 모든 연차 결과는 저장됐으며 추가 도박·뽑기는 처리 전까지 제한됩니다.\n서버장은 /경품 처리에서 재시도 또는 타임아웃 당첨분 비용 ${number(prize.cost)}P 환불을 할 수 있습니다.\n번호: \`${prize.id}\``;
      }
    }
    if (result.prizeIds.steam) {
      detail += `\n🎮 앵탱이님, 스팀 1만 원 게임권 **${number(result.counts.steam)}장** 당첨입니다! 서버장은 /경품 목록에서 수량과 지급 대기 번호를 확인해 주세요.`;
    }
    if (result.prizeIds.meal) detail += `\n🍽️ 식사권 ${number(result.counts.meal)}장! **뽑은 분이 앵무새에게 식사를 사드려야 합니다.** /포인트와 /경품 목록에 기록했습니다.`;
    const randomTimeout = await applyRandomTimeouts(interaction, result);
    detail += randomTimeout.detail;
    privateNotice = [privateNotice, randomTimeout.privateNotice].filter(Boolean).join('\n\n');
    const events = pointEventText(result);
    const delta = result.net;
    await publishResult(interaction, `<@${interaction.user.id}> **앵무새의 뽑기 — ${number(result.count)}연차 결과**\n${lines.join('\n')}\n\n사용: **${number(result.cost)}P** · 포인트 보상: **${number(result.payout)}P**${events ? `\n${events}` : ''}\n순손익: ${delta >= 0 ? '+' : ''}${number(delta)}P · 잔액: **${number(result.balance)}P**${detail}`, privateNotice);
  }

  async function handleButton(interaction) {
    const [, action, nonce] = interaction.customId.split(':');
    const confirmation = confirmations.get(nonce);
    if (!confirmation || confirmation.expiresAt <= now().getTime()) {
      confirmations.delete(nonce);
      await respond(interaction, '만료되었거나 이미 사용한 뽑기입니다. /뽑기로 다시 시작해 주세요.', { privateReply: true });
      return;
    }
    if (confirmation.userId !== interaction.user.id || confirmation.guildId !== interaction.guild.id) {
      await respond(interaction, '뽑기를 시작한 본인만 이 버튼을 사용할 수 있습니다.', { privateReply: true });
      return;
    }
    // Consume before the first await, so duplicate button events cannot charge twice.
    confirmations.delete(nonce);
    await interaction.deferUpdate();
    if (action === 'cancel') { await respond(interaction, '뽑기를 취소했습니다. 포인트는 사용하지 않았습니다.'); return; }
    // The probability table and consent controls stay private. Publish only the
    // completed result in a separate follow-up after clearing the private controls.
    await respond(interaction, '뽑기를 진행하고 있습니다. 결과는 채널에 공개됩니다.');
    const cost = confirmation.count * RULES.drawCost;
    if (store.getWallet(interaction.guild.id, interaction.user.id).balance < cost) {
      throw new EconomyError('뽑기 포인트가 부족합니다. /출석으로 포인트를 받아 주세요.');
    }
    const drawnCounts = drawPrizeCounts(confirmation.count, randomInteger);
    const targets = await drawTargets(interaction, drawnCounts);
    const drawOptions = { drawnCounts, ...targets };
    // Acquire every affected wallet in one stable order, including the drawer.
    await withMemberLocks(interaction.guild.id, [interaction.user.id, ...targets.memberIds], async () => {
      const isOwner = interaction.user.id === interaction.guild.ownerId;
      if (confirmation.isOwner !== isOwner) {
        throw new EconomyError('서버장이 변경되어 뽑기 보상이 달라졌습니다. /뽑기로 새 확률표를 확인하고 다시 진행해 주세요.');
      }
      const member = await drawMember(interaction);
      if (isOwner !== (interaction.user.id === interaction.guild.ownerId)) {
        throw new EconomyError('서버장이 변경되어 뽑기 보상이 달라졌습니다. /뽑기로 새 확률표를 확인하고 다시 진행해 주세요.');
      }
      if (confirmation.count > 1) {
        await performMultiDraw(interaction, confirmation, member, drawOptions);
        return;
      }
      const result = store.drawMany(interaction.guild.id, interaction.user.id, 1,
        interaction.id ?? nonce, now(), { ownerId: interaction.guild.ownerId, randomInteger, ...drawOptions });
      const prize = DRAW_PRIZES.find((entry) => entry.id === result.prize);
      let detail;
      let privateNotice;
      if (result.ownerReplacement) {
        detail = `서버장 전용 대체 보상 **${number(result.payout)}P** 지급! (뽑기 비용 ${number(RULES.drawCost)}P 별도 차감)`;
      } else if (prize.id === 'blank') detail = '아무것도 얻지 못했습니다. 하지만 자유는 지켰습니다.';
      else if (prize.multiplier) detail = `${number(result.payout)}P 지급! (뽑기 비용 ${number(RULES.drawCost)}P 별도 차감)`;
      else if (prize.id === 'shield') detail = '다음 봇의 랜덤 타임아웃을 한 번 막는 사면권 1장을 받았습니다. 뽑기 벌칙과 서버장의 /to에는 적용되지 않습니다.';
      else if (prize.id === 'steam') detail = `앵탱이님, 지갑을 열어 주세요. 진짜 당첨자가 나왔습니다!\n1만 원 이내의 스팀 게임을 선물받을 수 있습니다.\n지급 대기 번호: \`${result.prizeId}\`\n당첨 기록은 저장됐습니다. 서버장은 /경품 목록에서 확인할 수 있습니다.`;
      else if (prize.id === 'meal') detail = '🍽️ **뽑은 분이 앵무새에게 식사를 사드려야 합니다!**\n식사 약속은 /포인트와 /경품 목록에 저장했습니다.';
      else if (result.events.length) detail = pointEventText(result);
      else if (prize.id === 'random-timeout') {
        const applied = await applyRandomTimeouts(interaction, result);
        detail = applied.detail.trim();
        privateNotice = applied.privateNotice;
      } else {
        const timeoutPrize = store.getPrizes(interaction.guild.id).find((entry) => entry.id === result.prizeId);
        try {
          await applyTimeoutPrize(interaction.guild, timeoutPrize, member);
          detail = '앵무새가 하루 동안 조용히 지낼 기회를 드립니다. **뽑기를 돌린 본인에게 24시간 타임아웃을 적용했습니다.**\n이 타임아웃에는 위로금이 지급되지 않습니다.';
        } catch (error) {
          logger.error(`Failed to apply timeout prize ${result.prizeId}:`, error);
          detail = '뽑기를 돌린 본인에게 24시간 타임아웃 당첨!';
          privateNotice = `본인 24시간 타임아웃에 당첨됐지만 적용을 완료하지 못했습니다. 당첨 기록을 보관했으며 추가 도박·뽑기는 처리 전까지 제한됩니다.\n서버장은 /경품 처리에서 재시도 또는 비용 환불을 할 수 있습니다.\n번호: \`${result.prizeId}\``;
        }
      }
      await publishResult(interaction,
        `<@${interaction.user.id}> **${prize.name}** (${prize.percent})\n${detail}\n잔액: **${number(result.balance)}P**`, privateNotice);
    });
  }

  async function handle(interaction) {
    if ((interaction.isButton?.() && isPointsLeaderboardButton(interaction.customId))
      || (interaction.isChatInputCommand?.() && interaction.commandName === '포인트랭킹')) {
      await handlePointsLeaderboard(interaction, store, { logger });
      return true;
    }
    const button = interaction.isButton?.() && isEconomyButton(interaction.customId);
    if (!button && (!interaction.isChatInputCommand?.() || !commandNames.has(interaction.commandName))) return false;
    try {
      if (!interaction.guild) throw new EconomyError('이 명령어는 서버에서만 사용할 수 있습니다.');
      if (button) { await handleButton(interaction); return true; }
      // Reply visibility cannot be changed by editReply. Start every command
      // privately so validation and unexpected errors never appear in the channel.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (interaction.commandName === '경품') { await handlePrizeCommand(interaction); return true; }
      if (Object.hasOwn(POINT_ADMIN_ACTIONS, interaction.commandName) || interaction.commandName === '포인트전달') {
        await handlePointCommand(interaction); return true;
      }
      if (interaction.commandName === '뽑기확률') {
        const isOwner = interaction.user.id === interaction.guild.ownerId;
        const notice = isOwner
          ? `서버장은 타임아웃 당첨 시 ${number(RULES.ownerTimeoutPoints)}P, 스팀 게임권 당첨 시 ${number(RULES.ownerSteamPoints)}P로 대체 지급됩니다.`
          : '24시간 타임아웃은 뽑기를 돌린 본인에게, 랜덤 1분 타임아웃은 다른 유저에게 적용됩니다. 사면권으로 뽑기 벌칙을 막을 수 없습니다.\n스팀 게임권은 정확히 80만 분의 1이며, 당첨 시 앵탱이님이 직접 선물합니다.';
        await respond(interaction, `**앵무새의 뽑기 — 1회 ${number(RULES.drawCost)}P**\n${probabilityText(isOwner)}\n\n${notice}\n${eventNotice}`);
        return true;
      }
      await withMemberLock(interaction.guild.id, interaction.user.id, async () => {
        const guildId = interaction.guild.id;
        const userId = interaction.user.id;
        const wallet = store.getWallet(guildId, userId);
        if (interaction.commandName === '출석') {
          const result = store.attend(guildId, userId, interaction.id, now());
          await publishResult(interaction, `<@${userId}> 출석 완료! **${number(result.points)}P**를 받았습니다.\n누적 출석: ${number(result.attendanceCount)}일 · 잔액: **${number(result.balance)}P**\n한국 시간 자정마다 다시 출석할 수 있습니다.`);
        } else if (interaction.commandName === '포인트') {
          const claims = store.getPrizes(guildId, { userId }).filter((prize) => prize.type === 'steam');
          const pending = store.getPrizes(guildId, { userId, pendingOnly: true }).filter((prize) => prize.type === 'timeout');
          const receipts = wallet.receipts.slice(-5).reverse().map(receiptText);
          const claimCount = (status) => claims.filter((prize) => prize.status === status)
            .reduce((sum, prize) => sum + BigInt(prize.quantity ?? 1), 0n);
          const meals = store.getPrizes(guildId, { userId }).filter((prize) => prize.type === 'meal');
          const mealCount = (status) => meals.filter((prize) => prize.status === status)
            .reduce((sum, prize) => sum + BigInt(prize.quantity ?? 1), 0n);
          await respond(interaction, `**내 포인트: ${number(wallet.balance)}P**\n사면권: ${number(wallet.shields)}장 · 누적 출석: ${number(wallet.attendanceCount)}일\n스팀 게임권: 지급 대기 ${number(claimCount('pending'))}건 / 지급 완료 ${number(claimCount('fulfilled'))}건\n식사권(본인이 사드림): 이행 대기 ${number(mealCount('pending'))}건 / 완료 ${number(mealCount('fulfilled'))}건${pending.length ? '\n⏳ 미처리 타임아웃 당첨이 있습니다. 서버장에게 확인을 요청해 주세요.' : ''}\n\n**최근 거래**\n${receipts.join('\n') || '아직 거래가 없습니다.'}`);
        } else if (interaction.commandName === '도박') {
          const selection = interaction.options.getString('선택', true);
          if (!['heads', 'tails'].includes(selection)) throw new EconomyError('앞 또는 뒤를 선택해 주세요.');
          const result = store.gamble(guildId, userId, interaction.options.getInteger('금액', true),
            selection === 'heads' ? 0 : 1, randomInteger(2), interaction.id, now());
          await publishResult(interaction, `<@${userId}> 🪙 **${result.outcome === 0 ? '앞' : '뒤'}! ${result.won ? '도박 성공' : '도박 실패'}**\n베팅: ${number(result.amount)}P · 지급: ${number(result.payout)}P · 순손익: ${result.won ? '+' : '-'}${number(result.amount)}P\n잔액: **${number(result.balance)}P**`);
        } else if (interaction.commandName === '뽑기') {
          const count = interaction.options.getInteger('연차') ?? 1;
          if (!Number.isSafeInteger(count) || count < 1 || count > Math.floor(Number.MAX_SAFE_INTEGER / RULES.drawCost)) {
            throw new EconomyError('연차는 보유 포인트로 가능한 횟수 안에서 1 이상의 정수로 입력해 주세요.');
          }
          const cost = count * RULES.drawCost;
          await drawMember(interaction);
          const isOwner = userId === interaction.guild.ownerId;
          if (wallet.balance < cost) throw new EconomyError(`뽑기에는 ${number(cost)}P가 필요합니다. 현재 최대 ${number(Math.floor(wallet.balance / RULES.drawCost))}연차까지 가능합니다. /출석으로 포인트를 받아 주세요.`);
          for (const [key, confirmation] of confirmations) {
            if (confirmation.expiresAt <= now().getTime()
              || (confirmation.guildId === guildId && confirmation.userId === userId)) confirmations.delete(key);
          }
          const nonce = randomUUID();
          confirmations.set(nonce, { guildId, userId, isOwner, count, expiresAt: now().getTime() + RULES.confirmationMs });
          const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`economy:draw:${nonce}`)
              .setLabel(`${number(cost)}P로 ${number(count)}연차 · ${isOwner ? '서버장 대체 보상' : '본인 타임아웃 동의'}`)
              .setStyle(isOwner ? ButtonStyle.Primary : ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`economy:cancel:${nonce}`).setLabel('취소').setStyle(ButtonStyle.Secondary),
          );
          const notice = isOwner
            ? `서버장 전용: **타임아웃은 ${number(RULES.ownerTimeoutPoints)}P, 스팀 게임권은 ${number(RULES.ownerSteamPoints)}P로 대체 지급**됩니다.`
            : `⚠️ **매회 2% 확률로 뽑기를 돌린 본인에게 24시간 타임아웃이 적용됩니다.**${count > 1 ? `\n${number(count)}연차에서 1회 이상 타임아웃에 당첨될 확률: 약 ${(100 * -Math.expm1(count * Math.log1p(-0.02))).toFixed(2)}%. 요청한 추첨은 모두 완료하며, 타임아웃 시간은 중첩되지 않습니다.` : ''}`;
          await respond(interaction, `<@${userId}> **앵무새의 뽑기 — ${number(count)}연차 · ${number(cost)}P**\n${probabilityText(isOwner)}\n\n${notice}\n${eventNotice}\n현재 잔액으로 최대 ${number(Math.floor(wallet.balance / RULES.drawCost))}연차 가능합니다.\n진행 버튼을 눌러야 포인트가 사용됩니다. 버튼은 2분 동안 유효합니다.`, { components: [row] });
        }
      });
    } catch (error) {
      if (!(error instanceof EconomyError)) logger.error('Failed to handle economy interaction:', error);
      const message = error instanceof EconomyError ? error.message
        : '처리 중 오류가 발생했습니다. 이미 완료된 거래는 취소되지 않으므로 /포인트에서 잔액을 확인해 주세요.';
      try { await respond(interaction, message, { privateReply: true }); } catch (replyError) {
        logger.error('Failed to send economy error:', replyError);
      }
    }
    return true;
  }

  return { handle, recoverTimeoutPrizes };
}

module.exports = { ECONOMY_COMMANDS, isEconomyButton, createEconomyHandler };
