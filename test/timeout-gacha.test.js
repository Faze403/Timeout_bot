const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHarness } = require('../test-support/bot-harness');

test('a timeout winner draws independently for 30 seconds or an off-banner minute', async (t) => {
  for (const [timeoutOutcomeRoll, duration, announcement] of [
    [0, 30_000, /픽업 당첨!!! 30초/],
    [1, 60_000, /픽뚫이에요!!! 1분/],
  ]) {
    await t.test(`${duration}ms`, async () => {
      const harness = createHarness({ timeoutRoll: 0.0079, timeoutOutcomeRoll });
      await harness.handle(harness.createMessage());
      assert.deepEqual(harness.calls.draws, [8_145_060, 2]);
      assert.equal(harness.calls.timeoutDraws, 1);
      assert.equal(harness.calls.timeouts.length, 1);
      assert.equal(harness.calls.timeouts[0].duration, duration);
      assert.equal(harness.calls.records.length, 1);
      assert.equal(harness.calls.messages.length, 1);
      assert.match(harness.calls.messages[0], announcement);
      assert.match(harness.calls.messages[0], /0\.8%/);
      assert.match(harness.calls.messages[0], /픽업: 30초\(50%\) \/ 픽뚫: 1분\(50%\)/);
      assert.equal(harness.calls.errors.length, 0);
    });
  }
});

test('non-winners, exempt owners, and lottery winners skip the duration draw', async (t) => {
  for (const [name, options, isOwner] of [
    ['timeout boundary', { timeoutRoll: 0.008 }, false],
    ['owner exemption', { timeoutRoll: 0 }, true],
    ['lottery win', { lottoRoll: 0, timeoutRoll: 0 }, false],
  ]) {
    await t.test(name, async () => {
      const harness = createHarness({ ...options, timeoutOutcomeRoll: 1 });
      const message = harness.createMessage();
      if (isOwner) message.author.id = 'owner';
      await harness.handle(message);
      assert.deepEqual(harness.calls.draws, [8_145_060]);
      assert.equal(harness.calls.timeouts.length, 0);
      assert.equal(harness.calls.records.length, isOwner ? 1 : 0);
    });
  }
});

test('an off-banner timeout failure is not announced or counted', async () => {
  const harness = createHarness({
    timeoutRoll: 0, timeoutOutcomeRoll: 1, timeoutError: new Error('Missing Permissions'),
  });
  await harness.handle(harness.createMessage());
  assert.equal(harness.calls.timeouts[0].duration, 60_000);
  assert.equal(harness.calls.records.length, 0);
  assert.equal(harness.calls.messages.length, 0);
  assert.equal(harness.calls.errors.length, 1);
});

test('a manual timeout uses the requested duration and skips the gacha draw', async () => {
  const harness = createHarness({ timeoutOutcomeRoll: 1 });
  await harness.interact(harness.createInteraction('to', { userId: 'owner' }));
  assert.equal(harness.calls.timeouts[0].duration, 600_000);
  assert.deepEqual(harness.calls.draws, []);
  assert.equal(harness.calls.records.length, 0);
  assert.doesNotMatch(harness.calls.messages[0], /픽뚫|픽업/);
});

test('failed or ineligible fresh member lookups skip moderation and rewards', async (t) => {
  for (const lottery of [false, true]) {
    for (const unavailable of [false, true]) {
      await t.test(`${lottery ? 'kick' : 'timeout'}: ${unavailable ? 'fetch failed' : 'permission changed'}`, async () => {
        const harness = createHarness({ lottoRoll: lottery ? 0 : 1, timeoutRoll: 0,
          economyStore: {
            useShield() { assert.fail('No shield may be used without a verified eligible member.'); },
            rewardTimeout() { assert.fail('No points may be awarded without a successful timeout.'); },
          },
        });
        const message = harness.createMessage();
        message.guild.members.fetch = async () => {
          if (unavailable) throw new Error('Member lookup failed');
          return { ...message.member, kickable: false, moderatable: false };
        };
        await harness.handle(message);
        assert.equal(harness.calls.kicks.length, 0);
        assert.equal(harness.calls.timeouts.length, 0);
        assert.equal(harness.calls.records.length, 0);
        assert.equal(harness.calls.messages.length, 0);
        assert.equal(harness.calls.errors.length, unavailable ? 1 : 0);
      });
    }
  }
});

test('losing messages do not request a fresh member', async () => {
  const harness = createHarness();
  const message = harness.createMessage();
  message.guild.members.fetch = async () => { assert.fail('Non-winners should not make REST requests.'); };
  await harness.handle(message);
  assert.equal(harness.calls.errors.length, 0);
});
