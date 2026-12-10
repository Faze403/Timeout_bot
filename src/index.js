const path = require('node:path');
const { randomInt } = require('node:crypto');
const { TimeoutStatsStore } = require('./timeout-stats');
const { handleStatsInteraction, isLeaderboardButton } = require('./stats-ui');
const { EconomyStore } = require('./economy-store');
const { ECONOMY_COMMANDS, createEconomyHandler } = require('./economy-ui');
const { withMemberLock } = require('./economy-rules');
const { WEAPON_COMMANDS, createWeaponHandler } = require('./weapon-ui');
const { createWeaponPublisher, createSnapshotReader } = require('./weapon-publisher');
const envPath = path.resolve(__dirname, '..', '.env');
require('dotenv').config({ path: envPath });

const {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');

const TIMEOUT_MS = 30_000;
const TIMEOUT_OFF_BANNER_MS = 60_000;
const TIMEOUT_PROBABILITY = 0.008; // 0.8%
const TIMEOUT_PROBABILITY_NOTICE = '-# 타임아웃에 걸릴 확률은 0.8%입니다.';
const TIMEOUT_OUTCOME_NOTICE = '-# 픽업: 30초(50%) / 픽뚫: 1분(50%)';
const LOTTO_KICK_ODDS = 8_145_060; // Lotto 6/45: 45 choose 6
const LOTTO_KICK_PROBABILITY_NOTICE = `-# 추방될 확률은 1/${LOTTO_KICK_ODDS.toLocaleString('en-US')} (로또 6/45 1등 확률)입니다.`;
const OWNER_EXEMPTION_MESSAGES = [
  '여러분!!! 저도 당첨됐어요!!!\n근데 제가 서버장이네요? 타임아웃은 여러분이, 구경은 제가 하겠습니다 ㅎㅎ',
  '타임아웃 당첨!\n서버장 전용 출구로 나왔습니다. 여러분은 잠시 반성하고 계세요 ㅎㅎ',
  '봇이 저한테도 타임아웃을 걸려고 했는데요!!!\n서버장 배지를 보여줬더니 보내주네요. 역시 줄을 잘 서야 합니다 ㅎㅎ',
  '저도 걸렸습니다!!!\n근데 서버장이라 계속 떠들 수 있네요. 조용히 계신 여러분 몫까지 떠들어 드릴게요 ㅎㅎ',
  '축하합니다! 제가 타임아웃에 당첨됐습니다!!!\n상품은 여러분께 양보하고 저는 서버장 혜택만 챙기겠습니다 ㅎㅎ',
];
const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000;
const COMMAND_NAME = 'to';
const MY_TIMEOUT_COMMAND_NAME = '내프로필';
const LEADERBOARD_COMMAND_NAME = '타임아웃랭킹';
const TIMEOUT_COMMAND = new SlashCommandBuilder()
  .setName(COMMAND_NAME)
  .setDescription('지정한 유저를 강제로 타임아웃합니다.')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addUserOption((option) =>
    option.setName('user').setDescription('타임아웃할 유저').setRequired(true)
  )
  .addStringOption((option) =>
    option
      .setName('time')
      .setDescription('시간 예시: 10m, 30분, 1h, 2시간')
      .setRequired(true)
  );
const MY_TIMEOUT_COMMAND = new SlashCommandBuilder()
  .setName(MY_TIMEOUT_COMMAND_NAME)
  .setDescription('포인트와 누적 타임아웃 횟수·순위를 확인합니다.')
  .setDefaultMemberPermissions(null);
const LEADERBOARD_COMMAND = new SlashCommandBuilder()
  .setName(LEADERBOARD_COMMAND_NAME)
  .setDescription('이 서버의 전체 랜덤 타임아웃 횟수와 유저별 리더보드를 확인합니다.')
  .setDefaultMemberPermissions(null)
  .addIntegerOption((option) => option
    .setName('페이지')
    .setDescription('확인할 페이지 (페이지당 10명)')
    .setMinValue(1));

const token = process.env.DISCORD_TOKEN;
if (!token) {
  // eslint-disable-next-line no-console
  console.error(`Missing DISCORD_TOKEN. Create ${envPath} with DISCORD_TOKEN=YOUR_BOT_TOKEN`);
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});
const timeoutStats = new TimeoutStatsStore(path.resolve(__dirname, '..', 'data', 'timeout-counts.json'));
let weaponPublisher;
const economyStore = new EconomyStore(path.resolve(__dirname, '..', 'data', 'economy.json'), {
  onUpdate: () => { void weaponPublisher?.publish(); },
});
const economy = createEconomyHandler(economyStore);
const weapon = createWeaponHandler(economyStore, timeoutStats);
const closedMarketCommands = new Set(['코인시세', '매수', '매도', '내코인']);

