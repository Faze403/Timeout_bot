const path = require('node:path');
const envPath = path.resolve(__dirname, '..', '.env');
require('dotenv').config({ path: envPath });

const { Client, Events, GatewayIntentBits } = require('discord.js');

const TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const TIMEOUT_PROBABILITY = 0.08; // 0.8%

const token = process.env.DISCORD_TOKEN;
if (!token) {
  // eslint-disable-next-line no-console
  console.error(`Missing DISCORD_TOKEN. Create ${envPath} with DISCORD_TOKEN=YOUR_BOT_TOKEN`);
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

client.once(Events.ClientReady, (readyClient) => {
  // eslint-disable-next-line no-console
  console.log(`Logged in as ${readyClient.user.tag}`);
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
    await message.channel.send(
      `${message.author}\n여러분!!! 저 됐어요!!!\n타임아웃 걸렸어요!!!!!\n-# 타임아웃에 걸릴 확률을 0.8%입니다.`
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to timeout member:', error);
  }
});

client.login(token).catch((error) => {
  // eslint-disable-next-line no-console
  console.error('Failed to login. Check your DISCORD_TOKEN.', error);
  process.exit(1);
});
