import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const zylos = path.join(root, 'projected');
  const fallback = path.join(home, 'zylos');
  fs.mkdirSync(fallback, { recursive: true });
  fs.mkdirSync(zylos);
  fs.writeFileSync(path.join(fallback, '.env'), 'FEISHU_APP_ID=home-fixture\nFEISHU_APP_SECRET=home-secret\n');
  fs.writeFileSync(path.join(zylos, '.env'), 'FEISHU_APP_ID=projected-fixture\nFEISHU_APP_SECRET=projected-secret\n');
  return { home, zylos };
}

function runModule(code, env) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('../', import.meta.url),
    env: { TZ: 'Asia/Singapore', ...env },
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
}

function loadCredentials(env) {
  const output = runModule(`
    import './src/lib/load-env.js';
    import { getCredentials } from './src/lib/config.js';
    console.log(JSON.stringify(getCredentials()));
  `, env);
  return JSON.parse(output);
}

test('loads credentials from ZYLOS_DIR/.env', t => {
  const { home, zylos } = createFixture(t);
  assert.deepEqual(loadCredentials({ HOME: home, ZYLOS_DIR: zylos }), {
    app_id: 'projected-fixture',
    app_secret: 'projected-secret',
  });
});

test('falls back to HOME/zylos/.env when ZYLOS_DIR is unset', t => {
  const { home } = createFixture(t);
  assert.deepEqual(loadCredentials({ HOME: home }), {
    app_id: 'home-fixture',
    app_secret: 'home-secret',
  });
});

test('dotenv preserves credential variables already in the process environment', t => {
  const { home, zylos } = createFixture(t);
  assert.deepEqual(loadCredentials({
    HOME: home,
    ZYLOS_DIR: zylos,
    FEISHU_APP_ID: 'inherited-fixture',
    FEISHU_APP_SECRET: 'inherited-secret',
  }), {
    app_id: 'inherited-fixture',
    app_secret: 'inherited-secret',
  });
});

test('credential sync skips when the sandbox hook sees no app credentials', t => {
  const { home, zylos } = createFixture(t);
  fs.writeFileSync(path.join(zylos, '.env'), '');

  const output = runModule(`
    import { syncCredentialsToLarkCli } from './hooks/post-install-shared.js';
    // Keep expected hook guidance out of the machine-readable output.
    console.warn = () => {};
    console.log(JSON.stringify(syncCredentialsToLarkCli()));
  `, { HOME: home, ZYLOS_DIR: zylos, PATH: zylos });

  assert.deepEqual(JSON.parse(output), { skipped: true, reason: 'credentials_missing' });
  assert.equal(fs.existsSync(path.join(home, '.lark-cli')), false);
});
