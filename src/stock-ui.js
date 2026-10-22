const { SlashCommandBuilder, MessageFlags, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { STOCKS, PERIODS, findStock } = require('./stock-market');
const { withMemberLock } = require('./economy-rules');
const { EconomyError } = require('./economy-store');
const { sendCard } = require('./stats-ui');
const { formatHundredths } = require('./coin-amounts');

const addStockOption = (command, { overview = false } = {}) => command.addStringOption((option) => option.setName('종목')
  .setDescription(overview ? '생략하면 전체 시세, 코인을 고르면 상세 그래프' : '거래할 코인').setRequired(!overview)
  .addChoices(...(overview ? [{ name: '전체 코인', value: 'all' }] : []),
    ...STOCKS.map((stock) => ({ name: stock.name, value: stock.id }))));
const baseCommand = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description)
  .setDefaultMemberPermissions(null).setDMPermission(false);
const STOCK_COMMANDS = [
  addStockOption(baseCommand('코인시세', '전체 코인의 전체 시세 또는 선택한 코인의 상세 그래프를 확인합니다.'), { overview: true })
    .addStringOption((option) => option.setName('기간').setDescription('그래프 조회 기간 (기본: 최근 24시간)')
      .addChoices(...Object.entries(PERIODS).map(([value, period]) => ({ name: period.label, value })))),
  ...[['매수', '결제 포인트는 버림하고 받는 코인은 결제액에 맞춰 0.01개 단위로 계산합니다. 결과는 공개됩니다.'],
    ['매도', '0.01개 단위로 코인을 팝니다. 지급 포인트의 1P 미만은 버리며 결과는 채널에 공개됩니다.']].map(([name, description]) =>
    addStockOption(baseCommand(name, description)).addStringOption((option) => option.setName('수량')
      .setDescription('0.01개 이상, 소수점 둘째 자리까지. 예: 0.5, 1.25').setRequired(true).setMinLength(1).setMaxLength(19))),
  baseCommand('내코인', '내 보유 코인, 매수 평균가와 현재 평가손익을 비공개로 확인합니다.'),
];
const commandNames = new Set(STOCK_COMMANDS.map((command) => command.name));
const number = (value) => value.toLocaleString('ko-KR');
const signed = (value) => `${value > 0 ? '+' : ''}${number(value)}`;
const changePercent = (quote) => quote.changePercent === null ? '산정 불가 · 기준가 0P'
  : `${quote.change > 0 ? '+' : ''}${quote.changePercent.toFixed(2)}%`;
const stockRule = (stock) => stock.stabilized ? '상승 확률 보정 · 최저 10P · 상폐 제외'
  : '상승·하락 각 50% · 10P 미만 상폐 · 복구 10% · 실패 시 잔여 수량 10% 소각';

