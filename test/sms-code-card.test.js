import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSmsCodeCardHandler } from '../src/lib/sms-code-card.js';

function setup(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-code-'));
  const notices = [];
  const handler = createSmsCodeCardHandler({
    defaultDropDir: dir,
    notify: async (n) => { notices.push(n); },
    now: () => 1_800_000_000_000,
    logger: { error() {} },
    ...overrides,
  });
  return { dir, notices, handler };
}

const event = (value = {}, form = { sms_code: '123456' }, operator = 'ou_owner') => ({
  action: { value: { kind: 'sms_code', req: 'REQ-0001', purpose: '抖店登录', ...value }, form_value: form },
  operator: { open_id: operator },
  context: { open_chat_id: 'oc_chat', open_message_id: 'om_card' },
});

test('ignores cards that are not sms_code', async () => {
  const { handler } = setup();
  assert.equal(await handler({ action: { value: { kind: 'other' } } }), null);
  assert.equal(await handler({ action: { value: 'string' } }), null);
  assert.equal(await handler({}), null);
});

test('writes the code once to a 0600 file, updates card, notifies without the code', async () => {
  const { dir, notices, handler } = setup();
  const r = await handler(event());
  assert.equal(r.toast.type, 'success');
  assert.equal(r.card.type, 'raw');
  assert.ok(!JSON.stringify(r).includes('123456'), 'response must not echo the code');
  const file = path.join(dir, 'REQ-0001.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.code, '123456');
  assert.equal(rec.operator_open_id, 'ou_owner');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(notices, [{ req: 'REQ-0001', purpose: '抖店登录', chatId: 'oc_chat', messageId: 'om_card' }]);
  assert.ok(!JSON.stringify(notices).includes('123456'), 'notice must not carry the code');
});

test('second submission is rejected and keeps the first code', async () => {
  const { dir, handler } = setup();
  await handler(event());
  const r = await handler(event({}, { sms_code: '999999' }));
  assert.equal(r.toast.type, 'info');
  assert.equal(r.card, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'REQ-0001.json'), 'utf8')).code, '123456');
});

test('accepts otp_code field and a custom field; strips spaces', async () => {
  const a = setup();
  await a.handler(event({}, { otp_code: '12 34 56' }));
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'REQ-0001.json'), 'utf8')).code, '123456');
  const b = setup();
  await b.handler(event({ field: 'code' }, { code: 'A1B2' }));
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.dir, 'REQ-0001.json'), 'utf8')).code, 'A1B2');
});

test('rejects bad format, bad request id, expired, and non-allowed operator without writing', async () => {
  const { dir, handler } = setup();
  for (const [ev, type] of [
    [event({}, { sms_code: '12' }), 'error'],
    [event({}, { sms_code: '1234567890123' }), 'error'],
    [event({ req: '../x' }), 'error'],
    [event({ exp: 1_700_000_000 }), 'warning'],
    [event({ allow: ['ou_someone'] }), 'warning'],
  ]) {
    const r = await handler(ev);
    assert.equal(r.toast.type, type);
    assert.equal(r.card, undefined);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('allow list admits listed operator; disabled setting passes through', async () => {
  const { handler } = setup();
  assert.equal((await handler(event({ allow: ['ou_owner'] }))).toast.type, 'success');
  const off = setup({ getSettings: () => ({ enabled: false }) });
  assert.equal(await off.handler(event()), null);
});

test('drop_dir setting overrides default', async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-code-alt-'));
  const { handler } = setup({ getSettings: () => ({ drop_dir: other }) });
  await handler(event());
  assert.ok(fs.existsSync(path.join(other, 'REQ-0001.json')));
});
