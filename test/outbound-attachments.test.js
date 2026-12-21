import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const sender = fileURLToPath(new URL('../scripts/send.js', import.meta.url));
const dataModule = source => `data:text/javascript,${encodeURIComponent(source)}`;
const common = `
  import { text } from 'node:stream/consumers';
  const emit = (kind, value) => console.log('MOCK:' + JSON.stringify({ kind, ...value }));
`;
const client = dataModule(common + `
  const send = async (kind, { path, data }) => {
    const target = path?.message_id ?? data.receive_id;
    emit(kind, { target, ...data, content: JSON.parse(data.content) });
    if (target === process.env.REJECT_TARGET || data.msg_type === process.env.REJECT_TYPE ||
        (kind === 'reply' && process.env.REJECT_REPLIES === '1')) {
      return { code: 42, msg: 'rejected' };
    }
    return { code: 0, data: { message_id: 'out' } };
  };
  export const getClient = () => ({ im: {
    message: { create: request => send('send', request), reply: request => send('reply', request) },
    file: { create: async ({ data }) => {
      emit('fileUpload', { name: data.file_name, type: data.file_type, text: await text(data.file) });
      return { data: { file_key: 'key-' + data.file_name } };
    } },
  } });
`);
const axios = dataModule(common + `
  import { PassThrough } from 'node:stream';
  export default async ({ url, data }) => {
    if (url.includes('tenant_access_token')) return { data: { tenant_access_token: 'fixture-token' } };
    const parts = await text(data.pipe(new PassThrough()));
    emit('imageUpload', {
      originalName: parts.includes('filename="original.png"'),
      imageBytes: parts.includes('\\r\\n\\r\\nfixture\\r\\n'),
    });
    return { data: { code: 0, data: { image_key: 'image-key' } } };
  };
`);
const loader = dataModule(`
  export function resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/src/lib/message.js')) {
      if (specifier === './client.js') return { shortCircuit: true, url: ${JSON.stringify(client)} };
      if (specifier === 'axios') return { shortCircuit: true, url: ${JSON.stringify(axios)} };
    }
    return nextResolve(specifier, context);
  }
`);
const preload = dataModule(`
  import { register } from 'node:module';
  register(${JSON.stringify(loader)});
  globalThis.fetch = async (_url, { body }) => {
    console.log('MOCK:' + JSON.stringify({ kind: 'history', ...JSON.parse(body) }));
  };
`);

function fixture(t, enabled = true) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'feishu-outbound-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const zylosDir = path.join(home, 'zylos');
  const dataDir = path.join(zylosDir, 'components', 'feishu');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ enabled, message: { useMarkdownCard: true } }));
  const file = path.join(home, 'actual.bin');
  fs.writeFileSync(file, 'fixture');
  const packet = { version: 1, c4_id: 42, channel: 'feishu', endpoint_id: 'oc_chat|type:p2p',
    session_group: 'feishu', content: 'Caption' };
  const attach = (kind, name, source = file) => ({ kind, name, path: source });
  function send(fields, { argv = [], env = {} } = {}) {
    const child = spawnSync(process.execPath, ['--import', preload, sender, ...argv], {
      encoding: 'utf8',
      timeout: 15000,
      input: fields && JSON.stringify({ ...packet, ...fields }),
      env: { ...process.env, HOME: home, ZYLOS_DIR: zylosDir, FEISHU_INTERNAL_SECRET: 'fixture-history-token', ...env },
    });
    assert.ifError(child.error);
    const events = child.stdout.split('\n').filter(line => line.startsWith('MOCK:'));
    return { status: child.status, stderr: child.stderr, calls: events.map(line => JSON.parse(line.slice(5))) };
  }
  return { send, attach, home, file, dataDir };
}

test('stdin sends caption and image in one native post and records the original filename', t => {
  const { send, attach } = fixture(t);
  const result = send({ attachments: [attach('image', 'original.png')] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.kind), ['imageUpload', 'send', 'history']);
  assert.deepEqual(result.calls[0], { kind: 'imageUpload', originalName: true, imageBytes: true });
  assert.equal(result.calls[1].msg_type, 'post');
  assert.deepEqual(result.calls[1].content.zh_cn.content, [
    [{ tag: 'text', text: 'Caption' }], [{ tag: 'img', image_key: 'image-key' }],
  ]);
  assert.match(result.calls[2].text, /Caption\n\[sent attachment: original\.png\]/);
});

