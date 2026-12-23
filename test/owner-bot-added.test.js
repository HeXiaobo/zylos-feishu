import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOwnerBotAdded, normalizeOwnerBotAddedWebhookEvent } from '../src/lib/owner-bot-added.js';

const event = { chat_id: 'oc_new', app_id: 'cli_bot', operator_id: { open_id: 'ou_owner' } };
function run({ enabled = true, data = event, config = { owner: { bound: true } }, appId = 'cli_bot', owner = true, save = () => true } = {}) {
  let current = config;
  const result = handleOwnerBotAdded({
    data, config: current, enabled, expectedAppId: appId,
    isOwner: () => owner, saveConfig: save, onConfig: (next) => { current = next; }
  });
  return { result, current };
}

test('owner bot-added allowlist is gated and validates identity and chat', () => {
  assert.equal(run({ enabled: false }).result, false);
  const owner = run();
  assert.equal(owner.current.groups.oc_new.mode, 'mention');
  assert.equal(run({ owner: false }).result, false);
  assert.equal(run({ data: { ...event, app_id: 'wrong' } }).result, false);
  assert.equal(run({ data: { ...event, chat_id: '' } }).result, false);
});

test('standard webhook envelope preserves header app_id for owner-invite validation', () => {
  const envelope = {
    header: { event_type: 'im.chat.member.bot.added_v1', app_id: 'cli_bot' },
    event: { chat_id: 'oc_new', operator_id: { open_id: 'ou_owner' } }
  };
  const normalized = normalizeOwnerBotAddedWebhookEvent(envelope);
  assert.equal(normalized.app_id, 'cli_bot');
  assert.equal(run({ data: normalized }).result, true);
});

test('existing group is preserved and save failure leaves memory config unchanged', () => {
  const existing = { name: 'keep', mode: 'smart' };
  const config = { groups: { oc_new: existing } };
  const duplicate = run({ config });
  assert.equal(duplicate.current.groups.oc_new, existing);
  const original = { owner: { bound: true } };
  const failed = run({ config: original, save: () => false });
  assert.equal(failed.current, original);
  assert.equal(failed.current.groups, undefined);
});
