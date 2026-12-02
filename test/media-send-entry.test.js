import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SEND_JS = path.join(ROOT, 'scripts', 'send.js');
const LOADER = pathToFileURL(path.join(ROOT, 'test-fixtures', 'media-entry-loader.mjs')).href;
const TASK_TMP = path.resolve(ROOT, '..', 'tmp');

test('scripts/send.js validates media markers and reports file delivery metadata', async (t) => {
  const home = path.join(TASK_TMP, `media-entry-${process.pid}`);
  const dataDir = path.join(home, 'zylos', 'components', 'feishu');
  fs.mkdirSync(dataDir, { recursive: true });
  const sent = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      sent.push(body ? JSON.parse(body) : null);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    enabled: true, webhook_port: server.address().port, message: { useMarkdownCard: false },
  }));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  function runSend(message, msgId) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--no-warnings', '--experimental-loader', LOADER, SEND_JS,
        `oc_test_chat|type:p2p|msg:${msgId}`, message,
      ], {
        cwd: ROOT,
        env: { ...process.env, HOME: home, FEISHU_APP_ID: '', FEISHU_APP_SECRET: '', FEISHU_INTERNAL_SECRET: 'test_media_secret' },
        timeout: 10000,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
  }
  const calls = (stdout) => stdout.split('\n').filter((line) => line.startsWith('ENTRY_CALL '))
    .map((line) => JSON.parse(line.slice('ENTRY_CALL '.length)));
  const filePath = path.join(TASK_TMP, `media-fixture-${process.pid}.txt`);
  fs.writeFileSync(filePath, 'test attachment');
  t.after(() => fs.rmSync(filePath, { force: true }));

  await t.test('single-line file marker uploads and returns actual type and message id', async () => {
    const result = await runSend(`[MEDIA:file]${filePath}`, 'om_media_file');
    assert.equal(result.code, 0, result.stderr);
    const entries = calls(result.stdout);
    assert.deepEqual(entries.map((entry) => entry.name), ['uploadFile', 'sendFile']);
    assert.match(result.stdout, /msg_type=file message_id=om_test_entry/);
    assert.equal(sent.at(-1).text, '[sent file]');
  });

  await t.test('media marker mixed with explanatory text fails without sending text', async () => {
    const before = sent.length;
    const result = await runSend(`附件在这里\n[MEDIA:file]${filePath}`, 'om_media_mixed');
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /ERR_MEDIA_FORMAT/);
    assert.equal(calls(result.stdout).some((entry) => ['sendFile', 'sendMessage'].includes(entry.name)), false);
    assert.equal(sent.length, before);
  });

  await t.test('missing attachment fails before upload or send', async () => {
    const before = sent.length;
    const result = await runSend(`[MEDIA:file]${filePath}.missing`, 'om_media_missing');
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /ERR_MEDIA_FILE/);
    assert.equal(calls(result.stdout).length, 0);
    assert.equal(sent.length, before);
  });

  await t.test('ordinary text still sends as text', async () => {
    const result = await runSend('ordinary text', 'om_media_text');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(calls(result.stdout).at(-1).name, 'sendMessage');
    assert.equal(sent.at(-1).text, 'ordinary text');
  });
});