function parseTimeoutDuration(input) {
  const normalized = input.trim().toLowerCase();
  const match = normalized.match(/^(\d+)\s*(s|sec|secs|second|seconds|초|m|min|mins|minute|minutes|분|h|hr|hrs|hour|hours|시간|d|day|days|일)?$/);
  if (!match) return null;

  const amount = Number(match[1]);
  const unit = match[2] ?? 'm';
  if (!Number.isInteger(amount) || amount <= 0) return null;

  let multiplier = 60 * 1000;
  if (['s', 'sec', 'secs', 'second', 'seconds', '초'].includes(unit)) {
    multiplier = 1000;
  } else if (['h', 'hr', 'hrs', 'hour', 'hours', '시간'].includes(unit)) {
    multiplier = 60 * 60 * 1000;
  } else if (['d', 'day', 'days', '일'].includes(unit)) {
    multiplier = 24 * 60 * 60 * 1000;
  }

  const durationMs = amount * multiplier;
  if (durationMs > MAX_TIMEOUT_MS) return null;

  return durationMs;
}

async function registerGuildCommands(guild) {
  try {
    await guild.commands.set([
      TIMEOUT_COMMAND.toJSON(),
      MY_TIMEOUT_COMMAND.toJSON(),
      LEADERBOARD_COMMAND.toJSON(),
      ...(economyStore.weaponServiceClosed ? [] : WEAPON_COMMANDS.map((command) => command.toJSON())),
      ...ECONOMY_COMMANDS.map((command) => command.toJSON()),
    ]);
    await economy.recoverTimeoutPrizes(guild);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(`Failed to register commands for guild ${guild.id}:`, error);
  }
}

async function announceTimeout(channel, user, detailLine) {
  if (!channel?.isTextBased()) return;

  const lines = [
    `${user}`,
    '여러분!!! 저 됐어요!!!',
    '타임아웃 걸렸어요!!!!!',
  ];

  if (detailLine) {
    lines.push(detailLine);
  }

  await channel.send(lines.join('\n'));
}

async function announceOwnerExemption(channel, user, detailLine) {
  if (!channel?.isTextBased()) return;

  const quip = OWNER_EXEMPTION_MESSAGES[Math.floor(Math.random() * OWNER_EXEMPTION_MESSAGES.length)];
  const lines = [`${user}`, quip];
  if (detailLine) lines.push(detailLine);

  await channel.send(lines.join('\n'));
}

async function announceLottoKick(channel, user, isOwner) {
  if (!channel?.isTextBased()) return;

  await channel.send([
    `${user}`,
    '여러분!!! 로또 추방에 당첨됐어요!!!',
    isOwner
      ? '근데 제가 서버장이네요? 추방은 면제받고 이 귀한 운만 자랑하겠습니다 ㅎㅎ'
      : '814만 분의 1을 뚫었는데 상품이 서버 추방이라니!!!',
    LOTTO_KICK_PROBABILITY_NOTICE,
  ].join('\n'));
}

client.once(Events.ClientReady, (readyClient) => {
  // eslint-disable-next-line no-console
  console.log(`Logged in as ${readyClient.user.tag}`);
  weaponPublisher = createWeaponPublisher(createSnapshotReader(readyClient, economyStore), {
    url: process.env.MARKET_PUBLISH_URL, secret: process.env.MARKET_PUBLISH_SECRET,
  });
  if (economyStore.weaponServiceClosed) void weaponPublisher?.stop();
  else weaponPublisher?.start();

  readyClient.guilds.cache.forEach((guild) => {
    void registerGuildCommands(guild);
  });
});

