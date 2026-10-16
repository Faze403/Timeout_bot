const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHarness } = require('../test-support/bot-harness');

test('lottery winner is kicked and announced without a timeout', async () => {
  const { calls, createMessage, handle } = createHarness({ lottoRoll: 0, timeoutRoll: 0 });
  await handle(createMessage());

  assert.deepEqual(calls.draws, [8_145_060]);
  assert.equal(calls.kicks.length, 1);
  assert.equal(calls.timeouts.length, 0);
  assert.equal(calls.timeoutDraws, 0);
  assert.equal(calls.messages.length, 1);
  assert.match(calls.messages[0], /<@member>/);
  assert.match(calls.messages[0], /추방/);
  assert.match(calls.messages[0], /1\/8,145,060/);
  assert.equal(calls.errors.length, 0);
});

test('other lottery outcomes do not kick', async (t) => {
  for (const lottoRoll of [1, 8_145_059]) {
    await t.test(`draw ${lottoRoll}`, async () => {
      const { calls, createMessage, handle } = createHarness({ lottoRoll });
      await handle(createMessage());
      assert.deepEqual(calls.draws, [8_145_060]);
      assert.equal(calls.kicks.length, 0);
      assert.equal(calls.timeouts.length, 0);
      assert.equal(calls.messages.length, 0);
    });
  }
});

test('losing the lottery still allows the existing 30-second timeout', async () => {
  const { calls, createMessage, handle } = createHarness({ timeoutRoll: 0.0079 });
  await handle(createMessage());
  assert.equal(calls.kicks.length, 0);
  assert.equal(calls.timeouts.length, 1);
  assert.equal(calls.timeouts[0].duration, 30_000);
  assert.match(calls.messages[0], /0\.8%/);
});

test('the existing timeout probability excludes its upper boundary', async () => {
  const { calls, createMessage, handle } = createHarness({ timeoutRoll: 0.008 });
  await handle(createMessage());
  assert.equal(calls.timeouts.length, 0);
});

test('a member who cannot be kicked can still receive a timeout', async () => {
  const { calls, createMessage, handle } = createHarness({ lottoRoll: 0, timeoutRoll: 0 });
  const message = createMessage();
  message.member.kickable = false;
  await handle(message);
  assert.deepEqual(calls.draws, [2]);
  assert.equal(calls.kicks.length, 0);
  assert.equal(calls.timeouts.length, 1);
});

test('a kickable member who cannot be timed out can win the lottery', async () => {
  const { calls, createMessage, handle } = createHarness({ lottoRoll: 0 });
  const message = createMessage();
  message.member.moderatable = false;
  await handle(message);
  assert.equal(calls.kicks.length, 1);
  assert.equal(calls.timeouts.length, 0);
});

test('the owner wins an exemption announcement without being kicked', async () => {
  const { calls, createMessage, handle } = createHarness({ lottoRoll: 0, timeoutRoll: 0 });
  const message = createMessage();
  message.author.id = 'owner';
  message.member.kickable = false;
  message.member.moderatable = false;
  await handle(message);
  assert.equal(calls.draws.length, 1);
  assert.equal(calls.kicks.length, 0);
  assert.equal(calls.timeouts.length, 0);
  assert.match(calls.messages[0], /서버장/);
  assert.match(calls.messages[0], /면제/);
});

test('the existing owner timeout exemption still works after a lottery loss', async () => {
  const { calls, createMessage, handle } = createHarness({ timeoutRoll: 0 });
  const message = createMessage();
  message.author.id = 'owner';
  message.member.kickable = false;
  message.member.moderatable = false;
  await handle(message);
  assert.equal(calls.kicks.length, 0);
  assert.equal(calls.timeouts.length, 0);
  assert.equal(calls.messages.length, 1);
  assert.match(calls.messages[0], /0\.8%/);
});

test('ineligible messages do not trigger either lottery', async (t) => {
  const cases = [
    ['direct message', (message) => { message.guild = null; }],
    ['missing member', (message) => { message.member = null; }],
    ['bot message', (message) => { message.author.bot = true; }],
    ['timed-out member', (message) => { message.member.isCommunicationDisabled = () => true; }],
  ];
  for (const [name, changeMessage] of cases) {
    await t.test(name, async () => {
      const { calls, createMessage, handle } = createHarness({ lottoRoll: 0, timeoutRoll: 0 });
      const message = createMessage();
      changeMessage(message);
      await handle(message);
      assert.equal(calls.draws.length, 0);
      assert.equal(calls.timeoutDraws, 0);
      assert.equal(calls.kicks.length, 0);
      assert.equal(calls.timeouts.length, 0);
      assert.equal(calls.messages.length, 0);
    });
  }
});

test('a failed kick is logged without a success announcement or fallback timeout', async () => {
  const { calls, createMessage, handle } = createHarness({
    lottoRoll: 0, timeoutRoll: 0, kickError: new Error('Missing Permissions'),
  });
  await handle(createMessage());
  assert.equal(calls.kicks.length, 1);
  assert.equal(calls.timeouts.length, 0);
  assert.equal(calls.messages.length, 0);
  assert.equal(calls.errors.length, 1);
});

test('an announcement failure after kicking does not apply a timeout', async () => {
  const { calls, createMessage, handle } = createHarness({
    lottoRoll: 0, timeoutRoll: 0, sendError: new Error('Missing Access'),
  });
  await handle(createMessage());
  assert.equal(calls.kicks.length, 1);
  assert.equal(calls.timeouts.length, 0);
  assert.equal(calls.errors.length, 1);
});

test('an unavailable permission check is caught before any moderation', async () => {
  const { calls, createMessage, handle } = createHarness({ lottoRoll: 0, timeoutRoll: 0 });
  const message = createMessage();
  Object.defineProperty(message.member, 'kickable', {
    get() { throw new Error('GuildUncachedMe'); },
  });
  await handle(message);
  assert.equal(calls.kicks.length, 0);
  assert.equal(calls.timeouts.length, 0);
  assert.equal(calls.errors.length, 1);
});
