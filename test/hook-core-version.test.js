import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function runHook(t, hook, command, { credentials = false, cliExit = 0, lang, sandbox = false } = {}) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-hook-version-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const bin = path.join(fixture, 'bin');
  const home = path.join(fixture, 'home');
  const zylos = path.join(fixture, 'zylos');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.mkdirSync(zylos);
  if (command !== undefined) {
    fs.writeFileSync(path.join(bin, 'zylos'), '#!/bin/sh\n' + command + '\n', { mode: 0o700 });
  }

  fs.writeFileSync(path.join(bin, 'npm'), [
    '#!/bin/sh',
    'test "$*" = "install -g @larksuite/cli@1.0.81" || exit 2',
    'printf "%s\\n" "#!/bin/sh" "echo lark-cli version 1.0.81" > "${0%/*}/lark-cli"',
    '/bin/chmod +x "${0%/*}/lark-cli"',
  ].join('\n') + '\n', { mode: 0o700 });

  // Use the real hook and shell version probe, with a local CLI fixture.
  fs.cpSync(path.join(root, 'hooks'), path.join(fixture, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'src/lib'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src/lib/config.js'), path.join(fixture, 'src/lib/config.js'));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(fixture, 'package.json'));
  const cliDir = path.join(fixture, 'node_modules/@larksuite/cli/scripts');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'package.json'), '{"type":"commonjs"}');
  fs.symlinkSync(path.join(root, 'node_modules/dotenv'), path.join(fixture, 'node_modules/dotenv'));
  fs.writeFileSync(path.join(cliDir, 'run.js'), `
    if (process.argv[2] === '--version') {
      if (${cliExit}) process.exit(${cliExit});
      console.log('lark-cli version 1.0.81');
    } else {
      const { readFileSync } = require('node:fs');
      const assert = require('node:assert/strict');
      assert.deepEqual(process.argv.slice(2), ['config', 'init', '--app-id', 'fixture-app', '--app-secret-stdin', '--brand', 'feishu', '--name', 'feishu', '--lang', ${JSON.stringify(lang ?? 'zh')}]);
      assert.equal(readFileSync(0, 'utf8'), 'fixture-secret\\n');
      console.log('credential fixture verified');
    }
  `);
  if (credentials) {
    fs.writeFileSync(path.join(zylos, '.env'), 'FEISHU_APP_ID=fixture-app\nFEISHU_APP_SECRET=fixture-secret\n');
  }
  if (sandbox) {
    // Call the version gate and legacy installer without running writes to /zylos.
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { requireMinCoreVersion } from './hooks/post-install-shared.js';
      import { ensureLegacyLarkCli } from './hooks/legacy-lark-cli.js';
      const coreVersion = requireMinCoreVersion();
      assert.equal(coreVersion, undefined);
      ensureLegacyLarkCli(coreVersion);
    `], {
      cwd: fixture,
      env: { HOME: home, ZYLOS_DIR: '/zylos', PATH: bin },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(fs.existsSync(path.join(bin, 'zylos-called')), false);
    assert.equal(fs.existsSync(path.join(bin, 'lark-cli')), false);
    return result;
  }
  return spawnSync(process.execPath, [path.join(fixture, 'hooks', hook)], {
    env: { HOME: home, ZYLOS_DIR: zylos, PATH: bin, ...(lang ? { FEISHU_LANG: lang } : {}) },
    encoding: 'utf8',
    timeout: 5000,
  });
}

const guardHook = 'post-upgrade.js';

test('Core guard skips when zylos is unavailable', t => {
  const result = runHook(t, guardHook, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipping Core version check/);
  assert.doesNotMatch(result.stdout, /global lark-cli/);
  assert.match(result.stdout, /Complete!/);
});

for (const [name, command] of [
  ['minimum version', 'echo 0.5.0'],
  ['empty version', 'exit 0'],
  ['nonstandard version output', 'echo v9.9.9'],
  ['failed version command', 'exit 1'],
  ['existing command returning 127', 'exit 127'],
]) {
  test('Core guard rejects ' + name, t => {
    const result = runHook(t, guardHook, command);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /requires zylos-core/);
    assert.doesNotMatch(result.stdout, /skipping Core version check/);
  });
}

test('post-upgrade aborts when the packaged CLI cannot run', t => {
  const result = runHook(t, guardHook, 'echo 1.1.5', { cliExit: 1 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Cannot run component lark-cli/);
});

for (const hook of ['post-install.js', 'post-upgrade.js']) {
  test(hook + ' installs the pinned global CLI on compatible legacy Core', t => {
    const result = runHook(t, hook, 'echo 1.1.5');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /installing global lark-cli 1\.0\.81/);
    assert.match(result.stdout, /Complete!/);
  });
}

test('credential sync uses the packaged CLI with ZYLOS_DIR', t => {
  const result = runHook(t, 'post-upgrade.js', undefined, { credentials: true, lang: 'en' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /credential fixture verified/);
});

test('sandbox skips Core probing and global installation even when zylos is on PATH', t => {
  const stub = ': > "${0%/*}/zylos-called"; exit 1';
  const result = runHook(t, guardHook, stub, { sandbox: true });
  assert.equal(result.status, 0, result.stderr);
});
