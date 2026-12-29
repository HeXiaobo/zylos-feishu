/** Helpers for interpreting CLI authentication errors and notifying the owner. */

import { sendToUser } from './message.js';
import { getConfig } from './config.js';

const PROFILE_NAME = 'feishu';

/**
 * Thrown when `lark-cli` returns an error that indicates the current
 * user identity is not authenticated (user_access_token missing or expired).
 */
export class LarkCliAuthRequiredError extends Error {
  constructor(domain, hint, errorInfo, originalError) {
    super(`lark-cli requires user login for domain: ${domain || '(unknown)'}`);
    this.name = 'LarkCliAuthRequiredError';
    this.domain = domain;
    this.hint = hint;
    this.errorInfo = errorInfo;
    this.originalError = originalError;
  }
}

/**
 * Parse lark-cli's structured error envelope from combined stdout+stderr.
 *
 * lark-cli emits errors as:
 *   {
 *     "ok": false,
 *     "identity": "bot" | "user",
 *     "error": { "type": "...", "message": "...", "hint": "...", ... }
 *   }
 *
 * Output may be prefixed by a `tip:` line on stderr; we scan for the first
 * line that opens an object and parse from there to end-of-text.
 *
 * @param {string} text
 * @returns {object|null} the `error` sub-object, or null if unparseable
 */
export function parseLarkCliError(text) {
  if (!text) return null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith('{')) {
      const remaining = lines.slice(i).join('\n').trim();
      try {
        const obj = JSON.parse(remaining);
        return (obj && typeof obj === 'object' && obj.error) ? obj.error : null;
      } catch {
        // Not a complete JSON from this line — keep looking.
      }
    }
  }
  return null;
}

/**
 * Build the owner-facing auth hint message with `--profile feishu`.
 * Exported for testing.
 */
export function buildAuthHint(domain) {
  const cmd = `lark-cli --profile ${PROFILE_NAME} auth login --domain ${domain}`;
  return (
    `lark-cli 需要你的用户级登录(domain: ${domain})。\n` +
    `请在终端执行:\n\n` +
    `    ${cmd}\n\n` +
    `扫码完成后告诉我"已登录",我会重试当前操作。`
  );
}

/**
 * DM the configured owner with instructions to complete `lark-cli auth login`.
 *
 * @param {LarkCliAuthRequiredError} err
 * @param {object} [opts]
 * @param {string} [opts.ownerOpenId] explicit override
 * @returns {Promise<boolean>} true if DM was sent
 */
export async function notifyOwnerAuthRequired(err, opts = {}) {
  let ownerOpenId = opts.ownerOpenId;
  if (!ownerOpenId) {
    try {
      const cfg = getConfig();
      ownerOpenId = cfg?.owner?.open_id;
    } catch {
      // Config not loadable — probably running outside the zylos-feishu runtime.
    }
  }
  if (!ownerOpenId) {
    console.warn('[lark-cli-bridge] cannot notify owner: config.owner.open_id is not set');
    return false;
  }

  const domain = err.domain || 'lark-cli';
  const msg = buildAuthHint(domain);


  await sendToUser(ownerOpenId, msg, 'text');
  return true;
}
