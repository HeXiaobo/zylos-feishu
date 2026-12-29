#!/usr/bin/env node
/**
 * Shared helpers for post-install and post-upgrade hooks.
 *
 * Verify Core compatibility, the component-owned CLI, and synchronize credentials.
 */

import fs from 'fs';
import path from 'path';
import { execSync, execFileSync } from 'child_process';
import { parse as parseDotenv } from 'dotenv';
import { fileURLToPath } from 'url';
import { ENV_PATH } from '../src/lib/config.js';

const MIN_CORE_VERSION = '0.5.0';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LARK_CLI_ENTRY = path.resolve(__dirname, '..', 'node_modules/@larksuite/cli/scripts/run.js');
const LARK_BRAND = 'feishu';
const DEFAULT_LARK_LANG = 'zh';
const LOG_PREFIX = '[zylos-feishu]';

function semverCompare(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

/**
 * Guard: abort if zylos-core is not installed or is too old.
 * Called by both post-install and post-upgrade hooks.
 */
export function requireMinCoreVersion() {
  // Core mounts the sandbox root at /zylos. A system zylos can still be on PATH.
  if (process.env.ZYLOS_DIR === '/zylos') return undefined;

  let coreVersion = null;
  try {
    coreVersion = execSync('zylos --version', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    if (err.status === 127) {
      try {
        execSync('command -v zylos', { stdio: 'ignore' });
      } catch (lookupError) {
        if (lookupError.status === 127 || lookupError.status === 1) {
          console.log(`${LOG_PREFIX} zylos command unavailable; skipping Core version check.`);
          return;
        }
      }
    }
  }
  if (!coreVersion) {
    console.error(
      `${LOG_PREFIX} requires zylos-core > ${MIN_CORE_VERSION}, but \`zylos --version\` could not be read.`
    );
    console.error(
      `${LOG_PREFIX} Aborting to avoid a broken install. Please run: zylos upgrade --self  (then retry).`
    );
    process.exit(1);
  }
  if (!/^\d+\.\d+\.\d+/.test(coreVersion) || semverCompare(coreVersion, MIN_CORE_VERSION) <= 0) {
    console.error(
      `${LOG_PREFIX} requires zylos-core > ${MIN_CORE_VERSION}, found ${coreVersion}.`
    );
    console.error(`${LOG_PREFIX} Please run: zylos upgrade --self  (then retry).`);
    process.exit(1);
  }
  return coreVersion;
}

/** Verify that the dependency installed with this component can run. */
export function installLarkCliBinary(execFile = execFileSync) {
  try {
    const version = execFile(process.execPath, [LARK_CLI_ENTRY, '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    console.log(`${LOG_PREFIX} component lark-cli: ${version}`);
  } catch (err) {
    throw new Error(`Cannot run component lark-cli at ${LARK_CLI_ENTRY}: ${err.message}`, { cause: err });
  }
}

const LARK_CLI_KEYCHAIN_SERVICE = 'lark-cli';
const LARK_CLI_MASTER_KEY_BYTES = 32; // keychain_other.go masterKeyBytes
const LARK_CLI_MIN_ENC_BYTES = 12 + 16; // AES-GCM iv + tag

/** lark-cli's config.json path (honours LARKSUITE_CLI_CONFIG_DIR like lark-cli). */
export function getLarkCliConfigPath(env = process.env) {
  const base = env.LARKSUITE_CLI_CONFIG_DIR || path.join(env.HOME || '', '.lark-cli');
  return path.join(base, 'config.json');
}

/**
 * Directory of lark-cli's file-based keychain on Linux
 * (internal/keychain/keychain_other.go StorageDir, lark-cli 1.0.81):
 * $LARKSUITE_CLI_DATA_DIR/lark-cli when that is an absolute path, else
 * ~/.local/share/lark-cli (XDG_DATA_HOME is not honoured by lark-cli).
 * Returns null on platforms where lark-cli uses the OS keychain
 * (macOS Keychain, Windows registry/DPAPI), which we cannot inspect offline.
 */
export function getLarkCliKeychainDir(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return null;
  const override = env.LARKSUITE_CLI_DATA_DIR;
  // eslint-disable-next-line no-control-regex
  if (override && path.isAbsolute(override) && !/[\x00-\x1f\x7f]/.test(override)) {
    return path.join(path.resolve(override), LARK_CLI_KEYCHAIN_SERVICE);
  }
  return path.join(env.HOME || '', '.local', 'share', LARK_CLI_KEYCHAIN_SERVICE);
}

/**
 * Cheap offline check that lark-cli's encrypted store still holds a secret
 * for `appId`: master.key has the exact key size lark-cli requires and
 * appsecret_<appId>.enc is at least iv+tag long. Nothing is decrypted or
 * read beyond file sizes. Returns false when it cannot be verified.
 */
function larkCliSecretStorePresent(keychainDir, appId) {
  if (!keychainDir) return false;
  const account = `appsecret:${appId}`.replace(/[^a-zA-Z0-9._-]/g, '_'); // safeFileName
  try {
    const keyStat = fs.statSync(path.join(keychainDir, 'master.key'));
    const encStat = fs.statSync(path.join(keychainDir, `${account}.enc`));
    return keyStat.isFile() && keyStat.size === LARK_CLI_MASTER_KEY_BYTES
      && encStat.isFile() && encStat.size >= LARK_CLI_MIN_ENC_BYTES;
  } catch {
    return false;
  }
}

/**
 * Read and parse a JSON file.
 * Returns { status: 'ok', data } | { status: 'missing' } | { status: 'invalid' }.
 */
function readJsonFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    return { status: err.code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 'invalid' };
    return { status: 'ok', data };
  } catch {
    return { status: 'invalid' };
  }
}

/** Read lark-cli config.json; `data` is only set when it has an `apps` array. */
function readLarkCliConfig(configPath) {
  const res = readJsonFile(configPath);
  if (res.status === 'ok' && !Array.isArray(res.data.apps)) return { status: 'invalid' };
  return res;
}

function readLarkCliCredentials({ appId, appSecret, lang, envFile = ENV_PATH } = {}) {
  if (fs.existsSync(envFile)) {
    const parsed = parseDotenv(fs.readFileSync(envFile));
    appId = appId || parsed.FEISHU_APP_ID;
    appSecret = appSecret || parsed.FEISHU_APP_SECRET;
    lang = lang || parsed.FEISHU_LANG;
  }
  appId = appId || process.env.FEISHU_APP_ID;
  appSecret = appSecret || process.env.FEISHU_APP_SECRET;
  lang = lang || process.env.FEISHU_LANG || DEFAULT_LARK_LANG;

  return { appId, appSecret, lang };
}

/**
 * Push FEISHU_APP_ID / FEISHU_APP_SECRET into lark-cli's keychain by delegating
 * to `lark-cli config init --app-secret-stdin`.
 *
 * Resolution order (first non-empty wins per field):
 *   appId / appSecret:
 *     1. opts.appId / opts.appSecret
 *     2. ZYLOS_DIR/.env (default ~/zylos/.env, without changing process.env)
 *     3. process.env.FEISHU_APP_ID / FEISHU_APP_SECRET
 *   lang:
 *     1. opts.lang
 *     2. ZYLOS_DIR/.env  FEISHU_LANG
 *     3. process.env.FEISHU_LANG
 *     4. fallback 'zh'
 *
 * If appId or appSecret cannot be resolved, logs a warning and returns
 * {skipped: true, reason: 'credentials_missing'} — does NOT throw.
 *
 * Secret is piped via stdin so it never appears in the process listing.
 */
export function syncCredentialsToLarkCli(opts = {}) {
  const { execFile = execFileSync } = opts;

  const { appId, appSecret, lang } = readLarkCliCredentials(opts);

  if (!appId || !appSecret) {
    console.warn(
      `${LOG_PREFIX} FEISHU_APP_ID or FEISHU_APP_SECRET is missing. Skipping lark-cli keychain sync. ` +
      'On the host, set the variables in ZYLOS_DIR/.env (default ~/zylos/.env) and rerun the sync. ' +
      'On a fresh sandbox install, credential sync waits for owner approval of sandbox env. ' +
      'After approval, the service can authenticate and a later upgrade or sync rerun can read the credentials.'
    );
    return { skipped: true, reason: 'credentials_missing' };
  }

  execFile(process.execPath, [
    LARK_CLI_ENTRY,
    'config', 'init',
    '--app-id', appId,
    '--app-secret-stdin',
    '--brand', LARK_BRAND,
    '--name', LARK_BRAND,
    '--lang', lang,
  ], {
    input: appSecret + '\n',
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  console.log(`${LOG_PREFIX} synced App credentials to lark-cli (brand=${LARK_BRAND}, lang=${lang})`);

  return {
    appId,
    brand: LARK_BRAND,
    lang,
    configPath: path.join(process.env.HOME || '', '.lark-cli', 'config.json'),
    keychainID: `appsecret:${appId}`,
  };
}

function shellQuote(text) {
  return "'" + text.replaceAll("'", "'\"'\"'") + "'";
}

const STARTUP_TIMEOUT_MS = 30_000;

/** Only initialize a missing profile in the current CLI home. Run outside the service event loop. */
export function ensureLarkCliConfigured({ platform = process.platform, execFile = execFileSync, timeoutMs = STARTUP_TIMEOUT_MS } = {}) {
  if (platform !== 'linux') return 'skipped';

  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - performance.now());
  const warn = reason => {
    console.warn(`${LOG_PREFIX} lark-cli startup setup: ${reason}`);
    return 'warned';
  };

  try {
    const credentials = readLarkCliCredentials();
    const { appId, appSecret, lang } = credentials;
    if (!appId || !appSecret) {
      console.warn(`${LOG_PREFIX} lark-cli startup setup skipped because app credentials are missing`);
      return 'skipped';
    }

    const configPath = path.resolve(getLarkCliConfigPath());
    const directory = path.dirname(configPath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirFd = fs.openSync(directory, 'r');
    try {
      // Both components may share this directory. Keep the lock through the write.
      execFileSync('/usr/bin/flock', ['-x', '-w', String(remaining() / 1000), '3'], {
        stdio: ['ignore', 'ignore', 'ignore', dirFd],
      });
      if (!remaining()) return warn('timed out waiting for the configuration lock');
      const runCli = (file, args, options) => {
        const budgetMs = remaining();
        if (budgetMs <= 0) throw new Error('startup deadline reached');
        // The timeout process inherits the lock while it supervises the CLI group.
        return execFile('/usr/bin/timeout', ['--signal=KILL', `${budgetMs / 1000}s`, file, ...args], {
          ...options, stdio: ['pipe', 'ignore', 'ignore', dirFd],
        });
      };

      const config = readLarkCliConfig(configPath);
      if (config.status === 'invalid') return warn(`existing configuration at ${configPath} is unreadable`);
      const apps = config.data?.apps ?? [];
      const app = apps.find(candidate => candidate && candidate.name === 'feishu');
      if (app) {
        if (app.appId === appId && larkCliSecretStorePresent(getLarkCliKeychainDir(), appId)) {
          return 'present';
        }
        const expression = `import(${JSON.stringify(import.meta.url)}).then(m => m.syncCredentialsToLarkCli())`;
        return warn(`the profile has a different app ID or missing keychain files. Run in the current environment: node -e ${shellQuote(expression)}`);
      }
      // The CLI keychain stores app secrets by app ID across profiles.
      if (apps.some(candidate => candidate?.appId === appId)) {
        return warn('another profile already uses this app ID');
      }
      syncCredentialsToLarkCli({ ...credentials, execFile: runCli });
      return 'filled';
    } finally {
      fs.closeSync(dirFd);
    }
  } catch (error) {
    // Child errors may include unsanitized CLI output.
    const timedOut = !remaining() || error?.signal === 'SIGKILL' || error?.status === 137;
    return warn(timedOut ? 'configuration timed out' : 'configuration could not be initialized');
  }
}
