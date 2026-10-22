const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Windows restart helper replaces only its own bot, backs up data, and supports a safe dry run',
  { skip: process.platform !== 'win32', timeout: 55_000 }, async (t) => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-launchers-'));
    const root = path.join(temporary, 'bot with spaces');
    const other = path.join(temporary, 'another checkout');
    const pids = new Set();
    t.after(async () => {
      for (const directory of [root, other]) {
        const recorded = path.join(directory, 'data', 'test-pids.txt');
        if (fs.existsSync(recorded)) for (const pid of fs.readFileSync(recorded, 'utf8').trim().split('\n').map(Number)) pids.add(pid);
      }
      for (const pid of pids) { try { process.kill(pid); } catch { /* Already stopped. */ } }
      await sleep(300);
      assert.equal(path.dirname(temporary), os.tmpdir());
      fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    for (const directory of [root, other]) {
      fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'index.js'),
        "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'data', 'test-pids.txt'), process.pid + '\\n'); setInterval(() => {}, 1000);");
    }
    fs.mkdirSync(path.join(root, 'scripts'));
    for (const file of ['restart-bot.ps1', 'windows-helpers.ps1']) {
      fs.copyFileSync(path.join(__dirname, '..', 'scripts', file), path.join(root, 'scripts', file));
    }
    fs.writeFileSync(path.join(root, 'data', 'economy.json'), '{"fixture":"balances and holdings"}');
    fs.writeFileSync(path.join(root, 'data', 'timeout-counts.json'), '{"fixture":"counts"}');
    const target = spawn(process.execPath, [path.join(root, 'index.js')], { windowsHide: true, stdio: 'ignore' });
    const untouched = spawn(process.execPath, [path.join(other, 'index.js')], { windowsHide: true, stdio: 'ignore' });
    pids.add(target.pid); pids.add(untouched.pid);
    await sleep(500);
    const script = path.join(root, 'scripts', 'restart-bot.ps1');
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script];
    const result = await run('powershell.exe', [...args, '-WhatIf'], { windowsHide: true });
    assert.match(result.stdout, /What\s?if:/i);
    assert.doesNotThrow(() => process.kill(target.pid, 0));
    assert.equal(fs.existsSync(path.join(root, 'data', 'backups')), false);

    const restarted = await run('powershell.exe', args, { windowsHide: true, timeout: 35_000 });
    assert.match(restarted.stdout, /PID \d+/);
    const recorded = fs.readFileSync(path.join(root, 'data', 'test-pids.txt'), 'utf8').trim().split('\n').map(Number);
    for (const pid of recorded) pids.add(pid);
    assert.equal(recorded.length, 2);
    assert.throws(() => process.kill(target.pid, 0));
    assert.doesNotThrow(() => process.kill(recorded[1], 0));
    assert.doesNotThrow(() => process.kill(untouched.pid, 0));
    const backups = fs.readdirSync(path.join(root, 'data', 'backups'));
    assert.equal(backups.length, 1);
    for (const file of ['economy.json', 'timeout-counts.json']) {
      assert.equal(fs.readFileSync(path.join(root, 'data', 'backups', backups[0], file), 'utf8'),
        fs.readFileSync(path.join(root, 'data', file), 'utf8'));
    }
  });

test('VBS launchers find adjacent scripts even in paths containing spaces',
  { skip: process.platform !== 'win32', timeout: 20_000 }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout vbs launchers '));
    t.after(() => {
      assert.equal(path.dirname(root), os.tmpdir());
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    fs.mkdirSync(path.join(root, 'scripts'));
    for (const [launcher, helper] of [['restart-hidden.vbs', 'restart-bot.ps1'], ['deploy-web.vbs', 'deploy-web.ps1']]) {
      fs.copyFileSync(path.join(__dirname, '..', launcher), path.join(root, launcher));
      const result = path.join(root, helper + '.result');
      fs.writeFileSync(path.join(root, 'scripts', helper),
        `param([switch]$ShowResult)\n[IO.File]::WriteAllText((Join-Path $PSScriptRoot '..\\${helper}.result'), [string]$ShowResult)\n`);
      await run('cscript.exe', ['//nologo', path.join(root, launcher)], { windowsHide: true });
      for (let retry = 0; retry < 30 && !fs.existsSync(result); retry += 1) await sleep(200);
      assert.equal(fs.readFileSync(result, 'utf8'), 'True');
    }
  });
