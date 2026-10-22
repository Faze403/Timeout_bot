const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

async function acquireRuntimeLock(directory) {
  const resolved = fs.realpathSync(directory);
  const scope = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const id = createHash('sha256').update(scope).digest('hex').slice(0, 32);
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\timeout-bot-${id}`
    : path.join(os.tmpdir(), `timeout-bot-${id}.sock`);
  const server = net.createServer((socket) => socket.end());
  server.unref();
  const listen = () => new Promise((resolve, reject) => {
    const failed = (error) => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed); server.once('listening', ready); server.listen(endpoint);
  });
  try { await listen(); } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    if (process.platform !== 'win32') {
      // A crashed Unix process can leave a socket file behind; Windows pipes are removed by the OS.
      const active = await new Promise((resolve) => {
        const socket = net.createConnection(endpoint);
        const finish = (value) => { socket.destroy(); resolve(value); };
        socket.once('connect', () => finish(true));
        socket.once('error', (failure) => finish(!['ECONNREFUSED', 'ENOENT'].includes(failure.code)));
        socket.setTimeout(1000, () => finish(true));
      });
      if (!active) {
        try { if (fs.lstatSync(endpoint).isSocket()) fs.unlinkSync(endpoint); } catch (failure) {
          if (failure.code !== 'ENOENT') throw failure;
        }
        await listen();
      } else throw new Error('이 프로젝트의 봇이 이미 실행 중입니다. 중복 실행을 중단합니다.');
    } else throw new Error('이 프로젝트의 봇이 이미 실행 중입니다. 중복 실행을 중단합니다.');
  }
  let closing;
  return () => closing ??= new Promise((resolve) => server.close(resolve));
}

module.exports = { acquireRuntimeLock };
