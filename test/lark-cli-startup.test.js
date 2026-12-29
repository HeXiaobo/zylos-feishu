import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repo = fileURLToPath(new URL('../', import.meta.url));
const component = 'feishu';
const prefix = component.toUpperCase();

async function freePort() {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

// Run the real entry point with a controlled setup worker. A hung worker must
// not hold readiness, and a thrown error must be handled by the service.
for (const scenario of ['hangs', 'throws']) {
  test(`service starts when lark-cli startup setup ${scenario}`, { timeout: 7000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-cli-service-'));
    const home = path.join(root, 'home');
    const data = path.join(root, 'components', component);
    const hooks = path.join(root, 'hooks');
    const appId = 'fixture-component';
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(data, { recursive: true });
    fs.mkdirSync(home);
    fs.mkdirSync(hooks);
    fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
    fs.copyFileSync(path.join(repo, 'package.json'), path.join(root, 'package.json'));
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(hooks, 'ensure-lark-cli.js'), scenario === 'hangs'
      ? "console.log('fixture worker started'); setInterval(() => {}, 1000);"
      : "throw new Error('untrusted fixture worker error');");
    const port = await freePort();
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
      enabled: true, transport: 'webhook', connection_mode: 'webhook', webhook_port: port,
      bot: { app_id: appId, open_id: 'ou_fixture', verification_token: 'fixture-verify' },
    }));
    const child = spawn(process.execPath, [path.join(root, 'src/index.js')], {
      env: {
        HOME: home, ZYLOS_DIR: root, PATH: '/usr/bin:/bin',
        [prefix + '_APP_ID']: appId, [prefix + '_APP_SECRET']: 'fixture-secret',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    let output = '';
    const append = chunk => { output += chunk; };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    try {
      const deadline = Date.now() + 4500;
      const workerSignal = scenario === 'hangs' ? 'fixture worker started' : 'warned (worker failed)';
      while ((!output.includes(workerSignal) || !output.includes('server running on')) && child.exitCode === null && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      assert.ok(output.includes(workerSignal), output);
      assert.ok(output.includes('server running on'), output);
      assert.doesNotMatch(output, /untrusted fixture worker error/);
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
      assert.equal((await response.json()).status, 'ok');
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  });
}