test('plain caption with an image uses native post mention nodes', t => {
  const { send, attach } = fixture(t);
  const result = send({
    content: 'Hi <at user_id="ou_fixture">User</at>, tell <at user_id="all"></at>. <at user_id="">Literal</at>',
    attachments: [attach('image', 'original.png')],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.kind), ['imageUpload', 'send', 'history']);
  assert.equal(result.calls[1].msg_type, 'post');
  assert.deepEqual(result.calls[1].content.zh_cn.content, [
    [
      { tag: 'text', text: 'Hi ' },
      { tag: 'at', user_id: 'ou_fixture' },
      { tag: 'text', text: ', tell ' },
      { tag: 'at', user_id: 'all' },
      { tag: 'text', text: '. <at user_id="">Literal</at>' },
    ],
    [{ tag: 'img', image_key: 'image-key' }],
  ]);
});

test('markdown caption with an image retains the post mention syntax', t => {
  const { send, attach } = fixture(t);
  const content = '**Hi** <at user_id="ou_fixture">User</at> and <at user_id="all"></at>';
  const result = send({ content, attachments: [attach('image', 'original.png')] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.kind), ['imageUpload', 'send', 'history']);
  assert.equal(result.calls[1].msg_type, 'post');
  assert.deepEqual(result.calls[1].content.zh_cn.content, [
    [{ tag: 'md', text: content }],
    [{ tag: 'img', image_key: 'image-key' }],
  ]);
});

