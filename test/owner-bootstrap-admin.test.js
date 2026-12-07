import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL = path.join(ROOT, 'hooks/post-install.js');
const ADMIN = path.join(ROOT, 'src/admin.js');

function run(script, args, home) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, ZYLOS_FEISHU_TOOLS: 'off' },
  });
}

function freshHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-owner-bootstrap-'));
}

test('new install instructions let an operator bind owner before the first private message', async () => {
  const home = freshHome();
  const installed = run(INSTALL, [], home);
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /set-owner <open_id>/);

  const openId = 'ou_install_owner';
  const bound = run(ADMIN, ['set-owner', openId], home);
  assert.equal(bound.status, 0, bound.stderr);
  const configPath = path.join(home, 'zylos/components/feishu/config.json');
  const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(persisted.owner, {
    bound: true, user_id: '', open_id: openId, name: ''
  });

  const accessUrl = new URL('../src/lib/work-intake-access.js', import.meta.url);
  const { decideLegacyDmAccess } = await import(accessUrl.href);
  assert.equal(decideLegacyDmAccess({ ownerBound: true, ownerMatched: true, policy: 'owner', allowFrom: [], userId: null, openId }).allowed, true);
});

test('unbound owner policy rejects a stranger DM without writing owner', async () => {
  const home = freshHome();
  assert.equal(run(INSTALL, [], home).status, 0);
  const configPath = path.join(home, 'zylos/components/feishu/config.json');
  const before = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const accessUrl = new URL('../src/lib/work-intake-access.js', import.meta.url);
  const { decideLegacyDmAccess } = await import(accessUrl.href);
  const decision = decideLegacyDmAccess({ ownerBound: false, ownerMatched: false, policy: 'owner', allowFrom: [], userId: null, openId: 'ou_stranger' });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reasonCode, 'ACCESS_OWNER_NOT_CONFIGURED');
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).owner, before.owner);
});

test('set-owner refuses to replace an existing owner without --force', () => {
  const home = freshHome();
  assert.equal(run(INSTALL, [], home).status, 0);
  const first = run(ADMIN, ['set-owner', 'ou_existing'], home);
  assert.equal(first.status, 0, first.stderr);
  const second = run(ADMIN, ['set-owner', 'ou_other'], home);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /ou_existing/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'zylos/components/feishu/config.json'), 'utf8')).owner.open_id, 'ou_existing');
});
