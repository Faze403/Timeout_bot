const fs = require('node:fs');
const path = require('node:path');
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

const TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const TIMEOUT_PROBABILITY = 0.008; // 0.8%
const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000;
const PITY_START_ATTEMPT = 74;
const PITY_GUARANTEE_ATTEMPT = 90;
const COMMAND_NAME = 'to';
const dataDirPath = path.resolve(__dirname, '..', 'data');
const pityStatePath = path.join(dataDirPath, 'pity-state.json');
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

const token = process.env.DISCORD_TOKEN;
if (!token) {
  // eslint-disable-next-line no-console
  console.error(`Missing DISCORD_TOKEN. Create ${envPath} with DISCORD_TOKEN=YOUR_BOT_TOKEN`);
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

function ensurePityStateFile() {
  fs.mkdirSync(dataDirPath, { recursive: true });
  if (!fs.existsSync(pityStatePath)) {
    fs.writeFileSync(pityStatePath, '{}\n', 'utf8');
  }
}

function loadPityState() {
  ensurePityStateFile();

  try {
    const raw = fs.readFileSync(pityStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to load pity state, starting with empty data:', error);
    return {};
  }
}

const pityState = loadPityState();

function savePityState() {
  fs.writeFileSync(pityStatePath, `${JSON.stringify(pityState, null, 2)}\n`, 'utf8');
}

function getPityKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

function getMissCount(guildId, userId) {
  const value = pityState[getPityKey(guildId, userId)];
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function setMissCount(guildId, userId, missCount) {
  const key = getPityKey(guildId, userId);
  if (missCount <= 0) {
    delete pityState[key];
  } else {
    pityState[key] = missCount;
  }

  savePityState();
}

function getTimeoutProbability(missCount) {
  const attempt = missCount + 1;
  if (attempt < PITY_START_ATTEMPT) {
    return TIMEOUT_PROBABILITY;
  }

  if (attempt >= PITY_GUARANTEE_ATTEMPT) {
    return 1;
  }

  const totalPitySteps = PITY_GUARANTEE_ATTEMPT - PITY_START_ATTEMPT + 1;
  const pityStep = attempt - PITY_START_ATTEMPT + 1;
  const progress = pityStep / totalPitySteps;
  return TIMEOUT_PROBABILITY + ((1 - TIMEOUT_PROBABILITY) * progress);
}

function formatProbability(probability) {
  const percent = probability * 100;
  if (Number.isInteger(percent)) {
    return `${percent}%`;
  }

  return `${percent.toFixed(1)}%`;
}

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
    await guild.commands.set([TIMEOUT_COMMAND.toJSON()]);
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

client.once(Events.ClientReady, (readyClient) => {
  // eslint-disable-next-line no-console
  console.log(`Logged in as ${readyClient.user.tag}`);

  readyClient.guilds.cache.forEach((guild) => {
    void registerGuildCommands(guild);
  });
});

client.on(Events.MessageCreate, async (message) => {
  if (!message.guild) return;
  if (!message.member) return;
  if (message.author?.bot) return;

  if (message.member.isCommunicationDisabled()) return;

  let canTimeout = true;
  try {
    canTimeout = message.member.moderatable;
  } catch {
    canTimeout = true;
  }
  if (!canTimeout) return;

  const missCount = getMissCount(message.guild.id, message.author.id);
  const currentProbability = getTimeoutProbability(missCount);
  if (Math.random() >= currentProbability) {
    setMissCount(message.guild.id, message.author.id, missCount + 1);
    return;
  }

  try {
    await message.member.timeout(TIMEOUT_MS, 'Random timeout on message');
    setMissCount(message.guild.id, message.author.id, 0);
    await announceTimeout(
      message.channel,
      message.author,
      `-# 이번 메시지의 타임아웃 확률은 ${formatProbability(currentProbability)}였습니다.`
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to timeout member:', error);
  }
});

client.on(Events.GuildCreate, (guild) => {
  void registerGuildCommands(guild);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== COMMAND_NAME) return;
  if (!interaction.guild) {
    await interaction.reply({
      content: '이 명령어는 서버에서만 사용할 수 있습니다.',
      flags: MessageFlags.Ephemeral,
    });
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
      content: '서버장은 타임아웃할 수 없습니다.',
      flags: MessageFlags.Ephemeral,
    });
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
    setMissCount(interaction.guild.id, targetUser.id, 0);
    await interaction.reply({
      content: `${targetUser.tag}에게 ${timeInput} 타임아웃을 적용했습니다.`,
      flags: MessageFlags.Ephemeral,
    });
    await announceTimeout(interaction.channel, targetUser);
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

client.login(token).catch((error) => {
  // eslint-disable-next-line no-console
  console.error('Failed to login. Check your DISCORD_TOKEN.', error);
  process.exit(1);
});