test('empty caption sends files in order and uses packet names to infer upload type', t => {
  const { send, attach } = fixture(t);
  const result = send({ content: '', attachments: [attach('file', 'one.pdf'), attach('file', 'two.xlsx')] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.slice(0, 2), [
    { kind: 'fileUpload', name: 'one.pdf', type: 'pdf', text: 'fixture' },
    { kind: 'fileUpload', name: 'two.xlsx', type: 'xls', text: 'fixture' },
  ]);
  assert.deepEqual(result.calls.slice(2, 4).map(call => [call.msg_type, call.content.file_key]), [
    ['file', 'key-one.pdf'], ['file', 'key-two.xlsx'],
  ]);
  assert.deepEqual(result.calls.map(call => call.kind), ['fileUpload', 'fileUpload', 'send', 'send', 'history']);
});

test('topic sends keep parent/root routing and attach images to the last chunk', t => {
  const { send, attach } = fixture(t);
  const result = send({
    endpoint_id: 'oc_chat|type:p2p|thread:omt_fixture|root:om_root|parent:om_parent|msg:om_trigger',
    content: 'x'.repeat(2001),
    attachments: [attach('image', 'image.png'), attach('file', 'file.pdf')],
  }, { env: { REJECT_TARGET: 'om_parent' } });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.calls.filter(call => call.kind === 'reply');
  assert.deepEqual(replies.map(call => [call.target, call.msg_type]), [
    ['om_parent', 'text'], ['om_root', 'text'], ['om_parent', 'post'],
    ['om_root', 'post'], ['om_parent', 'file'], ['om_root', 'file'],
  ]);
  assert.ok(replies.every(call => call.reply_in_thread));
  assert.equal(replies[1].content.text.length, 2000);
  assert.equal(replies[3].content.zh_cn.content[0][0].text, 'x');
  assert.ok(!result.calls.some(call => call.kind === 'send'));

  for (const type of ['p2p', 'group']) {
    const result = send({
      endpoint_id: `oc_chat|type:${type}|thread:omt_fixture|root:om_root|parent:om_parent`,
      content: '', attachments: [attach('file', 'file.pdf')],
    }, { env: { REJECT_REPLIES: '1' } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.map(call => call.kind), ['fileUpload', 'reply', 'reply', 'send', 'history']);
    assert.deepEqual(result.calls.slice(1, 4).map(call => [call.target, call.msg_type]), [
      ['om_parent', 'file'], ['om_root', 'file'], ['oc_chat', 'file'],
    ]);
    assert.equal(result.calls[3].reply_in_thread, undefined);
  }

  const refused = send({
    endpoint_id: 'oc_chat|type:group|thread:omt_fixture|root:om_root|parent:om_parent',
    content: '', attachments: [attach('file', 'file.pdf')],
  }, { env: { REJECT_TYPE: 'file' } });
  assert.equal(refused.status, 1);
  assert.deepEqual(refused.calls.map(call => call.kind), ['fileUpload', 'reply', 'reply', 'send']);
});

test('accepts exactly ten attachments and ignores optional stdin packet fields', t => {
  const { send, attach } = fixture(t);
  const names = Array.from({ length: 10 }, (_, index) => `file-${index}.pdf`);
  const result = send({
    content: '',
    attachments: names.map(name => attach('file', name)),
    extra: { future: true },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.filter(call => call.kind === 'fileUpload').map(call => call.name), names);
  assert.deepEqual(result.calls.filter(call => call.kind === 'send').map(call => call.content.file_key),
    names.map(name => `key-${name}`));
});

test('argv and plain stdin preserve legacy text and media routes, skip and disable', t => {
  const { send, attach, file, dataDir } = fixture(t);
  const argv = send(null, { argv: ['oc_chat|type:p2p', 'Caption'] });
  assert.equal(argv.status, 0, argv.stderr);
  assert.deepEqual(argv.calls, send({}).calls);
  const legacy = send({ content: `[MEDIA:file]${file}` });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.calls[0].name, 'actual.bin');
  assert.equal(legacy.calls[1].msg_type, 'file');
  const skip = send({ content: '[SKIP]', endpoint_id: 'oc_chat|type:p2p|msg:om_trigger' });
  assert.equal(skip.status, 0);
  assert.deepEqual(skip.calls, []);
  assert.ok(fs.existsSync(path.join(dataDir, 'typing/om_trigger.done')));
  const skipWithFile = send({ content: '[SKIP]', attachments: [attach('file', 'file.pdf')] });
  assert.equal(skipWithFile.status, 0, skipWithFile.stderr);
  assert.deepEqual(skipWithFile.calls.map(call => call.kind), ['fileUpload', 'send', 'send', 'history']);
  assert.deepEqual(skipWithFile.calls[1].content, { text: '[SKIP]' });
  const disabled = fixture(t, false).send({ attachments: [attach('file', 'file.pdf')] });
  assert.equal(disabled.status, 1);
  assert.match(disabled.stderr, /disabled/);
  assert.deepEqual(disabled.calls, []);
});

test('rejects the entire batch before uploading any files', t => {
  const { send, attach, home, file } = fixture(t);
  const oversized = path.join(home, 'over.bin');
  fs.closeSync(fs.openSync(oversized, 'w'));
  fs.truncateSync(oversized, 10 * 1024 ** 2 + 1);
  const link = path.join(home, 'alias.bin');
  fs.symlinkSync(file, link);
  const empty = path.join(home, 'empty.bin');
  fs.writeFileSync(empty, '');
  const first = attach('file', 'good.txt');
  for (const invalid of [
    attach('file', 'relative.txt', 'relative.txt'),
    attach('file', 'missing.pdf', path.join(home, 'missing.pdf')),
    attach('file', 'directory', home),
    attach('file', 'alias.bin', link),
  ]) {
    const result = send({ attachments: [first, invalid] });
    assert.equal(result.status, 1, invalid.path);
    assert.deepEqual(result.calls, [], invalid.path);
  }
  for (const [invalid, message] of [
    [attach('file', 'empty.txt', empty), 'Attachment 2: file is empty'],
    [attach('image', 'large.png', oversized), `Attachment 2: file size must be between 1 and ${10 * 1024 ** 2} bytes`],
  ]) {
    const result = send({ attachments: [first, invalid] });
    assert.equal(result.status, 1, invalid.path);
    assert.ok(result.stderr.includes(message), result.stderr);
    assert.deepEqual(result.calls, [], invalid.path);
  }
  for (const attachments of [[], Array(11).fill(first)]) {
    const result = send({ attachments });
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, []);
  }
});