async function processRandomMessage(message) {
  const member = message.guild.members?.cache?.get(message.author.id) ?? message.member;
  if (member.isCommunicationDisabled()) return;

  const isOwner = message.author.id === message.guild.ownerId;
  try {
    if ((isOwner || member.kickable) && randomInt(LOTTO_KICK_ODDS) === 0) {
      if (!isOwner) {
        const target = await message.guild.members.fetch({ user: message.author.id, force: true });
        if (target.isCommunicationDisabled() || !target.kickable) return;
        await target.kick('Random Lotto 6/45 first-prize odds kick (1/8,145,060) on message');
      }
      await announceLottoKick(message.channel, message.author, isOwner);
      return;
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to process lottery kick:', error);
    return;
  }

  let canTimeout = true;
  try {
    canTimeout = member.moderatable;
  } catch {
    canTimeout = true;
  }
  if (!isOwner && !canTimeout) return;

  if (Math.random() >= TIMEOUT_PROBABILITY) return;

  try {
    if (isOwner) {
      let countNotice = '타임아웃 횟수 1회가 기록되었습니다.';
      try {
        // Discord cannot timeout its guild owner, but the random win still earns a usable count.
        timeoutStats.recordTimeout(message.guild.id, message.author.id);
      } catch (error) {
        console.error('Failed to save owner random timeout count:', error);
        countNotice = '타임아웃 횟수 저장에 실패했습니다. 이번 당첨 기록은 추가되지 않았습니다.';
      }
      await announceOwnerExemption(message.channel, message.author, [TIMEOUT_PROBABILITY_NOTICE, countNotice].join('\n'));
      return;
    }

    // Member edits return a clone, so the cache may still predate a draw's timeout.
    // Refresh winners inside the member lock before consuming a shield or moderating.
    const target = await message.guild.members.fetch({ user: message.author.id, force: true });
    if (target.isCommunicationDisabled() || !target.moderatable) return;

    if (economyStore.useShield(message.guild.id, message.author.id,
      message.id ? `shield:${message.id}` : undefined)) {
      if (message.channel?.isTextBased()) {
        await message.channel.send(`${message.author}\n앵무새의 사면권으로 랜덤 타임아웃을 한 번 막았습니다!`);
      }
      return;
    }

    const isOffBanner = randomInt(2) === 1;
    const durationMs = isOffBanner ? TIMEOUT_OFF_BANNER_MS : TIMEOUT_MS;
    await target.timeout(durationMs, `Random 0.8% timeout on message (${isOffBanner ? 'off-banner' : 'featured'})`);
    try {
      timeoutStats.recordTimeout(message.guild.id, message.author.id);
    } catch (error) {
      // The timeout succeeded even if saving its count failed.
      // eslint-disable-next-line no-console
      console.error('Failed to save random timeout count:', error);
    }
    let rewardNotice = '';
    try {
      const reward = economyStore.rewardTimeout(message.guild.id, message.author.id,
        message.id ? `timeout:${message.id}` : undefined);
      rewardNotice = reward.points > 0
        ? `타임아웃 위로금 ${reward.points}P 지급! 잔액: ${reward.balance.toLocaleString('ko-KR')}P`
        : '오늘의 타임아웃 위로금은 모두 받았습니다. (하루 최대 3회)';
    } catch (error) {
      console.error('Failed to save random timeout points:', error);
      rewardNotice = '위로금 저장에 실패했습니다. 서버장에게 확인을 요청해 주세요.';
    }
    await announceTimeout(message.channel, message.author, [
      isOffBanner ? '픽뚫이에요!!! 1분 타임아웃 당첨!!!' : '픽업 당첨!!! 30초 타임아웃이에요!!!',
      rewardNotice,
      TIMEOUT_PROBABILITY_NOTICE,
      TIMEOUT_OUTCOME_NOTICE,
    ].join('\n'));
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to timeout member:', error);
  }
}

client.on(Events.MessageCreate, async (message) => {
  if (!message.guild || !message.member || message.author?.bot) return;
  await withMemberLock(message.guild.id, message.author.id, () => processRandomMessage(message));
});

client.on(Events.GuildCreate, (guild) => {
  void registerGuildCommands(guild);
});

client.on(Events.InteractionCreate, async (interaction) => {
  // Discord clients can briefly retain removed commands after registration updates.
  if (interaction.isChatInputCommand?.() && closedMarketCommands.has(interaction.commandName)) {
    try {
      await interaction.reply({
        content: '주식·코인 시장은 폐장되었습니다. 시세 조회와 매수·매도를 종료했습니다. 기존 보유 기록은 보관됩니다. 포인트와 뽑기는 계속 이용하실 수 있습니다.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error('Failed to reply to closed market command:', error);
    }
    return;
  }
  if (await economy.handle(interaction)) return;
  if (await weapon(interaction)) return;
  if (interaction.isChatInputCommand?.() && interaction.commandName === '내타임아웃') {
    await interaction.reply({ content: '명령어가 /내프로필로 변경되었습니다. 포인트와 타임아웃 기록을 확인하세요.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (interaction.isButton?.() && isLeaderboardButton(interaction.customId)) {
    await handleStatsInteraction(interaction, timeoutStats, { economyStore });
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  if (![COMMAND_NAME, MY_TIMEOUT_COMMAND_NAME, LEADERBOARD_COMMAND_NAME].includes(interaction.commandName)) return;
  if (!interaction.guild) {
    await interaction.reply({
      content: '이 명령어는 서버에서만 사용할 수 있습니다.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.commandName !== COMMAND_NAME) {
    await handleStatsInteraction(interaction, timeoutStats, { economyStore });
    return;
  }

  if (interaction.guild.ownerId !== interaction.user.id) {
    await interaction.reply({
      content: '이 명령어는 서버장만 사용할 수 있습니다.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const targetUser = interaction.options.getUser('user', true);
  const timeInput = interaction.options.getString('time', true);
  const durationMs = parseTimeoutDuration(timeInput);

  if (!durationMs) {
    await interaction.reply({
      content: '시간 형식이 올바르지 않습니다. 예: 10m, 30분, 1h, 2시간',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  let targetMember;
  try {
    targetMember = await interaction.guild.members.fetch(targetUser.id);
  } catch {
    await interaction.reply({
      content: '해당 유저를 서버에서 찾을 수 없습니다.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (targetMember.id === interaction.guild.ownerId) {
    await interaction.reply({
      content: '서버장 당첨 알림을 보냅니다. 실제 타임아웃은 적용되지 않습니다.',
      flags: MessageFlags.Ephemeral,
    });
    try {
      await announceOwnerExemption(interaction.channel, targetUser, '-# 서버장의 /to 명령어로 당첨 처리되었습니다.');
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to announce owner exemption:', error);
      await interaction.followUp({
        content: '서버장 당첨 알림을 보내지 못했습니다.',
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (!targetMember.moderatable) {
    await interaction.reply({
      content: '이 유저는 현재 봇이 타임아웃할 수 없습니다. 역할 순서를 확인하세요.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    await targetMember.timeout(durationMs, `Owner command timeout by ${interaction.user.tag}`);
    await interaction.reply({
      content: `${targetUser.tag}에게 ${timeInput} 타임아웃을 적용했습니다.`,
      flags: MessageFlags.Ephemeral,
    });
    await announceTimeout(interaction.channel, targetUser, TIMEOUT_PROBABILITY_NOTICE);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to apply manual timeout:', error);
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({
        content: '타임아웃 적용 중 오류가 발생했습니다.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply({
      content: '타임아웃 적용 중 오류가 발생했습니다.',
      flags: MessageFlags.Ephemeral,
    });
  }
});

// With web sync configured, a normal Ctrl+C or service stop publishes closure first.
// Abrupt power loss is handled by the website's heartbeat expiry.
if (process.env.MARKET_PUBLISH_URL && process.env.MARKET_PUBLISH_SECRET) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    client.destroy();
    await weaponPublisher?.stop();
    process.exit(signal === 'SIGINT' ? 130 : 0);
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

client.login(token).catch((error) => {
  // eslint-disable-next-line no-console
  console.error('Failed to login. Check your DISCORD_TOKEN.', error);
  process.exit(1);
});
