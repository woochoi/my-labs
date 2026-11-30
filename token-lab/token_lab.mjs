#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createApp } from './src/server.mjs';
import { claudeRoot } from './src/claude/catalog.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
const portArg = flag('port');
const startPort = portArg && portArg.includes('=') ? Number(portArg.split('=')[1]) : 8100;
if (!Number.isInteger(startPort) || startPort < 0 || startPort > 65535) {
  console.error('--port 값이 올바르지 않아요. 예: --port=8100');
  process.exit(1);
}
const home = process.env.TOKEN_LAB_HOME || path.join(os.homedir(), '.token-lab');
const app = createApp({ claudeRoot: claudeRoot(), home });

function listen(port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => { app.server.off('listening', onListening); reject(e); };
    const onListening = () => { app.server.off('error', onError); resolve(app.server.address().port); };
    app.server.once('error', onError);
    app.server.once('listening', onListening);
    app.server.listen(port, '127.0.0.1');
  });
}

let port;
for (let i = 0; i <= 10; i++) {
  try { port = await listen(startPort === 0 ? 0 : startPort + i); break; } catch (e) {
    if (e.code !== 'EADDRINUSE' || i === 10) {
      console.error(`서버를 시작하지 못했어요: ${e.message}`);
      process.exit(1);
    }
  }
}

const url = `http://127.0.0.1:${port}`;
console.log(`token-lab 이 실행 중이에요: ${url}`);
console.log(`vLLM 주소는 ${url}/vllm/v1 로 바꿔 쓰면 돼요. 끝내려면 Ctrl+C 를 누르세요.`);

if (flag('open')) {
  const [cmd, cargs] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(cmd, cargs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* 무시 */ }
}

const stop = () => { app.close().finally(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
