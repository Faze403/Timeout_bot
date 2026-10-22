const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const { acquireRuntimeLock } = require('../src/runtime-lock');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-runtime-lock-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}

test('one project admits one runtime and releases ownership on a normal stop', async (t) => {
  const root = directory(t);
  const release = await acquireRuntimeLock(root);
  await assert.rejects(acquireRuntimeLock(root), /이미 실행 중/);
  await release(); await release();
  const next = await acquireRuntimeLock(root);
  await next();
});

test('independent project directories can run at the same time', async (t) => {
  const first = await acquireRuntimeLock(directory(t));
  const second = await acquireRuntimeLock(directory(t));
  await first(); await second();
});

test('a killed runtime cannot leave a permanent lock behind', async (t) => {
  const root = directory(t);
  const child = spawn(process.execPath, ['-e', `
    require(${JSON.stringify(path.resolve(__dirname, '../src/runtime-lock'))}).acquireRuntimeLock(process.argv[1]).then(() => {
      process.on('message', () => {}); process.send('locked');
    }).catch(() => process.exit(1));
  `, root], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  assert.deepEqual(await once(child, 'message'), ['locked', undefined]);
  await assert.rejects(acquireRuntimeLock(root), /이미 실행 중/);
  const stopped = once(child, 'exit'); child.kill(); await stopped;
  const release = await acquireRuntimeLock(root);
  await release();
});
