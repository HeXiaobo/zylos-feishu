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
const makeDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'group-autoallow-'));
const configFactory = (value = {}) => () => ({ owner: { bound: true, open_id: 'owner', ...value.owner }, groups: {}, groupAutoallow: { enabled: true, internalTenantKeys: internals, ...value.groupAutoallow } });
const chatLookup = async () => ({ success: true, chat: { name: 'G' } });
const memberLookup = async () => ({ success: true, members });
const successNotify = async () => ({ success: true });
const event = (chatId = 'chat', operator_id = { open_id: 'owner' }) => ({ event: { chat_id: chatId, operator_id } });

test('default feature flag is disabled', () => assert.equal(DEFAULT_CONFIG.groupAutoallow.enabled, false));
test('owner and all internal members allow', () => assert.equal(decideGroupAutoallow(base).allow, true));
test('mixed membership notifies and denies', () => assert.equal(decideGroupAutoallow({ ...base, members: [...members, { tenantKey: 'outside' }] }).action, 'notify'));
test('non-owner denies', () => assert.equal(decideGroupAutoallow({ ...base, operatorId: 'other' }).allow, false));
test('operator can match either configured ID', () => assert.equal(decideGroupAutoallow({ ...base, operatorId: ['ou_owner', 'owner-user'], ownerIds: ['owner-user'] }).allow, true));
test('disabled feature performs no action', () => assert.deepEqual(decideGroupAutoallow({ ...base, enabled: false }), { action: 'disabled', allow: false }));
test('missing tenant data denies', () => assert.equal(decideGroupAutoallow({ ...base, members: [{ tenantKey: null }] }).allow, false));

test('duplicate event is idempotent and owner receives success notice', async () => {
  const dataDir = makeDir(); let saves = 0; const notices = [];
  const handle = createGroupAutoallowHandler({ config: configFactory(), dataDir, getChat: chatLookup, getMembers: memberLookup, saveConfig: () => { saves++; return true; }, notifyOwner: async info => { notices.push(info); return { success: true }; } });
  assert.equal((await handle(event(), 'evt-1')).action, 'allow');
  assert.equal((await handle(event(), 'evt-1')).action, 'duplicate');
  assert.equal(saves, 1); assert.equal(notices.length, 1); assert.equal(notices[0].approved, true);
});

test('groups write failure denies and records ledger', async () => {
  const dataDir = makeDir();
  const handle = createGroupAutoallowHandler({ config: configFactory(), dataDir, getChat: chatLookup, getMembers: memberLookup, saveConfig: () => false, notifyOwner: successNotify });
  assert.equal((await handle(event(), 'evt-fail')).reason, 'groups_write_failed');
  assert.match(fs.readFileSync(path.join(dataDir, 'group-autoallow.jsonl'), 'utf8'), /groups_write_failed/);
});

test('distinct concurrent events preserve both groups and live disable wins', async () => {
  const dataDir = makeDir(); let value = { owner: { bound: true, open_id: 'owner' }, groups: {}, groupAutoallow: { enabled: true, internalTenantKeys: internals } };
  let release; const wait = new Promise(resolve => { release = resolve; }); let started; const entered = new Promise(resolve => { started = resolve; });
  const handle = createGroupAutoallowHandler({ config: () => value, dataDir, getChat: async id => { if (id === 'a') { started(); await wait; } return { success: true, chat: { name: id } }; }, getMembers: memberLookup, saveConfig: next => { value = next; return true; }, notifyOwner: successNotify });
  const a = handle(event('a'), 'a'); await entered;
  const b = handle(event('b'), 'b'); release(); await Promise.all([a, b]);
  assert.deepEqual(Object.keys(value.groups).sort(), ['a', 'b']);
  let release2; const wait2 = new Promise(resolve => { release2 = resolve; }); let started2; const entered2 = new Promise(resolve => { started2 = resolve; });
  const handle2 = createGroupAutoallowHandler({ config: () => value, dataDir, getChat: async () => { started2(); await wait2; return { success: true, chat: { name: 'c' } }; }, getMembers: memberLookup, saveConfig: next => { value = next; return true; }, notifyOwner: successNotify });
  const c = handle2(event('c'), 'c'); await entered2; value = { ...value, groupAutoallow: { enabled: false, internalTenantKeys: internals } }; release2();
  assert.equal((await c).action, 'disabled'); assert.equal(value.groupAutoallow.enabled, false);
});