function createStockHandler(store, { now = () => new Date(), logger = console,
  render = (quote) => require('./stock-chart').renderStockChart(quote) } = {}) {
  async function handle(interaction) {
    if (!interaction.isChatInputCommand?.() || !commandNames.has(interaction.commandName)) return false;
    let completed;
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!interaction.guild) throw new EconomyError('이 명령어는 서버에서만 사용할 수 있습니다.');
      const { guild, user } = interaction;
      if (['매수', '매도'].includes(interaction.commandName)) {
        // Keep point transfers, games and trading under the same per-wallet lock.
        await withMemberLock(guild.id, user.id, async () => {
          const stockId = interaction.options.getString('종목', true);
          const quantity = interaction.options.getString('수량', true);
          const result = store.tradeStock(guild.id, user.id, interaction.commandName === '매수' ? 'buy' : 'sell',
            stockId, quantity, interaction.id, now());
          completed = `**${interaction.commandName} 완료 · ${findStock(stockId).name}**\n`
            + `거래자: <@${user.id}>\n`
            + (result.requestedQuantityUnits !== result.quantityUnits
              ? `매수 요청: **${number(result.price)}P × ${formatHundredths(result.requestedQuantityUnits)}개 = ${formatHundredths(result.requestedGrossHundredths)}P**\n` : '')
            + `체결: **${number(result.price)}P × ${formatHundredths(result.quantityUnits)}개 = ${formatHundredths(result.grossHundredths)}P**\n`
            + `정산: **${number(result.amount)}P** (${interaction.commandName === '매수' ? '요청 금액의 1P 미만 버림' : '1P 미만 버림'})\n`
            + (result.requestedQuantityUnits !== result.quantityUnits
              ? `실제 매수: **${formatHundredths(result.quantityUnits)}개** (결제액 기준 · 0.01개 미만 버림)\n` : '')
            + `정산 수수료: **${formatHundredths(result.settlementFeeHundredths)}P**\n`
            + (interaction.commandName === '매도' ? `실현손익: **${signed(result.profit)}P**\n` : '')
            + `보유: ${formatHundredths(result.holdingUnits)}개 · 남은 포인트: **${number(result.balance)}P**\n`
            + `시세 기준: <t:${Math.floor(result.priceAt / 1000)}:T>\n`
            + '주문 처리 시점의 현재 가격으로 즉시 체결됩니다.';
        });
        // Resolve the deferred private response before publishing the trade result.
        await interaction.editReply({ content: `${interaction.commandName} 결과를 채널에 공개합니다.`, allowedMentions: { parse: [] } });
        await interaction.followUp({ content: completed, flags: 0, allowedMentions: { parse: [] } });
        try { await interaction.deleteReply(); } catch (error) { logger.error('Failed to remove trade acknowledgement:', error); }
        return true;
      }
      const marketTime = now();
      store.refreshStockMarket(marketTime);
      if (interaction.commandName === '내코인') {
        const portfolio = store.getStockPortfolio(guild.id, user.id);
        const positions = portfolio.positions.map((position) => `**${position.stock.name} · ${formatHundredths(position.quantityUnits)}개**\n`
          + `평균 매수가 ${formatHundredths(position.averagePriceHundredths)}P · 현재 ${number(position.price)}P${position.price === 0 ? ' · 상장폐지 (복구 대기)' : ''}\n`
          + `평가액 ${number(position.value)}P · 평가손익 ${signed(position.profit)}P`);
        await interaction.editReply({ content: `**내 코인 지갑**\n${positions.join('\n\n') || '보유한 코인이 없습니다. /매수로 첫 코인을 담아 보세요.'}\n\n`
          + `포인트 잔액: **${number(portfolio.balance)}P**\n코인 평가액: **${number(portfolio.value)}P** · 평가손익: **${signed(portfolio.profit)}P**\n`
          + `총자산: **${number(portfolio.totalAssets)}P** (포인트 + 코인)\n평가액은 코인별 매도 정산 금액이며, 1P 미만은 버립니다.\n상폐 코인은 거래 중단 · 갱신마다 10% 확률로 100P 복구 · 실패 시 잔여 수량 10% 소각 (0.01개 미만 버림).`, allowedMentions: { parse: [] } });
        return true;
      }
      const stockId = interaction.options.getString('종목');
      const period = interaction.options.getString('기간') ?? '24h';
      if (!stockId || stockId === 'all') {
        const quotes = STOCKS.map((stock) => store.getStockQuote(stock.id, period, marketTime));
        const first = quotes[0];
        const embed = new EmbedBuilder().setTitle(`코인 전체 시세 · ${first.label}`).setColor(0xB6ABFF)
          .setDescription(`전체 코인의 현재 가격을 한눈에 확인하세요.\n가격 기준: <t:${Math.floor(first.updatedAt / 1000)}:T> · 다음 갱신: <t:${Math.floor(first.nextUpdateAt / 1000)}:R>`)
          .addFields(...quotes.map((quote) => ({ name: quote.stock.name,
            value: `현재가 **${number(quote.price)}P**${quote.delisted ? ' · 상장폐지 (복구 대기)' : ''}\n기간 등락 **${signed(quote.change)}P (${changePercent(quote)})**\n`
              + `최저 ${number(quote.low)}P · 최고 ${number(quote.high)}P · ${quote.stock.risk}\n${stockRule(quote.stock)}` })))
          .setFooter({ text: '등락은 선택 기간의 첫 기록 대비 · 종목을 선택하면 상세 그래프 · 5분마다 갱신' });
        await interaction.editReply({ content: '전체 코인 시세를 채널에 표시합니다.', allowedMentions: { parse: [] } });
        const data = embed.toJSON();
        const payload = interaction.appPermissions?.has(PermissionFlagsBits.EmbedLinks) === false
          ? { content: [data.title, data.description, ...data.fields.map((field) => `**${field.name}**\n${field.value}`), data.footer.text].join('\n\n') }
          : { embeds: [embed] };
        await interaction.followUp({ ...payload, flags: 0, allowedMentions: { parse: [] } });
        try { await interaction.deleteReply(); } catch (error) { logger.error('Failed to remove market overview acknowledgement:', error); }
        return true;
      }
      const quote = store.getStockQuote(stockId, period, marketTime);
      const description = [quote.stock.description,
        `현재 가격: **${number(quote.price)}P**${quote.delisted ? ' · 상장폐지 (복구 대기)' : ''} · 변동성: ${quote.stock.risk}`,
        stockRule(quote.stock),
        `${quote.label} 첫 기록 대비: **${signed(quote.change)}P (${changePercent(quote)})**`,
        `기간 최저 ${number(quote.low)}P · 최고 ${number(quote.high)}P`,
        `가격 기준: <t:${Math.floor(quote.updatedAt / 1000)}:T> · 다음 갱신: <t:${Math.floor(quote.nextUpdateAt / 1000)}:R>`,
        quote.points.length <= 1 ? '첫 시세입니다. 다음 갱신부터 그래프가 쌓입니다.'
          : quote.partialRange ? '기간 기록이 부족해 첫 기록부터 등락률을 계산합니다. 봇이 꺼진 동안에는 가격 기록을 만들지 않습니다.'
            : '기록이 있는 구간만 표시합니다. 봇이 꺼진 동안에는 가격 기록을 만들지 않습니다.',
        '매수·매도는 별도 명령어로 실행합니다. 포인트 모의 코인 · 정산 차액은 수수료로 처리합니다.',
      ].join('\n');
      const embed = new EmbedBuilder().setTitle(`${quote.stock.name} · ${quote.label}`)
        .setColor(Number.parseInt(quote.stock.color.slice(1), 16)).setDescription(description);
      // Resolve private acknowledgement first so the chart follow-up is public.
      await interaction.editReply({ content: '현재 코인 시세와 그래프를 채널에 표시합니다.', allowedMentions: { parse: [] } });
      await sendCard(interaction, { embed, logger, filename: `coin-${stockId}-${period}.png`,
        alt: `${quote.stock.name} · ${quote.label} · 현재 ${number(quote.price)}P · 변화 ${signed(quote.change)}P · 최저 ${number(quote.low)}P · 최고 ${number(quote.high)}P`,
        render: () => render(quote),
        send: (payload) => {
          if (payload.files.length) payload.embeds[0].setDescription(
            `${quote.delisted ? '상장폐지 · 복구 대기\n' : ''}${stockRule(quote.stock)}\n다음 갱신: <t:${Math.floor(quote.nextUpdateAt / 1000)}:R> · 매수·매도: \`/매수\` \`/매도\` · 내 지갑: \`/내코인\``);
          return interaction.followUp({ ...payload, flags: 0 });
        },
      });
      try { await interaction.deleteReply(); } catch (error) { logger.error('Failed to remove stock acknowledgement:', error); }
    } catch (error) {
      if (!(error instanceof EconomyError)) logger.error('Failed to handle stock interaction:', error);
      const content = completed ? `${completed}\n거래는 저장되었습니다. /내코인 또는 /포인트로 확인해 주세요.`
        : error instanceof EconomyError ? error.message : '코인 처리 중 오류가 발생했습니다. /내코인 또는 /포인트로 현재 기록을 확인해 주세요.';
      const payload = { content, allowedMentions: { parse: [] } };
      try {
        if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
        else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
      } catch (replyError) { logger.error('Failed to send stock error:', replyError); }
    }
    return true;
  }
  return { handle };
}

module.exports = { STOCK_COMMANDS, createStockHandler };
