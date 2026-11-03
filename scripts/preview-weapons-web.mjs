import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoWeapons } from './weapons-demo.mjs';

const root = path.resolve(fileURLToPath(new URL('../web/', import.meta.url)));
const portIndex = process.argv.indexOf('--port');
const port = portIndex >= 0 ? Number(process.argv[portIndex + 1]) : 4173;
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid preview port.');
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method !== 'GET') { response.writeHead(405).end(); return; }
  if (url.pathname === '/api/weapons') {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    if (url.searchParams.get('preview') === 'error') { response.writeHead(503).end('{}'); return; }
    response.end(JSON.stringify(demoWeapons(url.searchParams.get('preview')))); return;
  }
  let decoded;
  try { decoded = decodeURIComponent(url.pathname); } catch { response.writeHead(400).end(); return; }
  const target = path.resolve(root, decoded === '/' ? 'index.html' : `.${decoded}`);
  if (!target.startsWith(`${root}${path.sep}`) || !mime[path.extname(target)]) { response.writeHead(404).end(); return; }
  try {
    const content = await readFile(target);
    response.setHeader('Content-Type', mime[path.extname(target)]);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    response.end(content);
  } catch { response.writeHead(404).end(); }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`서버 무기고 미리보기: http://127.0.0.1:${port}`);
  console.log('예시 데이터만 사용합니다. 실제 봇 실행·로그인·데이터 변경·외부 배포를 하지 않습니다.');
});
