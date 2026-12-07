import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDmAllowed } from '../src/lib/dm-policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = path.join(ROOT, 'src/admin.js');
const POST_UPGRADE = path.join(ROOT, 'hooks/post-upgrade.js');

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-owner-setup-'));
  test.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function configPath(home) {
  return path.join(home, 'zylos/components/feishu/config.json');
}

function writeConfig(home, value) {
  fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
  fs.writeFileSync(configPath(home), JSON.stringify(value, null, 2));
}

function runAdmin(home, ...args) {
  return spawnSync(process.execPath, [ADMIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  });
}

test('bind-owner persists the explicitly supplied Feishu open_id from the local CLI', () => {
  const home = tempHome();
  writeConfig(home, {
    owner: { bound: false, user_id: 'stale-user', open_id: '', name: '' },
    dmPolicy: 'owner',
    groups: { oc_keep: { name: 'Keep' } },
  });

  const result = runAdmin(home, 'bind-owner', 'ou_trusted-operator_01', 'Trusted', 'Operator');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Owner bound to ou_trusted-operator_01 \(Trusted Operator\)/);
  assert.match(result.stdout, /does not send a Feishu message/);

  const saved = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
  assert.deepEqual(saved.owner, {
    bound: true,
    user_id: '',
    open_id: 'ou_trusted-operator_01',
    name: 'Trusted Operator',
  });
  assert.equal(saved.dmPolicy, 'owner');
  assert.equal(saved.groups.oc_keep.name, 'Keep');
  assert.equal(isDmAllowed(saved, { openId: 'ou_trusted-operator_01' }), true);
  assert.equal(isDmAllowed(saved, { openId: 'ou_unsolicited_sender' }), false);
});

test('bind-owner rejects missing or malformed Feishu open_id without changing owner config', () => {
  for (const args of [[], ['user_123'], ['ou_'], ['ou_has spaces']]) {
    const home = tempHome();
    writeConfig(home, { owner: { bound: false, user_id: '', open_id: '', name: '' } });
    const before = fs.readFileSync(configPath(home), 'utf8');
    const result = runAdmin(home, 'bind-owner', ...args);
    assert.equal(result.status, 1, `args ${JSON.stringify(args)} unexpectedly succeeded`);
    assert.match(result.stderr, /Usage: admin.js bind-owner/);
    assert.equal(fs.readFileSync(configPath(home), 'utf8'), before);
  }
});

test('bind-owner refuses to replace an existing owner', () => {
  const home = tempHome();
  const owner = { bound: true, user_id: 'u_current', open_id: 'ou_current', name: 'Current' };
  writeConfig(home, { owner });
  const before = fs.readFileSync(configPath(home), 'utf8');

  const result = runAdmin(home, 'bind-owner', 'ou_replacement', 'Replacement');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Owner is already bound; refusing to replace it/);
  assert.equal(fs.readFileSync(configPath(home), 'utf8'), before);
});

test('show-owner directs an unconfigured install to the local binding command', () => {
  const home = tempHome();
  writeConfig(home, { owner: { bound: false, user_id: '', open_id: '', name: '' } });
  const result = runAdmin(home, 'show-owner');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No owner bound/);
  assert.match(result.stdout, /src\/admin\.js" bind-owner ou_xxx "Owner Name"/);
  assert.doesNotMatch(result.stdout, /first private chat user will become owner/);
});

test('post-upgrade prints the trusted local owner setup step when owner is unbound', () => {
  const home = tempHome();
  writeConfig(home, { enabled: true });
  const result = spawnSync(process.execPath, [POST_UPGRADE], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, ZYLOS_FEISHU_TOOLS: 'off' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Owner setup is required before owner-only DM access/);
  assert.match(result.stdout, /src\/admin\.js" bind-owner ou_xxx/);
  assert.doesNotMatch(result.stdout, /first DM user becomes owner/i);
});

test('post-upgrade does not prompt again after owner is bound', () => {
  const home = tempHome();
  writeConfig(home, {
    enabled: true,
    owner: { bound: true, user_id: '', open_id: 'ou_trusted_operator', name: 'Trusted Operator' },
  });
  const result = spawnSync(process.execPath, [POST_UPGRADE], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, ZYLOS_FEISHU_TOOLS: 'off' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Owner setup is required/);
});
