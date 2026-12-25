/**
 * Configuration loader for zylos-feishu
 *
 * Loads config from components/feishu/config.json under the Zylos root.
 * App credentials come from the host .env or the owner-approved sandbox environment.
 * Core also projects approved variables into the sandbox .env read by lifecycle hooks.
 */

import fs from 'fs';
import path from 'path';

export const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
export const ENV_PATH = path.join(ZYLOS_DIR, '.env');
export const MISSING_CREDENTIALS_MESSAGE = 'FEISHU_APP_ID and FEISHU_APP_SECRET are required. On the host, set them in ZYLOS_DIR/.env (default ~/zylos/.env). In the sandbox, approve both variables in sandbox env.';
export const DATA_DIR = path.join(ZYLOS_DIR, 'components', 'feishu');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

// Default configuration
export const DEFAULT_CONFIG = {
  enabled: true,
  // Connection mode: 'websocket' (SDK WSClient) or 'webhook' (Express HTTP server)
  connection_mode: 'websocket',
  webhook_port: 3458,
  // Bot settings
  bot: {
    encrypt_key: '',
    verification_token: ''
  },
  // Owner (primary partner) - auto-bound on first private chat
  owner: {
    bound: false,
    user_id: '',
    open_id: '',
    name: ''
  },
  // DM policy: 'open' (anyone can DM), 'allowlist' (only dmAllowFrom), 'owner' (owner only)
  dmPolicy: 'owner',
  // DM allowlist — user_id or open_id values (used when dmPolicy = 'allowlist')
  dmAllowFrom: [],
  // Group policy: 'open' (all groups), 'allowlist' (only configured groups), 'disabled' (no groups)
  groupPolicy: 'allowlist',
  // Optional names eligible for automatic @ in group requests. Empty disables it.
  mention: { auto_at_names: [] },
  // Optional passive monitoring targets. Empty preserves existing routing.
  watchMentions: [],
  // Per-group configuration map; readOnly defaults to false.
  // Format: { "chat_placeholder": { name, mode, requireMention, allowFrom, historyLimit, readOnly } }
  // mode: "mention" (respond to @mentions) or "smart" (receive all messages)
  groups: {},
  readOnlyGroups: [],
  // Legacy fields (kept for backward compatibility, migrated to groups on upgrade)
  // group_whitelist: { enabled: true },
  // allowed_groups: [],
  // smart_groups: [],
  // Proxy settings (optional)
  proxy: {
    enabled: false,
    host: '',
    port: 0
  },
  // Message settings
  message: {
    context_messages: 10,
    useMarkdownCard: false
  }
};

let config = null;
let configWatcher = null;
let configReloadTimer = null;

/**
 * Load configuration from file
 */
export function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const content = fs.readFileSync(CONFIG_PATH, 'utf8');
      const parsed = JSON.parse(content);
      config = { ...DEFAULT_CONFIG, ...parsed };
      // Runtime backward-compat: derive groupPolicy from legacy group_whitelist,
      // but only if the file doesn't already have an explicit groupPolicy
      if (config.group_whitelist !== undefined && !('groupPolicy' in parsed)) {
        config.groupPolicy = config.group_whitelist?.enabled !== false ? 'allowlist' : 'open';
      }
      // Runtime backward-compat: derive dmPolicy for configs without explicit dmPolicy
      if (!('dmPolicy' in parsed)) {
        if (config.whitelist) {
          // Has legacy whitelist → derive from it
          const wlEnabled = config.whitelist.private_enabled ?? config.whitelist.enabled ?? false;
          config.dmPolicy = wlEnabled ? 'allowlist' : 'open';
          if (!('dmAllowFrom' in parsed)) {
            const legacyUsers = [
              ...(config.whitelist.private_users || []),
              ...(config.whitelist.group_users || [])
            ];
            if (legacyUsers.length) {
              config.dmAllowFrom = legacyUsers;
            }
          }
        } else {
          // Pre-whitelist era config → default to owner (safest default).
          // Owner binding handles bootstrap: first DM user becomes owner.
          config.dmPolicy = 'owner';
        }
      }
    } else {
      console.warn(`[feishu] Config file not found: ${CONFIG_PATH}`);
      config = { ...DEFAULT_CONFIG };
    }
  } catch (err) {
    console.error(`[feishu] Failed to load config: ${err.message}`);
    config = { ...DEFAULT_CONFIG };
  }
  return config;
}

/**
 * Get current configuration
 */
export function getConfig() {
  if (!config) {
    loadConfig();
  }
  return config;
}

/**
 * Save configuration to file
 */
export function saveConfig(newConfig) {
  const tmpPath = CONFIG_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(newConfig, null, 2));
    fs.renameSync(tmpPath, CONFIG_PATH);
    config = newConfig;
    return true;
  } catch (err) {
    console.error(`[feishu] Failed to save config: ${err.message}`);
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    return false;
  }
}

/**
 * Watch config file for changes
 */
export function watchConfig(onChange) {
  if (configWatcher) {
    configWatcher.close();
  }
  if (configReloadTimer) {
    clearTimeout(configReloadTimer);
    configReloadTimer = null;
  }

  const configDir = path.dirname(CONFIG_PATH);
  const configBase = path.basename(CONFIG_PATH);

  const scheduleReload = () => {
    if (configReloadTimer) clearTimeout(configReloadTimer);
    configReloadTimer = setTimeout(() => {
      configReloadTimer = null;
      if (!fs.existsSync(CONFIG_PATH)) {
        console.warn('[feishu] Config file missing after fs.watch event, skipping reload');
        return;
      }
      console.log('[feishu] Config file changed, reloading...');
      loadConfig();
      if (onChange) {
        onChange(config);
      }
    }, 100);
  };

  if (fs.existsSync(configDir)) {
    configWatcher = fs.watch(configDir, (eventType, filename) => {
      if (filename && String(filename) === configBase) {
        scheduleReload();
      }
    });
    configWatcher.on('error', (err) => {
      console.warn(`[feishu] Config watcher error: ${err.message}`);
      if (configReloadTimer) {
        clearTimeout(configReloadTimer);
        configReloadTimer = null;
      }
      try {
        configWatcher.close();
      } catch {}
      configWatcher = null;
    });
  }
}

/**
 * Stop watching config file
 */
export function stopWatching() {
  if (configReloadTimer) {
    clearTimeout(configReloadTimer);
    configReloadTimer = null;
  }
  if (configWatcher) {
    configWatcher.close();
    configWatcher = null;
  }
}

/**
 * Get credentials from environment
 */
export function getCredentials() {
  return {
    app_id: process.env.FEISHU_APP_ID || '',
    app_secret: process.env.FEISHU_APP_SECRET || ''
  };
}

/**
 * Use the component proxy when configured, otherwise let axios use its environment.
 */
export function getProxyConfig() {
  const cfg = getConfig();
  if (cfg.proxy?.enabled && cfg.proxy?.host && cfg.proxy?.port) {
    return {
      host: cfg.proxy.host,
      port: cfg.proxy.port
    };
  }
  return undefined;
}
