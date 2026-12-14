import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const component = 'feishu';
const repo = new URL('../', import.meta.url);

function createLayout(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${component}-paths-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const zylos = path.join(root, 'zylos');
  const data = path.join(root, 'mounted-data');
  const fallback = path.join(home, 'zylos', 'components', component);
  fs.mkdirSync(fallback, { recursive: true });
  fs.mkdirSync(data);
  fs.mkdirSync(path.join(zylos, 'components'), { recursive: true });
  fs.symlinkSync(data, path.join(zylos, 'components', component), 'dir');
  return { home, zylos, data, fallback };
}

function runNode(args, env) {
  return execFileSync(process.execPath, args, {
    cwd: repo,
    env: { TZ: 'Asia/Singapore', ...env },
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
}

function readDataDir(env) {
  return runNode(['--input-type=module', '-e', `
    import { DATA_DIR } from './src/lib/config.js';
    console.log(DATA_DIR);
  `], env);
}

test('config resolves the data directory under ZYLOS_DIR', t => {
  const { home, zylos } = createLayout(t);
  assert.equal(readDataDir({ HOME: home, ZYLOS_DIR: zylos }), path.join(zylos, 'components', component));
});

test('config falls back to HOME/zylos when ZYLOS_DIR is unset', t => {
  const { home, fallback } = createLayout(t);
  assert.equal(readDataDir({ HOME: home }), fallback);
});

test('pre-upgrade backs up the config in the mounted data directory', t => {
  const { home, zylos, data, fallback } = createLayout(t);
  const config = '{"enabled":false}\n';
  fs.writeFileSync(path.join(data, 'config.json'), config);
  fs.writeFileSync(path.join(fallback, 'config.json'), '{"enabled":true}\n');

  runNode(['hooks/pre-upgrade.js'], { HOME: home, ZYLOS_DIR: zylos });

  assert.equal(fs.readFileSync(path.join(data, 'config.json.backup'), 'utf8'), config);
  assert.equal(fs.existsSync(path.join(fallback, 'config.json.backup')), false);
});
