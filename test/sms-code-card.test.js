import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSmsCodeCardHandler, sweepSmsCodeDir, startSmsCodeSweeper } from '../src/lib/sms-code-card.js';

const NOW = 1_800_000_000_000;
const EXP = NOW / 1000 + 300;

function setup(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-code-'));
  const notices = [];
  const handler = createSmsCodeCardHandler({
    defaultDropDir: dir,
    notify: async (n) => { notices.push(n); },
    now: () => NOW,
    logger: { error() {} },
    ...overrides,
  });
  return { dir, notices, handler };
}

const event = (value = {}, form = { sms_code: '123456' }, operator = 'ou_owner') => ({
  action: { value: { kind: 'sms_code', req: 'REQ-0001', purpose: '抖店登录', exp: EXP, allow: ['ou_owner'], ...value }, form_value: form },
  operator: { open_id: operator },
  context: { open_chat_id: 'oc_chat', open_message_id: 'om_card' },
});
const read = (dir, req = 'REQ-0001') => JSON.parse(fs.readFileSync(path.join(dir, `${req}.json`), 'utf8'));

test('ignores cards that are not sms_code', async () => {
  const { handler } = setup();
  assert.equal(await handler({ action: { value: { kind: 'other' } } }), null);
  assert.equal(await handler({ action: { value: 'string' } }), null);
  assert.equal(await handler({}), null);
});

test('writes the code once (0600, with exp), updates card, notifies without the code', async () => {
  const { dir, notices, handler } = setup();
  const r = await handler(event());
  assert.equal(r.toast.type, 'success');
  assert.equal(r.card.type, 'raw');
  assert.ok(!JSON.stringify(r).includes('123456'), 'response must not echo the code');
  const rec = read(dir);
  assert.equal(rec.code, '123456');
  assert.equal(rec.exp, EXP);
  assert.equal(fs.statSync(path.join(dir, 'REQ-0001.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.ok(!fs.readFileSync(path.join(dir, '.seen', 'REQ-0001'), 'utf8').includes('123456'), 'marker carries no code');
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(notices, [{ req: 'REQ-0001', purpose: '抖店登录', chatId: 'oc_chat', messageId: 'om_card' }]);
});

test('second submission rejected; replay after the code was taken is still rejected', async () => {
  const { dir, handler } = setup();
  await handler(event());
  assert.equal((await handler(event({}, { sms_code: '999999' }))).toast.type, 'info');
  assert.equal(read(dir).code, '123456');
  fs.unlinkSync(path.join(dir, 'REQ-0001.json'));                 // the skill took the code
  const replay = await handler(event({}, { sms_code: '888888' }));
  assert.equal(replay.toast.type, 'info');
  assert.ok(!fs.existsSync(path.join(dir, 'REQ-0001.json')), 'no code file revived after take');
});

test('requester binding: missing allow, empty allow, or another operator are all refused', async () => {
  const { dir, handler } = setup();
  for (const ev of [event({ allow: undefined }), event({ allow: [] }), event({}, undefined, 'ou_someone')]) {
    const r = await handler(ev);
    assert.equal(r.toast.type, 'warning');
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('accepts otp_code field and a custom field; strips spaces', async () => {
  const a = setup();
  await a.handler(event({}, { otp_code: '12 34 56' }));
  assert.equal(read(a.dir).code, '123456');
  const b = setup();
  await b.handler(event({ field: 'code' }, { code: 'A1B2' }));
  assert.equal(read(b.dir).code, 'A1B2');
});

test('rejects bad format, bad req, missing/expired/too-far exp without writing', async () => {
  const { dir, handler } = setup();
  for (const [ev, type] of [
    [event({}, { sms_code: '12' }), 'error'],
    [event({}, { sms_code: '1234567890123' }), 'error'],
    [event({ req: '../x' }), 'error'],
    [event({ exp: undefined }), 'error'],
    [event({ exp: NOW / 1000 + 86_400 }), 'error'],
    [event({ exp: NOW / 1000 - 1 }), 'warning'],
  ]) {
    const r = await handler(ev);
    assert.equal(r.toast.type, type);
    assert.equal(r.card, undefined);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('disabled setting passes through; drop_dir setting overrides default', async () => {
  const off = setup({ getSettings: () => ({ enabled: false }) });
  assert.equal(await off.handler(event()), null);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-code-alt-'));
  const { handler } = setup({ getSettings: () => ({ drop_dir: other }) });
  await handler(event());
  assert.ok(fs.existsSync(path.join(other, 'REQ-0001.json')));
});

test('sweep removes expired codes/markers, keeps live ones; exit removes all unclaimed codes', async () => {
  const { dir, handler } = setup();
  await handler(event());
  await handler(event({ req: 'REQ-0002', exp: NOW / 1000 + 1000 }));
  assert.equal(sweepSmsCodeDir(dir, { now: NOW }), 0);
  sweepSmsCodeDir(dir, { now: (EXP + 1) * 1000 });                 // REQ-0001 expired
  assert.ok(!fs.existsSync(path.join(dir, 'REQ-0001.json')));
  assert.ok(!fs.existsSync(path.join(dir, '.seen', 'REQ-0001')));
  assert.ok(fs.existsSync(path.join(dir, 'REQ-0002.json')));
  const proc = new EventEmitter();
  const stop = startSmsCodeSweeper({ defaultDropDir: dir, processImpl: proc, intervalMs: 3_600_000 });
  proc.emit('exit');
  assert.ok(!fs.existsSync(path.join(dir, 'REQ-0002.json')), 'unclaimed code removed on exit');
  assert.ok(fs.existsSync(path.join(dir, '.seen', 'REQ-0002')), 'marker kept so the card cannot be replayed');
  stop();
});
