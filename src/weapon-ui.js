const { randomInt, randomUUID } = require('node:crypto');
const { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { withMemberLock, RULES } = require('./economy-rules');
const { EconomyError } = require('./economy-store');
const { WEAPON_NAME, WEAPON_CLOSED_NOTICE, ENHANCEMENT_STEPS, weaponSalePrice } = require('./weapon-rules');

const WEAPON_COMMANDS = [
  new SlashCommandBuilder().setName('강화').setDescription('포인트로 무기를 강화합니다. 모든 단계에서 실패 시 단계 유지, 16강 도전부터 타임아웃 횟수 소모.'),
  new SlashCommandBuilder().setName('강화확률').setDescription('1~20강의 성공 확률·강화 비용·무기 판매가를 확인합니다.'),
  new SlashCommandBuilder().setName('무기판매').setDescription('현재 무기의 판매가를 확인하고, 판매 후 기본 0강 무기로 돌아갑니다.'),
].map((command) => command.setDMPermission(false).setDefaultMemberPermissions(null));
const number = (value) => value.toLocaleString('ko-KR');
const isSaleButton = (interaction) => interaction.isButton?.() && /^weapon-sale:(confirm|cancel):[\w-]+$/.test(interaction.customId ?? '');

function createWeaponHandler(store, stats, { randomInteger = randomInt, now = Date.now, logger = console } = {}) {
  const confirmations = new Map();
  async function announce(interaction, content) {
    try {
      // Resolve the private defer first; Discord otherwise treats the first follow-up as that private reply.
      await interaction.editReply({ content: '무기 처리 결과를 저장했습니다. 결과를 채널에 공개합니다.', components: [] });
      await interaction.followUp({ content, flags: 0, allowedMentions: { parse: [] } });
    } catch (error) {
      logger.error('Failed to announce saved weapon result:', error);
      await interaction.editReply({ content: `${content}\n결과는 저장되었습니다. 같은 요청을 다시 처리하지 않습니다.`, components: [], allowedMentions: { parse: [] } });
    }
  }

  return async (interaction) => {
    const saleButton = isSaleButton(interaction);
    if (!saleButton && (!interaction.isChatInputCommand?.() || !WEAPON_COMMANDS.some((c) => c.name === interaction.commandName))) return false;
    try {
      if (store.weaponServiceClosed) throw new EconomyError(WEAPON_CLOSED_NOTICE);
      if (!interaction.guild) {
        await interaction.reply({ content: '이 명령어는 서버에서만 사용할 수 있습니다.', flags: MessageFlags.Ephemeral });
        return true;
      }
      if (saleButton) {
        const [, action, nonce] = interaction.customId.split(':');
        const quote = confirmations.get(nonce);
        if (!quote || quote.expiresAt <= now()) { confirmations.delete(nonce); throw new EconomyError('판매 확인이 만료되었거나 이미 처리되었습니다. /무기판매로 다시 확인해 주세요.'); }
        if (quote.userId !== interaction.user.id || quote.guildId !== interaction.guild.id) throw new EconomyError('본인이 요청한 무기만 판매할 수 있습니다.');
        await interaction.deferUpdate();
        let result;
        await withMemberLock(interaction.guild.id, interaction.user.id, () => {
          if (confirmations.get(nonce) !== quote) throw new EconomyError('이미 처리한 판매 요청입니다.');
          if (quote.expiresAt <= now()) throw new EconomyError('판매 확인이 만료되었습니다. /무기판매로 다시 확인해 주세요.');
          if (action === 'cancel') { confirmations.delete(nonce); return; }
          result = store.sellWeapon(quote.guildId, quote.userId, `weapon-sale:${nonce}`, quote, new Date(now()));
          confirmations.delete(nonce);
        });
        if (action === 'cancel') {
          await interaction.editReply({ content: '무기 판매를 취소했습니다.', components: [] });
          return true;
        }
        await announce(interaction, `<@${interaction.user.id}> **${WEAPON_NAME} +${result.soldLevel}강 판매 완료!**\n`
          + `판매 금액: **${number(result.payout)}P** · 잔액: **${number(result.balance)}P**\n기본 **0강 무기**로 돌아왔습니다. 사용한 타임아웃 횟수는 반환되지 않습니다.`);
        return true;
      }
      if (interaction.commandName === '강화확률') {
        await interaction.reply({ content: `**${WEAPON_NAME} · 강화 확률표 / 판매가**\n`
          + ENHANCEMENT_STEPS.map((step) => `${step.targetLevel}강: ${step.successPercent}% · ${number(step.pointCost)}P`
            + (step.timeoutCost ? ` · 타임아웃 ${step.timeoutCost}회` : '') + ` · 판매 ${number(weaponSalePrice(step.targetLevel))}P`).join('\n')
          + '\n\n모든 단계에서 강화에 실패해도 현재 강화 단계가 유지됩니다. 16강 도전부터는 타임아웃 횟수도 소모합니다. 비용은 성공·실패 모두 소모합니다. 판매하면 포인트를 받고 0강으로 돌아갑니다. 0강은 판매 불가, 최대 20강입니다.',
        flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return true;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (interaction.commandName === '무기판매') {
        const weapon = store.getWeapon(interaction.guild.id, interaction.user.id);
        if (weapon.level === 0) throw new EconomyError('0강 무기는 판매할 수 없습니다. /강화로 먼저 강화해 주세요.');
        for (const [id, quote] of confirmations) if (quote.expiresAt <= now()) confirmations.delete(id);
        if (confirmations.size >= 10_000) throw new EconomyError('판매 확인 요청이 많습니다. 잠시 후 다시 시도해 주세요.');
        const nonce = randomUUID();
        confirmations.set(nonce, { guildId: interaction.guild.id, userId: interaction.user.id,
          level: weapon.level, attempts: weapon.attempts, expiresAt: now() + RULES.confirmationMs });
        const buttons = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`weapon-sale:confirm:${nonce}`).setLabel('무기 판매').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`weapon-sale:cancel:${nonce}`).setLabel('취소').setStyle(ButtonStyle.Secondary),
        );
        await interaction.editReply({ content: `**${WEAPON_NAME} +${weapon.level}강**을 **${number(weaponSalePrice(weapon.level))}P**에 판매할까요?\n`
          + '판매하면 기본 **0강 무기**로 돌아갑니다. 이미 사용한 포인트·타임아웃 횟수는 반환되지 않습니다.\n판매 버튼을 눌러야 진행되며, 확인은 2분 동안 유효합니다.', components: [buttons], allowedMentions: { parse: [] } });
        return true;
      }
      let result;
      await withMemberLock(interaction.guild.id, interaction.user.id, () => {
        const total = stats.getGuildStats(interaction.guild.id).entries.find((e) => e.userId === interaction.user.id)?.count ?? 0;
        result = store.enhanceWeapon(interaction.guild.id, interaction.user.id, total, interaction.id, new Date(now()), randomInteger);
      });
      const salePrice = weaponSalePrice(result.level);
      const lossPercent = result.pointsSpentComplete && result.pointsSpent > 0
        ? `${((result.pointsSpent - salePrice) / result.pointsSpent * 100).toFixed(2)}%` : null;
      await announce(interaction, `<@${interaction.user.id}> **${WEAPON_NAME} · 강화 ${result.succeeded ? '성공!' : '실패'}**\n`
        + `${result.previousLevel}강 → **${result.level}강** · 성공 확률 ${result.successPercent}%\n`
        + `사용: **${number(result.pointCost)}P**${result.timeoutCost ? ` · 타임아웃 **${result.timeoutCost}회**` : ''}\n`
        + `마지막 0강 이후 누적 사용: **${result.pointsSpentComplete ? '' : '최소 '}${number(result.pointsSpent)}P**${result.pointsSpentComplete ? '' : ' (이전 기록 일부 누락)'}\n`
        + `현재 무기 판매가: **${number(salePrice)}P**${result.level === 0 ? ' (0강은 판매 불가)' : ''}\n`
        + `판매 시 손해율: **${lossPercent ?? '계산 불가'}**${result.pointsSpentComplete ? '' : ' (이전 기록 일부 누락)'}\n`
        + `잔액: ${number(result.balance)}P · 사용 가능한 타임아웃: ${number(result.timeoutsAvailable)}회\n`
        + (result.level === 20 ? '최대 20강 달성! 축하합니다!' : result.succeeded ? '/내프로필에서 무기와 판매가를 확인하세요.'
          : '강화에 실패했지만 현재 강화 단계는 유지됩니다. 비용은 소모되었습니다.'));
    } catch (error) {
      if (!(error instanceof EconomyError)) logger.error('Failed to process weapon:', error);
      const content = error instanceof EconomyError ? error.message : '무기 처리 중 오류가 발생했습니다. /내프로필에서 현재 상태를 확인해 주세요.';
      if (interaction.deferred) await interaction.editReply({ content, components: [] });
      else if (!interaction.replied) await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
    return true;
  };
}

module.exports = { WEAPON_COMMANDS, createWeaponHandler };
