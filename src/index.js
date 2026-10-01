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

const TIMEOUT_MS = 0.5 * 60 * 1000; // 30 second
const TIMEOUT_PROBABILITY = 0.008; // 0.8%
const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000;
const COMMAND_NAME = 'to';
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

  if (Math.random() >= TIMEOUT_PROBABILITY) return;

  try {
    await message.member.timeout(TIMEOUT_MS, 'Random 10% timeout on message');
    await announceTimeout(message.channel, message.author, '-# 타임아웃에 걸릴 확률을 0.8%입니다.');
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
    await interaction.reply({
      content: `${targetUser.tag}에게 ${timeInput} 타임아웃을 적용했습니다.`,
      flags: MessageFlags.Ephemeral,
    });
    await announceTimeout(interaction.channel, targetUser, '-# 타임아웃에 걸릴 확률을 0.8%입니다.');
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
