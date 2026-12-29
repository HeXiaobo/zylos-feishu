import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ensureLegacyLarkCli } from '../hooks/legacy-lark-cli.js';

const minimum = '1.4.0'; // Test threshold only. The release will set the production value.
const root = '/test/custom-zylos';
const coreBin = path.join(root, 'bin');
const agentBin = '/test/agent-bin';
const installArgs = ['install', '-g', '@larksuite/cli@1.0.81'];

function runHook({ coreVersion, installedCli, pathValue = agentBin }) {
  const env = { ZYLOS_DIR: root, PATH: pathValue };
  const calls = [];

  ensureLegacyLarkCli(coreVersion, {
    env,
    coreWithComponentCommands: minimum,
    execFile(command, args, options) {
      calls.push({ command, args, path: options.env.PATH });
      switch (command) {
        case 'lark-cli':
          if (options.env.PATH.split(path.delimiter).includes(coreBin)) return 'lark-cli version 9.0.0';
          if (!installedCli) throw new Error('lark-cli missing');
          return `lark-cli version ${installedCli}`;
        case 'npm':
          installedCli = '1.0.81';
          return '';
        default:
          throw new Error(`unexpected command: ${command}`);
      }
    },
  });

  return calls;
}

test('Host Core at the released threshold skips the global CLI', () => {
  assert.deepEqual(runHook({ coreVersion: minimum }), []);
});

test('Host Core above the released threshold skips the global CLI', () => {
  assert.deepEqual(runHook({ coreVersion: '1.5.0' }), []);
});

test('a prerelease at the threshold installs the pinned global CLI', () => {
  const calls = runHook({ coreVersion: '1.4.0-rc.1' });
  assert.deepEqual(calls.map(({ command }) => command), ['lark-cli', 'npm', 'lark-cli']);
  assert.deepEqual(calls[1].args, installArgs);
});

test('legacy Host Core upgrades an older global CLI to the component pin', () => {
  const calls = runHook({ coreVersion: '1.3.3', installedCli: '1.0.80' });
  assert.deepEqual(calls.map(({ command }) => command), ['lark-cli', 'npm', 'lark-cli']);
  assert.deepEqual(calls[1].args, installArgs);
});

test('legacy probes ignore the temporary Core bin insertion before and after installing', () => {
  const calls = runHook({ coreVersion: '1.3.3', pathValue: [coreBin, agentBin, coreBin].join(path.delimiter) });
  assert.deepEqual(calls.map(({ command }) => command), ['lark-cli', 'npm', 'lark-cli']);
  assert.deepEqual(calls.filter(({ command }) => command === 'lark-cli').map(({ path }) => path), [agentBin, agentBin]);
});

test('legacy Host Core keeps an up-to-date global CLI', () => {
  const calls = runHook({ coreVersion: '1.3.3', installedCli: '1.0.81' });
  assert.deepEqual(calls.map(({ command }) => command), ['lark-cli']);
});
