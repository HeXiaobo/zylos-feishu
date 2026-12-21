import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TARGET = 'open.feishu.cn:443';

function createZylosDir(t, componentConfig) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-proxy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'components', 'feishu');
  fs.mkdirSync(dataDir, { recursive: true });
  if (componentConfig) {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(componentConfig));
  }
  return root;
}

// A proxy that records each CONNECT target and refuses it, so no request leaves the host.
async function startProxy(t) {
  const connects = [];
  const server = http.createServer((req, res) => res.writeHead(405).end());
  server.on('connect', (req, socket) => {
    connects.push(req.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { connects, port: server.address().port };
}

async function runModule(code, env) {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('../', import.meta.url),
    env: { HOME: os.tmpdir(), ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  return stdout.trim();
}

async function proxyConfigFor(zylosDir) {
  return JSON.parse(await runModule(`
    import { getProxyConfig } from './src/lib/config.js';
    const proxy = getProxyConfig();
    console.log(JSON.stringify({ type: typeof proxy, value: proxy ?? null }));
  `, { ZYLOS_DIR: zylosDir }));
}

// Make one HTTPS request the way src/lib/message.js does: axios with proxy: getProxyConfig().
async function requestWithProxyConfig(env) {
  await runModule(`
    import axios from 'axios';
    import { getProxyConfig } from './src/lib/config.js';
    try {
      await axios({ method: 'GET', url: 'https://${TARGET.split(':')[0]}/open-apis/ping', timeout: 5000, proxy: getProxyConfig() });
    } catch {}
  `, env);
}

test('getProxyConfig returns undefined, not false, when no component proxy is configured', async t => {
  for (const config of [undefined, { proxy: { enabled: false, host: '127.0.0.1', port: 8080 } }]) {
    assert.deepEqual(await proxyConfigFor(createZylosDir(t, config)), { type: 'undefined', value: null });
  }
});

test('without a component proxy, requests go through the environment proxy (HTTPS_PROXY)', async t => {
  const envProxy = await startProxy(t);
  await requestWithProxyConfig({
    ZYLOS_DIR: createZylosDir(t),
    HTTPS_PROXY: `http://127.0.0.1:${envProxy.port}`,
  });
  assert.deepEqual(envProxy.connects, [TARGET]);
});

test('a configured component proxy is returned and takes precedence over the environment proxy', async t => {
  const envProxy = await startProxy(t);
  const componentProxy = await startProxy(t);
  const zylosDir = createZylosDir(t, { proxy: { enabled: true, host: '127.0.0.1', port: componentProxy.port } });

  assert.deepEqual(await proxyConfigFor(zylosDir), {
    type: 'object',
    value: { host: '127.0.0.1', port: componentProxy.port },
  });

  await requestWithProxyConfig({ ZYLOS_DIR: zylosDir, HTTPS_PROXY: `http://127.0.0.1:${envProxy.port}` });
  assert.deepEqual(componentProxy.connects, [TARGET]);
  assert.deepEqual(envProxy.connects, []);
});
