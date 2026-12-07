import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decideGroupAutoallow, createGroupAutoallowHandler } from '../src/lib/group-autoallow.js';
import { DEFAULT_CONFIG } from '../src/lib/config.js';

const internals = ['tenant-internal'];
const members = [{ tenantKey: 'tenant-internal' }, { tenantKey: 'tenant-internal' }];
const base = { enabled: true, operatorId: 'owner', ownerIds: ['owner'], members, internalTenantKeys: internals };

test('default feature flag is disabled', () => assert.equal(DEFAULT_CONFIG.groupAutoallow.enabled, false));
test('owner and all internal members allow', () => assert.equal(decideGroupAutoallow(base).allow, true));
test('mixed membership notifies and denies', () => assert.equal(decideGroupAutoallow({ ...base, members: [...members, { tenantKey: 'outside' }] }).action, 'notify'));
test('non-owner denies', () => assert.equal(decideGroupAutoallow({ ...base, operatorId: 'other' }).allow, false));
test('disabled feature performs no action', () => assert.deepEqual(decideGroupAutoallow({ ...base, enabled: false }), { action: 'disabled', allow: false }));
test('missing tenant data denies', () => assert.equal(decideGroupAutoallow({ ...base, members: [{ tenantKey: null }] }).allow, false));

test('duplicate event is idempotent', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-autoallow-'));
  let saves = 0;
  const handle = createGroupAutoallowHandler({ config: () => ({ owner: { bound: true, open_id: 'owner' }, groups: {}, groupAutoallow: { enabled: true, internalTenantKeys: internals } }), dataDir, getChat: async () => ({ success: true, chat: { name: 'G' } }), getMembers: async () => ({ success: true, members }), saveConfig: () => { saves++; return true; }, notifyOwner: async () => {} });
  assert.equal((await handle({ event: { chat_id: 'chat', operator_id: { open_id: 'owner' } } }, 'evt-1')).action, 'allow');
  assert.equal((await handle({ event: { chat_id: 'chat', operator_id: { open_id: 'owner' } } }, 'evt-1')).action, 'duplicate');
  assert.equal(saves, 1);
});

test('groups write failure denies and records ledger', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-autoallow-'));
  const handle = createGroupAutoallowHandler({ config: () => ({ owner: { bound: true, open_id: 'owner' }, groups: {}, groupAutoallow: { enabled: true, internalTenantKeys: internals } }), dataDir, getChat: async () => ({ success: true, chat: { name: 'G' } }), getMembers: async () => ({ success: true, members }), saveConfig: () => false, notifyOwner: async () => {} });
  assert.equal((await handle({ event: { chat_id: 'chat', operator_id: { open_id: 'owner' } } }, 'evt-fail')).reason, 'groups_write_failed');
  assert.match(fs.readFileSync(path.join(dataDir, 'group-autoallow.jsonl'), 'utf8'), /groups_write_failed/);
});