test('failed notification retry only resends after committed admission', async () => {
  const dataDir = makeDir(); let attempts = 0; let saves = 0;
  let value = { owner: { bound: true, open_id: 'owner' }, groups: {}, groupAutoallow: { enabled: true, internalTenantKeys: internals } };
  const handle = createGroupAutoallowHandler({ config: () => value, dataDir, getChat: chatLookup, getMembers: memberLookup,
    saveConfig: next => { saves++; value = next; return true; }, notifyOwner: async () => (++attempts === 1 ? { success: false } : { success: true }) });
  await assert.rejects(handle(event(), 'evt-retry'), /notification_failed/);
  assert.equal((await handle(event(), 'evt-retry')).action, 'allow'); assert.equal(attempts, 2); assert.equal(saves, 1);
});

test('retry after administrator revocation does not restore group admission', async () => {
  const dataDir = makeDir(); let attempts = 0; let saves = 0;
  let value = { owner: { bound: true, open_id: 'owner' }, groups: {}, groupAutoallow: { enabled: true, internalTenantKeys: internals } };
  const notices = [];
  const handle = createGroupAutoallowHandler({ config: () => value, dataDir, getChat: chatLookup, getMembers: memberLookup,
    saveConfig: next => { saves++; value = next; return true; }, notifyOwner: async info => { notices.push(info); return { success: ++attempts > 1 }; } });
  await assert.rejects(handle(event(), 'evt-revoke'), /notification_failed/);
  const revoked = { ...value, groups: {} }; value = revoked;
  assert.deepEqual(await handle(event(), 'evt-revoke'), { action: 'notify', reason: 'allow_revoked' });
  assert.deepEqual(value.groups, {}); assert.equal(saves, 1); assert.equal(notices[1].approved, false); assert.equal(notices[1].outcome, 'allow_revoked');
  const rows = fs.readFileSync(path.join(dataDir, 'group-autoallow.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.at(-1).result, 'allow_revoked'); assert.equal(rows.at(-1).revocation_source, 'current_config');
});

test('retry with changed membership removes committed admission before notifying owner', async () => {
  const dataDir = makeDir(); let attempts = 0; let saves = 0; let currentMembers = members;
  let value = { owner: { bound: true, open_id: 'owner' }, groups: {}, groupAutoallow: { enabled: true, internalTenantKeys: internals } };
  const notices = [];
  const handle = createGroupAutoallowHandler({ config: () => value, dataDir, getChat: chatLookup,
    getMembers: async () => ({ success: true, members: currentMembers }),
    saveConfig: next => { saves++; value = next; return true; },
    notifyOwner: async info => { notices.push(info); return { success: ++attempts > 1 }; } });
  await assert.rejects(handle(event(), 'evt-membership'), /notification_failed/);
  currentMembers = [...members, { tenantKey: 'outside' }];
  assert.deepEqual(await handle(event(), 'evt-membership'), { action: 'notify', reason: 'allow_revoked_membership_changed' });
  assert.equal(value.groups.chat, undefined); assert.equal(saves, 2); assert.equal(notices[1].approved, false);
  assert.equal(notices[1].outcome, 'allow_revoked_membership_changed');
  const rows = fs.readFileSync(path.join(dataDir, 'group-autoallow.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.at(-1).result, 'allow_revoked_membership_changed');
});

test('ledger failure occurs before config mutation', async () => {
  const parent = makeDir(); const dataDir = path.join(parent, 'blocked'); fs.writeFileSync(dataDir, 'not-a-directory'); let saves = 0;
  const handle = createGroupAutoallowHandler({ config: configFactory(), dataDir, getChat: chatLookup, getMembers: memberLookup, saveConfig: () => { saves++; return true; }, notifyOwner: successNotify });
  await assert.rejects(handle(event(), 'evt-ledger'), /EEXIST|ENOTDIR/); assert.equal(saves, 0);
});

test('concurrent duplicate IDs produce one processing attempt', async () => {
  const dataDir = makeDir(); let saves = 0; const handle = createGroupAutoallowHandler({ config: configFactory(), dataDir, getChat: chatLookup, getMembers: memberLookup, saveConfig: () => { saves++; return true; }, notifyOwner: successNotify });
  const results = await Promise.all([handle(event(), 'evt-same'), handle(event(), 'evt-same')]);
  assert.deepEqual(results.map(r => r.action), ['allow', 'duplicate']); assert.equal(saves, 1);
});
