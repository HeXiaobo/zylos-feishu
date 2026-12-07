import test from 'node:test';
import assert from 'node:assert/strict';
import { createDriveEventHandler } from '../src/lib/drive-event.js';

const event = (id = 'evt-1') => ({
  app_id: 'cli_fixture', event_id: id, create_time: '1730000000',
  file_token: 'fixture-file', file_type: 'bitable',
  action_list: [{ action: 'record_edited', before_value: [{ field_id: 'fld-a', field_value: 1 }],
    after_value: [{ field_id: 'fld-a', field_value: 2 }] }]
});
const baseType = 'drive.file.bitable_record_changed_v1';
const settings = {
  enabled: true, endpoint: 'http://127.0.0.1:3456/v1/change-events',
  bearer_key_file: '/tmp/fixture-key', timeout_ms: 100
};
const readFileImpl = () => 'fixture-key';
const handlerFor = (options = {}) => createDriveEventHandler({
  eventType: baseType, getSettings: () => settings, readFileImpl,
  fetchImpl: async () => ({ ok: true }), ...options
});

test('disabled drive handler does not call receiver', async () => {
  let calls = 0;
  const handler = createDriveEventHandler({ eventType: baseType,
    getSettings: () => ({ enabled: false }),
    fetchImpl: async () => { calls += 1; throw new Error('unexpected'); }
  });
  assert.equal(await handler(event()), undefined);
  assert.equal(calls, 0);
});

test('ignores drive.file.edit_v1 because this handler covers Base only', async () => {
  let calls = 0;
  const handler = createDriveEventHandler({ eventType: 'drive.file.edit_v1',
    getSettings: () => settings, fetchImpl: async () => { calls += 1; return { ok: true }; }
  });
  assert.equal(await handler(event()), undefined);
  assert.equal(calls, 0);
});

test('forwards changed Base fields with value digests and success receipt', async () => {
  let request;
  const handler = handlerFor({ fetchImpl: async (url, options) => {
    request = { url: String(url), options };
    return { ok: true };
  } });
  assert.deepEqual(await handler(event()), { code: 0, msg: 'success' });
  assert.equal(request.url, settings.endpoint);
  const forwarded = JSON.parse(request.options.body);
  assert.equal(forwarded.schema, '2.0');
  assert.equal(forwarded.header.event_type, baseType);
  assert.equal(forwarded.header.app_id, '<app_id_not_forwarded>');
  assert.equal(forwarded.header.token, '<verification_token_not_forwarded>');
  assert.equal(forwarded.header.tenant_key, '<tenant_key_not_forwarded>');
  assert.equal(forwarded.event.file_token, 'fixture-file');
  assert.equal(request.options.body.includes('"field_value":1'), false);
  assert.equal(request.options.body.includes('"field_value":2'), false);
  assert.match(forwarded.event.action_list[0].before_value[0].field_value, /^sha1:[a-f0-9]{16}$/);
  assert.match(forwarded.event.action_list[0].after_value[0].field_value, /^sha1:[a-f0-9]{16}$/);
  assert.equal(request.options.headers.Authorization, 'Bearer fixture-key');
});

test('forwards Base record events through the same change-events receiver', async () => {
  let body;
  const baseEvent = { app_id: 'cli_fixture', event_id: 'base-1', create_time: '1730000000',
    file_token: 'fixture-base', table_id: 'tbl-fixture',
    action_list: [{ record_id: 'rec-fixture', action: 'record_edited',
      before_value: [{ field_id: 'fld-status', field_value: 'old' }],
      after_value: [{ field_id: 'fld-status', field_value: 'new' }] }] };
  let calls = 0;
  const handler = createDriveEventHandler({ eventType: baseType,
    getSettings: () => settings, readFileImpl,
    fetchImpl: async (_url, options) => { calls += 1; body = options.body; return { ok: true }; }
  });
  assert.deepEqual(await handler(baseEvent), { code: 0, msg: 'success' });
  const forwarded = JSON.parse(body);
  assert.equal(forwarded.header.event_id, 'base-1');
  assert.equal(forwarded.event.action_list[0].record_id, 'rec-fixture');
  assert.match(forwarded.event.action_list[0].before_value[0].field_value, /^sha1:[a-f0-9]{16}$/);
  assert.match(forwarded.event.action_list[0].after_value[0].field_value, /^sha1:[a-f0-9]{16}$/);
  assert.notEqual(forwarded.event.action_list[0].before_value[0].field_value,
    forwarded.event.action_list[0].after_value[0].field_value);
  assert.equal(calls, 1);
});

test('duplicate event IDs are forwarded once after receiver success', async () => {
  let calls = 0;
  const handler = handlerFor({ fetchImpl: async () => { calls += 1; return { ok: true }; } });
  assert.deepEqual(await handler(event()), { code: 0, msg: 'success' });
  assert.deepEqual(await handler(event()), { code: 0, msg: 'success' });
  assert.equal(calls, 1);
});

test('timeout throws so the WebSocket SDK can send a failure acknowledgement', async () => {
  const handler = handlerFor({ fetchImpl: async (_url, options) => {
    await new Promise((resolve, reject) => {
      const keepEventLoopAlive = setTimeout(resolve, 500);
      options.signal.addEventListener('abort', () => {
        clearTimeout(keepEventLoopAlive);
        reject(new Error('aborted'));
      }, { once: true });
    });
    return { ok: true };
  }, logger: { warn() {} } });
  await assert.rejects(handler(event()), /drive event receiver unavailable/);
});

test('permission rejection throws so the WebSocket SDK can send a failure acknowledgement', async () => {
  const handler = handlerFor({ fetchImpl: async () => ({ ok: false, status: 403 }), logger: { warn() {} } });
  await assert.rejects(handler(event()), /drive event receiver unavailable/);
});

test('any Base field value change triggers forwarding', async () => {
  let calls = 0;
  const handler = handlerFor({ fetchImpl: async () => { calls += 1; return { ok: true }; } });
  const changed = { ...event('base-value-change'), action_list: [{ action: 'record_edited',
    before_value: [{ field_id: 'fld-any', field_value: 'old' }],
    after_value: [{ field_id: 'fld-any', field_value: 'new' }] }] };
  assert.deepEqual(await handler(changed), { code: 0, msg: 'success' });
  assert.equal(calls, 1);
});

test('format-only Base event with unchanged field values does not trigger forwarding', async () => {
  let calls = 0;
  const handler = handlerFor({ fetchImpl: async () => { calls += 1; return { ok: true }; } });
  const formattingOnly = { ...event('base-format-only'), action_list: [{ action: 'record_edited',
    before_value: [{ field_id: 'fld-any', field_value: 'unchanged' }],
    after_value: [{ field_id: 'fld-any', field_value: 'unchanged' }] }] };
  assert.deepEqual(await handler(formattingOnly), { code: 0, msg: 'success' });
  assert.equal(calls, 0);
});
