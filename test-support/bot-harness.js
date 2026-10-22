const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const discord = require('discord.js');

const sourcePath = path.resolve(__dirname, '..', 'src', 'index.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const sourceRequire = createRequire(sourcePath);

function createHarness({ lottoRoll = 1, timeoutRoll = 1, timeoutOutcomeRoll = 0, kickError, timeoutError, sendError, statsStore, economyStore, economyRoll = 0, now, stockRender, marketPublisher, env = {} } = {}) {
  const handlers = new Map();
  const calls = { kicks: [], timeouts: [], messages: [], errors: [], draws: [], timeoutDraws: 0, records: [], marketStarts: 0 };
  const store = statsStore ?? {
    recordTimeout(guildId, userId) { calls.records.push({ guildId, userId }); },
    getGuildStats() { return { total: 0, entries: [] }; },
  };
  const walletStore = economyStore ?? {
    useShield() { return false; },
    rewardTimeout() { return { points: 0, balance: 0 }; },
    getPrizes() { return []; },
  };

  class MockClient {
    on(event, handler) { handlers.set(event, handler); }
    once(event, handler) { handlers.set(event, handler); }
    login() { return Promise.resolve(); }
    destroy() { calls.destroyed = true; }
  }

  const mockMath = Object.create(Math);
  mockMath.random = () => {
    calls.timeoutDraws += 1;
    return timeoutRoll;
  };

  vm.runInNewContext(source, {
    __dirname: path.dirname(sourcePath),
    require(moduleName) {
      if (moduleName === 'discord.js') return { ...discord, Client: MockClient };
      if (moduleName === 'dotenv') return { config() {} };
      if (moduleName === './timeout-stats') return { TimeoutStatsStore: class { constructor() { return store; } } };
      if (moduleName === './economy-store') return {
        ...sourceRequire(moduleName), EconomyStore: class { constructor(_filePath, options) { calls.economyOptions = options; return walletStore; } },
      };
      if (moduleName === './economy-ui') {
        const ui = sourceRequire(moduleName);
        return { ...ui, createEconomyHandler: (economy) => ui.createEconomyHandler(economy, {
          randomInteger(max) { return typeof economyRoll === 'function' ? economyRoll(max) : max === 800_000 ? economyRoll : 0; }, ...(now ? { now } : {}),
          logger: { error(...args) { calls.errors.push(args); } },
        }) };
      }
      if (moduleName === './stock-ui') {
        const ui = sourceRequire(moduleName);
        return { ...ui, createStockHandler: (economy) => ui.createStockHandler(economy, {
          ...(now ? { now } : {}), ...(stockRender ? { render: stockRender } : {}),
          logger: { error(...args) { calls.errors.push(args); } },
        }) };
      }
      if (moduleName === './stock-market') return {
        ...sourceRequire(moduleName), startMarketTicker(_store, options) {
          calls.marketStarts += 1; calls.marketOptions = options;
          return () => { calls.marketStopped = true; };
        },
      };
      if (moduleName === './market-publisher' && marketPublisher !== undefined) return {
        createMarketPublisher() { return marketPublisher; },
      };
      if (moduleName === './stats-ui') {
        const statsUI = sourceRequire(moduleName);
        return { ...statsUI, handleStatsInteraction: (interaction, timeoutStore) =>
          statsUI.handleStatsInteraction(interaction, timeoutStore, { logger: { error(...args) { calls.errors.push(args); } } }) };
      }
      if (moduleName === 'node:crypto') {
        return { randomInt(max) {
          calls.draws.push(max);
          return max === 2 ? timeoutOutcomeRoll : lottoRoll;
        } };
      }
      return sourceRequire(moduleName);
    },
    process: { env: { DISCORD_TOKEN: 'test-token', ...env },
      once(event, handler) { handlers.set(event, handler); }, exit(code) { calls.exitCode = code; } },
    console: { log() {}, error(...args) { calls.errors.push(args); } },
    Math: mockMath,
  }, { filename: sourcePath });

  function createMessage() {
    const message = {
      guild: { id: 'guild', ownerId: 'owner' },
      author: { id: 'member', bot: false, toString() { return '<@member>'; } },
      member: {
        id: 'member',
        kickable: true,
        moderatable: true,
        isCommunicationDisabled() { return false; },
        async kick(reason) {
          calls.kicks.push(reason);
          if (kickError) throw kickError;
        },
        async timeout(duration, reason) {
          calls.timeouts.push({ duration, reason, userId: this.id });
          if (timeoutError) throw timeoutError;
        },
        async disableCommunicationUntil(endsAt, reason) {
          calls.timeouts.push({ endsAt, reason, userId: this.id });
          if (timeoutError) throw timeoutError;
        },
      },
      channel: {
        isTextBased() { return true; },
        async send(content) {
          if (sendError) throw sendError;
          calls.messages.push(content);
        },
      },
    };
    message.guild.members = { async fetch() { return message.member; } };
    return message;
  }

  let interactionSequence = 0;
  function createInteraction(commandName, { userId = 'member', page, targetUserId = 'member', amount = 10,
    choice = 'heads', prizeId, prizeAction, subcommand = '목록', reason, targetBot = false, count,
    stockId = 'parrot', quantity = 1, period = null } = {}) {
    const message = createMessage();
    const replies = [];
    const deliveries = [];
    return {
      id: `interaction-${++interactionSequence}`,
      commandName,
      guild: {
        ...message.guild, name: '테스트 서버',
        members: { async list() {
          return new discord.Collection(['member', 'owner', 'other'].map((id) => [id,
            { ...message.member, id, user: { id, bot: false } }]));
        }, async fetch(id) {
          if (typeof id === 'object') id = id.user;
          return { ...message.member, id, user: { id, username: id, globalName: `멤버 ${id}` } };
        } },
      },
      user: { id: userId, username: userId, tag: `${userId}#0001` },
      channel: message.channel,
      options: {
        getInteger(name) { return name === '금액' ? amount : name === '수량' ? quantity : name === '연차' ? count ?? null : page ?? null; },
        getUser() { return { id: targetUserId, tag: `${targetUserId}#0001`, bot: targetBot }; },
        getString(name) {
          if (name === '수량') return String(quantity);
          if (name === '사유') return reason ?? null;
          if (name === '종목') return stockId;
          if (name === '기간') return period;
          return ({ 선택: choice, 번호: prizeId, 처리: prizeAction })[name] ?? '10m';
        },
        getSubcommand() { return subcommand; },
      },
      isChatInputCommand() { return true; },
      isButton() { return false; },
      replied: false,
      deferred: false,
      deferrals: [],
      replies,
      deliveries,
      async reply(payload) {
        this.replied = true;
        this.ephemeral = Boolean((payload.flags ?? 0) & discord.MessageFlags.Ephemeral);
        replies.push(payload); deliveries.push({ method: 'reply', ephemeral: this.ephemeral, payload });
      },
      async deferReply(payload) {
        this.deferred = true;
        this.ephemeral = Boolean((payload?.flags ?? 0) & discord.MessageFlags.Ephemeral);
        this.deferrals.push(payload);
      },
      async deferUpdate() {
        this.deferred = true;
        this.ephemeral = this.message?.flags?.has?.(discord.MessageFlags.Ephemeral)
          ?? /^economy:/.test(this.customId ?? '');
        this.deferrals.push('update');
      },
      async editReply(payload) {
        this.replied = true; replies.push(payload);
        deliveries.push({ method: 'editReply', ephemeral: this.ephemeral, payload });
      },
      async followUp(payload) {
        replies.push(payload);
        deliveries.push({ method: 'followUp', ephemeral: Boolean((payload.flags ?? 0) & discord.MessageFlags.Ephemeral), payload });
      },
      async deleteReply() { this.replyDeleted = true; },
    };
  }

  return {
    calls, createMessage, createInteraction, handlers,
    handle: handlers.get(discord.Events.MessageCreate),
    interact: handlers.get(discord.Events.InteractionCreate),
  };
}

module.exports = { createHarness };
