import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installLarkCliBinary } from '../hooks/post-install-shared.js';

const entry = fileURLToPath(new URL('../node_modules/@larksuite/cli/scripts/run.js', import.meta.url));

describe('component-owned lark-cli', () => {
  it('pins the dependency to the documented CLI version', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
    assert.match(pkg.larkCli.version, /^\d+\.\d+\.\d+$/);
    assert.equal(pkg.dependencies['@larksuite/cli'], pkg.larkCli.version);
  });

  it('probes the component entry using Node, independent of PATH', () => {
    let calls = 0;
    installLarkCliBinary((file, args) => {
      calls++;
      assert.equal(file, process.execPath);
      assert.deepEqual(args, [entry, '--version']);
      return 'lark-cli version 1.0.81';
    });
    assert.equal(calls, 1);
  });
});
