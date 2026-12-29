import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI_PACKAGE = '@larksuite/cli';
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const CLI_VERSION = manifest.dependencies[CLI_PACKAGE];
const LOG_PREFIX = `[${manifest.name}]`;

// Fill in the first released Core version that provides component command entries.
const CORE_WITH_COMPONENT_COMMANDS = null;

const VERSION_OPTIONS = {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
};

function compareVersionNumbers(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function hasComponentCommands(version, minimum) {
  const match = /^(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match || !minimum) return false;
  const order = compareVersionNumbers(match[1], minimum);
  return order > 0 || (order === 0 && !match[2]);
}

function readVersion(execFile, command, env) {
  try {
    return execFile(command, ['--version'], { ...VERSION_OPTIONS, env }).trim();
  } catch {
    return '';
  }
}

/** Provide the global short command for Host installations on older Core. */
export function ensureLegacyLarkCli(coreVersion, {
  env = process.env,
  execFile = execFileSync,
  coreWithComponentCommands = CORE_WITH_COMPONENT_COMMANDS,
} = {}) {
  if (coreVersion === undefined || hasComponentCommands(coreVersion, coreWithComponentCommands)) return;

  const coreBin = path.resolve(env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'), 'bin');
  // Older Core prepends its bin directory for installation, but the Agent does not get it.
  const probePath = (env.PATH ?? '').split(path.delimiter)
    .filter((directory) => path.resolve(directory) !== coreBin)
    .join(path.delimiter);
  const probeEnv = { ...env, PATH: probePath };
  const installedVersion = () => readVersion(execFile, 'lark-cli', probeEnv).match(/\d+\.\d+\.\d+/)?.[0];
  const installed = installedVersion();
  if (installed && compareVersionNumbers(installed, CLI_VERSION) >= 0) {
    console.log(`${LOG_PREFIX} global lark-cli ${installed} >= target ${CLI_VERSION}, skipping`);
    return;
  }

  console.log(`${LOG_PREFIX} installing global lark-cli ${CLI_VERSION}`);
  execFile('npm', ['install', '-g', `${CLI_PACKAGE}@${CLI_VERSION}`], { env, stdio: 'inherit' });
  const updated = installedVersion();
  if (!updated) {
    throw new Error(`lark-cli not found in Agent PATH after npm install -g ${CLI_PACKAGE}@${CLI_VERSION}`);
  }
  console.log(`${LOG_PREFIX} global lark-cli now at ${updated}`);
}
