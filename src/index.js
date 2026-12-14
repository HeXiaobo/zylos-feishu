#!/usr/bin/env node
/**
 * zylos-feishu - Feishu Bot Service
 *
 * Supports two connection modes (configured via config.json connection_mode):
 *   - websocket: Feishu SDK WSClient for persistent long connection
 *   - webhook: Express HTTP server for receiving webhook events
 */

import dotenv from 'dotenv';
import express from 'express';
import crypto from 'crypto';
import { execFile } from 'node:child_process';
import fs from 'fs';
import { realpathSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'node:url';
import * as Lark from '@larksuiteoapi/node-sdk';
// zylos-lab-safe-logger: never print request bodies/headers (app_secret).
// Kept as the canonical lab logger module; since upstream 0.4.0 the SDK clients
// below use src/lib/redact.js's createRedactingLogger(), which redacts the same
// values and more (token shapes, Authorization headers), so safeLogger is no
// longer wired into a client. The file stays byte-identical to zylos-core's
// cli/lib/runtime/feishu-safe-logger.js so lab.mjs can still verify it.

// Reject library imports before loading credentials or initializing runtime state.
// Tests and scripts must import pure modules from src/lib/ instead.
const serviceEntryPath = process.env.pm_exec_path || process.argv[1];
const isServiceEntryPoint = (() => {
  if (!serviceEntryPath) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(serviceEntryPath);
  } catch {
    return false;
  }
})();
if (!isServiceEntryPoint) {
  throw new Error('src/index.js is a service entry point; execute it directly and import library modules from src/lib.');
}

// Load .env from ~/zylos/.env (absolute path, not cwd-dependent)
dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });
// zylos-lab-mention-patch: @everyone is not a mention of this bot.
// Upstream 0.4.0 also exports an isBotMentioned() from ./lib/bot-identity.js,
// but that one counts `@_all` as a mention of the bot; the lab patch keeps the
// stricter policy module as the single call site (see feishu-group-policy.js).
import { isBotMentioned } from './lib/feishu-group-policy.js';

import {
  getConfig,
  saveConfig,
  getStreamProcessDisplay,
  watchConfig,
  DATA_DIR,
  getCredentials,
  stopWatching,
  getResponseStreamQueuedTimeoutMs,
  getResponseStreamMainTimeoutMs,
  getResponseStreamTaskQueuedTimeoutMs,
  getResponseStreamTaskMainTimeoutMs,
} from './lib/config.js';
import {
  downloadImage,
  downloadFile,
  sendMessage,
  replyToMessage,
  extractPermissionError,
  addReaction,
  removeReaction,
  clearTypingReactions,
  listMessages,
  MESSAGE_GET_PARAMS,
  getInteractiveCardContent,
} from './lib/message.js';
import { getUserInfo } from './lib/contact.js';
import { listChatMembers, getChatInfo } from './lib/chat.js';
import { createGroupAutoallowHandler } from './lib/group-autoallow.js';
import { sendThreadAware } from './lib/reply-send.js';
import { extractInteractiveImageKeys, extractInteractiveText } from './lib/card-text.js';
import { renderMergeForward, itemsFromResponse } from './lib/merge-forward.js';
import { createTaskActionContextSigner } from './lib/task-action-context.js';
import { getClient } from './lib/client.js';
import { createConversationResponseStream } from './lib/conversation-response-stream.js';
import { createConversationResponseFinalReplyCompatibility } from './lib/conversation-response-final-reply-compatibility.js';
import { createCoreMessageIntakeAdapter } from './lib/core-message-intake-port.js';
import {
  openFeishuReplyComposition,
  replyRefactorEnabled,
  resolveFeishuRouteTarget,
  TERMINAL_RUN_EVENTS,
} from './lib/feishu-reply-composition.js';
import { normalizedCommandMentionsBot } from './lib/feishu-inbound-normalizer.js';
import { openSmartSilentMarkerStore } from './lib/smart-silent-marker.js';
import {
  createTypingDoneMarkerConsumer,
  createTypingPresenceCoordinator,
  openTypingDoneMarkerStore,
  persistTimeoutPresenceCompletions,
} from './lib/typing-done-marker.js';
import { isRetryableC4Failure } from './lib/c4-retry-policy.js';
import { resolveZylosCli } from './lib/zylos-cli-resolver.js';
import {
  createTaskCardActionRuntime,
  createTaskCardEventHandlers,
  routeVerifiedWebhookEvent,
} from './lib/task-card-runtime.js';
import {
  buildC4ReceiveArgs,
  buildZylosTaskCommandArgs,
  isExplicitTaskProtocolMessage,
  parseExplicitTaskMessage,
} from './lib/task-entry.js';
import { decideTaskActionFailure } from './lib/task-action-failure-policy.js';
import {
  createFailureNoticeDeduper,
  sendDeduplicatedFailureNotice,
} from './lib/reply-failure-notice-dedupe.js';
import {
  createMemberAccessPolicy,
  decideLegacyDmAccess,
  normalizeOptionalIdentityId,
  trustedOwnerIds,
} from './lib/work-intake-access.js';
import {
  createFeishuWorkIntakeInboundAdapter,
  hasExactBotMention,
} from './lib/feishu-work-intake-inbound.js';
import { createWorkIntakeConfirmationContextSigner } from './lib/work-intake-confirmation-context.js';
import { createWorkIntakeConfirmationCapabilityIssuer } from './lib/work-intake-confirmation-capability.js';
import {
  createWorkIntakeConfirmationCardRenderer,
  createWorkIntakeConfirmationRuntime,
  isWorkIntakeConfirmationAction,
} from './lib/work-intake-confirmation-card.js';
import { createWorkIntakeConfirmationDelivery } from './lib/work-intake-confirmation-delivery.js';
import { createWorkIntakeResultHandler } from './lib/work-intake-result.js';
import { createTaskV2StatusInbox } from './lib/task-v2-status-inbox.js';
import { createTaskV2StatusEventIngestor } from './lib/task-v2-status-event.js';
import {
  createTaskV2EventHandlerEntries,
  isTaskV2Enabled,
} from './lib/task-v2-runtime-policy.js';
import {
  createTaskV2SubscriptionAdapter,
  startTaskV2Transport,
} from './lib/task-v2-subscription.js';
import { initializeTaskCommentIntake } from './lib/task-comment-intake.js';
import { isTaskCommentsEnabled } from './lib/task-comment-runtime-policy.js';
import {
  openInboundEventInbox,
  processInboundEventInboxOnce,
} from './lib/inbound-event-inbox.js';
import { normalizeInboundMessageEvent } from './lib/inbound-message-event.js';
import { decideGroupActivation } from './lib/group-activation-policy.js';
import { decideGroupAccess } from './lib/group-access-policy.js';
import { buildSmartModePrompt } from './lib/smart-mode-prompt.js';

// C4 receive interface path
const C4_RECEIVE = path.join(process.env.HOME, 'zylos/.claude/skills/comm-bridge/scripts/c4-receive.js');

let taskActionContextSigner = null;
if (process.env.FEISHU_TASK_CONTEXT_SECRET) {
  try {
    taskActionContextSigner = createTaskActionContextSigner({
      secret: process.env.FEISHU_TASK_CONTEXT_SECRET,
      clock: Date.now,
    });
  } catch (error) {
    console.error(`[feishu] Signed task actions disabled: ${error.message}`);
  }
}

let workIntakeConfirmationContextSigner = null;
if (process.env.FEISHU_WORK_INTAKE_CONTEXT_SECRET) {
  try {
    workIntakeConfirmationContextSigner = createWorkIntakeConfirmationContextSigner({
      secret: process.env.FEISHU_WORK_INTAKE_CONTEXT_SECRET,
      clock: Date.now,
    });
  } catch (error) {
    console.error(`[feishu] WorkIntake confirmations disabled: ${error.message}`);
  }
}

let workIntakeConfirmationCapabilityIssuer = null;
if (process.env.C4_WORK_INTAKE_CAPABILITY_SECRET) {
  try {
    workIntakeConfirmationCapabilityIssuer = createWorkIntakeConfirmationCapabilityIssuer({
      secret: process.env.C4_WORK_INTAKE_CAPABILITY_SECRET,
      clock: Date.now,
    });
  } catch (error) {
    console.error(`[feishu] WorkIntake confirmation capabilities disabled: ${error.message}`);
  }
}

// Bot identity (fetched at startup)
let botOpenId = '';
let botAppId = '';
let botAppName = '';
import { createCardActionHandler } from './lib/card-action.js';
import { createSmsCodeCardHandler, startSmsCodeSweeper } from './lib/sms-code-card.js';
// 3ai-dedupe: one claim per message id, shared with the feishu-recovery poller.
import { loadClaimStore } from './lib/dedupe-claim-loader.js';
// 3ai-recovery: body parsing and DM rules live in lib/ so the recovery poller
// applies the same ones instead of keeping its own copies.
import { extractPostText } from './lib/message-text.js';
// 3ai-forward-media: display text for im.message.get items lives in lib/ so the
// merge-forward resource-id rule is unit-testable (see the module's docblock).
import { parseMessageItemText } from './lib/message-item-text.js';
import { c4ReceiveSupportsOption } from './lib/c4.js';
import { sessionGroupFromEndpoint, recordChatType } from './lib/session-group.js';
import { buildEndpoint } from './lib/endpoint.js';
import { selectContextWindow, isBehindCursor, createCursorMarker } from './lib/group-context.js';
import { installConsoleRedaction, registerSecrets, createRedactingLogger } from './lib/redact.js';
// Keep credentials out of the PM2 logs, whatever logs them (src/lib/redact.js).
installConsoleRedaction();
import { getBotInfo } from './lib/client.js';
import { createBotIdentity, botIdentityConfigUpdate } from './lib/bot-identity.js';

// WSClient instance for graceful shutdown (websocket mode only)
let wsClient = null;
let webhookServer = null;
let isShuttingDown = false;
let taskCommentStore = null;
let taskCommentEventHandlers = Object.freeze({});
let inboundEventInbox = null;
let inboundDrainPromise = null;
let inboundDrainInterval = null;
let replyComposition = null;
let replyMaintenanceInterval = null;
let smartSilentMarkers = null;

// Initialize
let config = getConfig();
const handleGroupAutoallow = createGroupAutoallowHandler({
  config: getConfig,
  dataDir: DATA_DIR,
  getChat: getChatInfo,
  getMembers: listChatMembers,
  saveConfig: (next) => {
    // Keep config mutation routed through the same atomic persistence layer.
    return saveConfig(next);
  },
  notifyOwner: async ({ chatId, groupName, operatorId, internalCount, externalCount, approved, outcome, ownerId, ownerIdType }) => {
    if (!ownerId) return { success: false, message: 'owner_id_missing' };
    const status = outcome === 'allow_revoked' || outcome === 'allow_revoked_membership_changed'
      ? '群机器人准入已撤销'
      : approved ? '群机器人已自动放行' : '群机器人入群待确认';
    const summary = approved
      ? `${status}：${groupName}\n群 ID：${chatId}\n模式：仅 @机器人触发\n拉入人：${operatorId}\n内部人数：${internalCount ?? '未知'}\n外部/未知人数：${externalCount ?? '未知'}`
      : `${status}：${groupName}\n群 ID：${chatId}\n拉入人：${operatorId}\n内部人数：${internalCount ?? '未知'}\n外部/未知人数：${externalCount ?? '未知'}`;
    return sendMessage(ownerId, summary, ownerIdType, 'text');
  },
});
const connectionMode = config.connection_mode || 'websocket';
const INTERNAL_SECRET = crypto.randomUUID();
const taskV2Enabled = isTaskV2Enabled(process.env);
const replyRefactorV1Enabled = replyRefactorEnabled(process.env);
const LEGACY_INBOUND_MAX_ATTEMPTS = 5;
const failureNoticeDeduper = createFailureNoticeDeduper();
registerSecrets(INTERNAL_SECRET, getCredentials().app_secret, config.bot?.encrypt_key, config.bot?.verification_token);
// Persist token to file so send.js (spawned by C4 in a separate process tree) can read it
const TOKEN_FILE = path.join(DATA_DIR, '.internal-token');
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, INTERNAL_SECRET, { mode: 0o600 });
} catch (err) {
  console.error(`[feishu] Failed to write internal token file: ${err.message}`);
}
console.log(`[feishu] Starting (${connectionMode} mode)...`);
console.log(`[feishu] Data directory: ${DATA_DIR}`);

// Ensure directories exist
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const ACCESS_AUDIT_PATH = path.join(LOGS_DIR, 'member-access-audit.jsonl');
const WORK_INTAKE_CONFIRMATION_OUTBOX_PATH = path.join(DATA_DIR, 'work-intake-confirmation-outbox.json');
fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const workIntakeConfirmationDelivery = createWorkIntakeConfirmationDelivery({
  outboxPath: WORK_INTAKE_CONFIRMATION_OUTBOX_PATH,
  clock: Date.now,
  deliver: ({ target, confirmation, deliveryUuid }) => {
    const card = getWorkIntakeConfirmationCardRenderer().render(confirmation);
    return target.kind === 'chat'
      ? sendMessage(target.id, card, 'chat_id', 'interactive', { uuid: deliveryUuid })
      : replyToMessage(target.id, card, 'interactive', { uuid: deliveryUuid });
  },
});
const workIntakeConfirmationRetryInterval = setInterval(() => {
  workIntakeConfirmationDelivery.retryPending()
    .then((result) => {
      if (result.attempted > 0) {
        console.log(`[feishu] WorkIntake confirmation recovery attempted=${result.attempted} delivered=${result.delivered} failed=${result.failed}`);
      }
    })
    .catch((error) => console.error(`[feishu] WorkIntake confirmation recovery failed: ${error.message}`));
}, 30_000);

// State files
const CURSORS_PATH = path.join(DATA_DIR, 'group-cursors.json');
const USER_CACHE_PATH = path.join(DATA_DIR, 'user-cache.json');

// ============================================================
// Message deduplication (shared by websocket and webhook modes)
// ============================================================
const DEDUP_TTL = 5 * 60 * 1000; // 5 minutes
const processedMessages = new Map();

// The recovery poller is a separate process and cannot see this Map. Both
// paths create a claim file for a message id before handling it; the first
// creator wins and the other one skips. Without the module (plain `zylos add`,
// no 3ai image) this stays memory-only, which is what it was before.
const claimLoad = await loadClaimStore({ via: connectionMode, log: (message) => console.warn(`[feishu] ${message}`) });
const claimStore = claimLoad.store;
if (claimStore) {
  console.log(`[feishu] Dedupe claims shared with feishu-recovery at ${claimStore.dir}`);
} else {
  console.warn(`[feishu] Dedupe claims unavailable (${claimLoad.error}); memory-only dedupe, the recovery poller will not run`);
}

function isDuplicate(messageId) {
  if (!messageId) return false;
  if (processedMessages.has(messageId)) {
    console.log(`[feishu] Duplicate message_id ${messageId}, skipping`);
    return true;
  }
  if (claimStore && !claimStore.claim(messageId)) {
    const owner = claimStore.ownerOf(messageId);
    console.log(`[feishu] Duplicate message_id ${messageId}, skipping (already claimed by ${owner?.via || 'another path'})`);
    return true;
  }
  processedMessages.set(messageId, Date.now());
  // Cleanup old entries
  if (processedMessages.size > 200) {
    const now = Date.now();
    for (const [id, ts] of processedMessages) {
      if (now - ts > DEDUP_TTL) processedMessages.delete(id);
    }
  }
  return false;
}

// Periodic cleanup of expired dedup entries (avoids accumulation in low-traffic chats)
const dedupCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [id, ts] of processedMessages) {
    if (now - ts > DEDUP_TTL) processedMessages.delete(id);
  }
}, DEDUP_TTL);

// Claim files live 24 h on the data volume; sweep them once an hour.
const claimSweepInterval = setInterval(() => {
  if (claimStore) claimStore.sweep();
}, 60 * 60 * 1000);

console.log(`[feishu] Config loaded, enabled: ${config.enabled}`);

if (!config.enabled) {
  console.log(`[feishu] Component disabled in config, exiting.`);
  process.exit(0);
}

if (connectionMode === 'webhook' && !config.bot?.verification_token) {
  console.error(`[feishu] ERROR: bot.verification_token is not configured (required for webhook mode).`);
  console.error(`[feishu] Set it in ~/zylos/components/feishu/config.json (get from developer console → Event Subscriptions).`);
  process.exit(1);
}

// Bot identity: one object read by every consumer so a later recovery takes
// effect without a restart (see src/lib/bot-identity.js).
let currentAppId = '';
try {
  currentAppId = getCredentials().app_id || '';
} catch {}
const botIdentity = createBotIdentity({
  fetchBotInfo: getBotInfo,
  appId: currentAppId,
  // Persist open_id + app_id so the next start has the identity without an
  // API call. Skipped when already current.
  persist: (identity) => {
    const next = botIdentityConfigUpdate(config, identity);
    if (!next) return;
    if (saveConfig(next)) config = next;
  },
});
botIdentity.loadCached(config.bot);

// Watch for config changes
watchConfig((newConfig) => {
  console.log(`[feishu] Config reloaded`);
  config = newConfig;
  registerSecrets(newConfig.bot?.encrypt_key, newConfig.bot?.verification_token);
  if (!newConfig.enabled) {
    console.log(`[feishu] Component disabled, stopping...`);
    shutdown();
  }
});

// Load/save group cursors
function loadCursors() {
  try {
    if (fs.existsSync(CURSORS_PATH)) {
      return JSON.parse(fs.readFileSync(CURSORS_PATH, 'utf-8'));
    }
  } catch {}
  return {};
}

function saveCursors(cursors) {
  const tmpPath = CURSORS_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(cursors, null, 2));
    fs.renameSync(tmpPath, CURSORS_PATH);
    return true;
  } catch (err) {
    console.log(`[feishu] Failed to save cursors: ${err.message}`);
    try { fs.unlinkSync(tmpPath); } catch {}
    return false;
  }
}

// ============================================================
// Typing indicator (emoji reaction on message while processing)
// ============================================================
const TYPING_EMOJI = 'Typing';  // ⌨️ keyboard typing indicator
const TYPING_TIMEOUT = 120 * 1000; // stale observation window

// Track active typing indicators: Map<messageId, { reactionId, timer }>
const activeTypingIndicators = new Map();
const TYPING_DIR = path.join(DATA_DIR, 'typing');
const typingDoneMarkers = openTypingDoneMarkerStore({ directory: TYPING_DIR });
const typingPresenceCoordinator = createTypingPresenceCoordinator({
  store: typingDoneMarkers,
  addReaction: messageId => addReaction(messageId, TYPING_EMOJI),
  async removeReaction(messageId, reactionId) {
    const removed = await removeReaction(messageId, reactionId);
    if (removed.success) return removed;
    let response;
    try {
      response = await getClient().im.messageReaction.list({
        path: { message_id: messageId },
        params: { reaction_type: TYPING_EMOJI, page_size: 50 },
      });
    } catch {
      return removed;
    }
    if (response?.code !== 0 || !Array.isArray(response.data?.items)) return removed;
    const stillPresent = response.data.items.some(item => item.reaction_id === reactionId);
    return stillPresent ? removed : { success: false, notFound: true };
  },
  async reconcileReaction(messageId, reactionId) {
    let response;
    try {
      response = await getClient().im.messageReaction.list({
        path: { message_id: messageId },
        params: { reaction_type: TYPING_EMOJI, page_size: 50 },
      });
    } catch (error) {
      return { outcome: 'unknown', message: error.message };
    }
    if (response?.code !== 0 || !Array.isArray(response.data?.items)) {
      return { outcome: 'unknown', message: response?.msg };
    }
    let owned;
    if (reactionId) {
      owned = response.data.items.find(item => item.reaction_id === reactionId);
    } else {
      const botIds = [botAppId, botOpenId].filter(Boolean);
      if (botIds.length === 0) return { outcome: 'unknown', message: 'bot identity unavailable' };
      owned = response.data.items.find(item => (
        item.operator?.operator_type === 'app'
        && botIds.includes(item.operator?.operator_id)
      ));
    }
    return owned?.reaction_id
      ? { outcome: 'reconciled', reactionId: owned.reaction_id }
      : { outcome: 'not_found' };
  },
});

/**
 * Add a typing indicator (emoji reaction) to a message.
 * Returns the state needed to remove it later.
 */
async function addTypingIndicator(messageId) {
  try {
    if (activeTypingIndicators.has(messageId)) return true;
    const presence = await typingPresenceCoordinator.begin(messageId);
    if (presence) {
      // Elapsed time is observability only. Delivery settlement owns removal.
      const timer = setTimeout(() => {
        console.warn(`[feishu] Typing indicator remains active after ${TYPING_TIMEOUT}ms: ${messageId}`);
      }, TYPING_TIMEOUT);

      activeTypingIndicators.set(messageId, {
        reactionId: presence.reactionId,
        timer,
      });

      return true;
    }
  } catch (err) {
    // Non-critical; silently fail
    console.log(`[feishu] Failed to add typing indicator: ${err.message}`);
  }
  return false;
}

/**
 * Remove a typing indicator from a message.
 */
async function removeTypingIndicator(messageId) {
  const state = activeTypingIndicators.get(messageId);
  if (state) clearTimeout(state.timer);
  let removed = await typingPresenceCoordinator.finish(messageId);
  if (!removed && typingDoneMarkers.getActive(messageId)) {
    await new Promise(r => setTimeout(r, 1000));
    removed = await typingPresenceCoordinator.finish(messageId);
  }

  if (removed) {
    activeTypingIndicators.delete(messageId);
    return true;
  } else {
    // Deferred retry to avoid orphaned emoji reaction
    if (state) {
      state.timer = setTimeout(() => {
        void removeTypingIndicator(messageId);
      }, 10000);
    }
    return false;
  }
}

/**
 * Check for typing-done marker files written by send.js.
 * When found, remove the typing indicator and clean up the marker.
 */
const typingDoneMarkerConsumer = createTypingDoneMarkerConsumer({
  markers: typingDoneMarkers,
  async remove(messageId) {
    const removed = await removeTypingIndicator(messageId);
    if (removed) console.log(`[feishu] Typing indicator removed for ${messageId} (reply sent)`);
    return removed;
  },
});

async function settleTypingIndicator(messageId) {
  typingDoneMarkers.mark(messageId);
  await typingDoneMarkerConsumer.drain();
}

// Poll for typing-done markers every 2 seconds
const typingCheckInterval = setInterval(() => {
  if (replyRefactorV1Enabled) return;
  void typingDoneMarkerConsumer.drain().catch((error) => {
    console.warn(`[feishu] Typing completion marker drain failed: ${error.message}`);
  });
}, 2000);

// ============================================================
// Permission error tracking (cooldown to avoid spam)
// ============================================================
const PERMISSION_ERROR_COOLDOWN = 5 * 60 * 1000; // 5 minutes
let lastPermissionErrorNotified = 0;

/**
 * Handle a detected Feishu API permission error.
 * Sends a notification to the owner via C4 (with cooldown).
 */
function handlePermissionError(permErr) {
  const now = Date.now();
  if (now - lastPermissionErrorNotified < PERMISSION_ERROR_COOLDOWN) return;
  lastPermissionErrorNotified = now;

  const grantUrl = permErr.grantUrl || '';
  const msg = `[System] Feishu API permission error (code ${permErr.code}): ${permErr.message}`;
  const detail = grantUrl
    ? `${msg}\nGrant permissions at: ${grantUrl}`
    : msg;

  console.error(`[feishu] ${detail}`);

  // Notify owner directly via Feishu DM (bypass C4 — this is a system alert)
  if (config.owner?.bound && config.owner?.open_id) {
    const alertText = `[Feishu SYSTEM] Permission error detected: ${permErr.message}${grantUrl ? '\nAdmin grant URL: ' + grantUrl : ''}`;
    sendMessage(config.owner.open_id, alertText, 'open_id', 'text')
      .catch(e => console.error('[feishu] Failed to send permission alert to owner:', e.message));
  }
}

// ============================================================
// User name cache with TTL (in-memory primary, file for cold start)
// ============================================================
const SENDER_NAME_TTL = 10 * 60 * 1000; // 10 minutes

// In-memory cache: Map<userId, { name: string, expireAt: number }>
const userCacheMemory = new Map();

/**
 * Load file cache on cold start to seed the in-memory cache.
 * File entries are loaded with a fresh TTL since they were recently valid.
 */
function loadUserCacheFromFile() {
  try {
    if (fs.existsSync(USER_CACHE_PATH)) {
      const data = JSON.parse(fs.readFileSync(USER_CACHE_PATH, 'utf-8'));
      const now = Date.now();
      for (const [userId, name] of Object.entries(data)) {
        if (typeof name === 'string') {
          userCacheMemory.set(userId, { name, expireAt: now + SENDER_NAME_TTL });
        }
      }
      console.log(`[feishu] Loaded ${userCacheMemory.size} names from file cache`);
    }
  } catch (err) {
    console.log(`[feishu] Failed to load user cache file: ${err.message}`);
  }
}

/**
 * Persist in-memory cache to file (for cold start acceleration).
 * Called periodically when new names are resolved.
 */
let _userCacheDirty = false;
function persistUserCache() {
  if (!_userCacheDirty) return;
  _userCacheDirty = false;
  const obj = {};
  for (const [userId, entry] of userCacheMemory) {
    obj[userId] = entry.name;
  }
  const tmpPath = USER_CACHE_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2));
    fs.renameSync(tmpPath, USER_CACHE_PATH);
  } catch (err) {
    console.log(`[feishu] Failed to persist user cache: ${err.message}`);
    try { fs.unlinkSync(tmpPath); } catch {}
    _userCacheDirty = true;
  }
}

// Persist cache every 5 minutes
const userCachePersistInterval = setInterval(persistUserCache, 5 * 60 * 1000);

// Load file cache on startup
loadUserCacheFromFile();

// Keep backward-compatible reference
let userCache = null; // unused, kept for compat
let groupCursors = loadCursors();

// ============================================================
// In-memory chat history (replaces file-based context building)
// File logs are kept for audit; this Map is used for fast context.
// ============================================================
const DEFAULT_HISTORY_LIMIT = 5;
const chatHistories = new Map(); // Map<historyKey, Array<{ message_id, user_name, user_id, text, timestamp }>>

function getHistoryKey(chatId, threadId = null) {
  return threadId ? `${chatId}:${threadId}` : chatId;
}

/**
 * Record a message entry into in-memory chat history.
 * Caps entries at the configured limit per chat.
 */
function recordHistoryEntry(historyKey, entry) {
  if (!chatHistories.has(historyKey)) {
    chatHistories.set(historyKey, []);
  }
  const history = chatHistories.get(historyKey);
  // Deduplicate by message_id (lazy load + real-time can overlap)
  if (entry.message_id && history.some(m => m.message_id === entry.message_id)) {
    return;
  }
  history.push(entry);
  const baseChatId = historyKey.includes(':') ? historyKey.split(':')[0] : historyKey;
  const limit = getGroupHistoryLimit(baseChatId);
  // Cap at 2x limit to avoid unbounded growth; trim to limit when reading
  if (history.length > limit * 2) {
    chatHistories.set(historyKey, history.slice(-limit));
  }
}

/**
 * Get recent context messages from in-memory history (chronological).
 * Excludes the current message itself; with options.afterMessageId (the group
 * cursor) only entries after it (src/lib/group-context.js).
 */
function getInMemoryContext(historyKey, currentMessageId, options = {}) {
  const history = chatHistories.get(historyKey);
  if (!history || history.length === 0) return [];

  const baseChatId = historyKey.includes(':') ? historyKey.split(':')[0] : historyKey;
  const limit = getGroupHistoryLimit(baseChatId);
  return selectContextWindow(history, currentMessageId, limit, options);
}

/**
 * Pin the root message to the first position in thread context.
 * If root was trimmed by the context limit, fetch it from the full history.
 */
function pinRootMessage(context, rootId, historyKey) {
  if (!rootId || !context) return context;
  const result = [...context];
  const rootIdx = result.findIndex(m => m.message_id === rootId);
  if (rootIdx > 0) {
    // Root exists but not first — move it
    const [root] = result.splice(rootIdx, 1);
    result.unshift(root);
  } else if (rootIdx === -1) {
    // Root was trimmed by limit — try to recover from full history
    const fullHistory = chatHistories.get(historyKey);
    if (fullHistory) {
      const rootEntry = fullHistory.find(m => m.message_id === rootId);
      if (rootEntry) {
        result.unshift(rootEntry);
      }
    }
  }
  return result;
}

/**
 * Get context with lazy load fallback.
 * If in-memory history is empty (e.g. after restart), fetch from API once.
 * @param {string} containerId - chat_id or thread_id
 * @param {string} currentMessageId - current message to exclude
 * @param {'chat'|'thread'} containerType - container type for API fallback
 */
const _lazyLoadedContainers = new Set();

// Preload group member names into cache (avoids cross-tenant API errors)
const _preloadedGroups = new Set();
async function preloadGroupMembers(chatId) {
  if (_preloadedGroups.has(chatId)) return;
  _preloadedGroups.add(chatId);
  try {
    const result = await listChatMembers(chatId);
    if (result.success && result.members) {
      const now = Date.now();
      let count = 0;
      for (const member of result.members) {
        if (member.memberId && member.name && !userCacheMemory.has(member.memberId)) {
          userCacheMemory.set(member.memberId, { name: member.name, expireAt: now + SENDER_NAME_TTL });
          _userCacheDirty = true;
          count++;
        }
      }
      console.log(`[feishu] Preloaded ${count} member names for group ${chatId}`);
    }
  } catch (err) {
    console.log(`[feishu] Failed to preload group members for ${chatId}: ${err.message}`);
  }
}

async function getContextWithFallback(containerId, currentMessageId, containerType = 'chat', historyKey = containerId, historyLimit = null, options = {}) {
  if (_lazyLoadedContainers.has(historyKey)) {
    return getInMemoryContext(historyKey, currentMessageId, options);
  }

  // First access after restart — try to fetch from API
  try {
    const limit = historyLimit || (containerType === 'thread'
      ? (config.message?.context_messages || DEFAULT_HISTORY_LIMIT)
      : getGroupHistoryLimit(containerId));
    const result = await listMessages(containerId, limit, 'desc', null, null, containerType);
    if (result.success) {
      _lazyLoadedContainers.add(historyKey);
      if (result.messages.length > 0) {
        // Sort by createTime to ensure chronological order
        // (reverse of desc is usually correct, but thread root may be returned out of order)
        const msgs = result.messages.sort((a, b) => new Date(a.createTime) - new Date(b.createTime));
        for (const msg of msgs) {
          const userName = await resolveUserName(msg.sender);
          // Parse post messages (raw JSON) into readable text
          let text = msg.content;
          if (msg.type === 'post' && typeof text === 'string') {
            try {
              const parsed = JSON.parse(text);
              const content = parsed.content || [];
              ({ text } = extractPostText(content, msg.id));
            } catch { /* use raw content */ }
          }
          // Resolve @_user_N mentions in lazy-loaded messages
          if (msg.mentions && msg.mentions.length > 0) {
            text = resolveMentions(text, msg.mentions);
          }
          recordHistoryEntry(historyKey, {
            timestamp: msg.createTime,
            message_id: msg.id,
            user_id: msg.sender,
            user_name: userName,
            text
          });
        }
        console.log(`[feishu] Lazy-loaded ${msgs.length} messages for ${containerType} ${historyKey}`);
      }
      return getInMemoryContext(historyKey, currentMessageId, options);
    }
  } catch (err) {
    console.log(`[feishu] Lazy-load failed for ${containerType} ${historyKey}: ${err.message}`);
  }
  return getInMemoryContext(historyKey, currentMessageId, options);
}

// Resolve user_id (or open_id fallback) to name (with TTL-based in-memory cache)
async function resolveUserName(userId, openId) {
  const id = userId || openId;
  if (!id) return 'unknown';

  // Recognize bot's own messages (exact open_id or app_id match)
  const { openId: botOpenId, appId: botAppId, appName: botAppName } = botIdentity;
  if (botOpenId && id === botOpenId) return botAppName || 'bot';
  if (botAppId && id === botAppId) return botAppName || 'bot';

  const now = Date.now();
  const cached = userCacheMemory.get(id);
  if (cached && cached.expireAt > now) {
    return cached.name;
  }

  try {
    const result = await getUserInfo(id);
    if (result.success && result.user?.name) {
      userCacheMemory.set(id, { name: result.user.name, expireAt: now + SENDER_NAME_TTL });
      _userCacheDirty = true;
      return result.user.name;
    }
    // Check for permission error in the result
    if (!result.success && result.code === 99991672) {
      handlePermissionError({ code: result.code, message: result.message || '' });
    }
  } catch (err) {
    // Check if this is a permission error
    const permErr = extractPermissionError(err);
    if (permErr) {
      handlePermissionError(permErr);
    } else {
      console.log(`[feishu] Failed to lookup user ${id}: ${err.message}`);
    }
    // If we have an expired cached name, return it as fallback
    if (cached) return cached.name;
  }
  return id;
}

// Decrypt message if encrypt_key is set (webhook mode only)
function decrypt(encrypt, encryptKey) {
  if (!encryptKey) return null;
  const encryptBuffer = Buffer.from(encrypt, 'base64');
  const key = crypto.createHash('sha256').update(encryptKey).digest();
  const iv = encryptBuffer.slice(0, 16);
  const encrypted = encryptBuffer.slice(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  let decrypted = decipher.update(encrypted, undefined, 'utf8');
  decrypted += decipher.final('utf8');
  return JSON.parse(decrypted);
}

// Log message (mentions resolved to real names for readable context)
// Also records to in-memory chat history for fast context building.
async function logMessage(chatType, chatId, userId, openId, text, messageId, timestamp, mentions, threadId = null) {
  const userName = await resolveUserName(userId, openId);
  const resolvedText = resolveMentions(text, mentions);
  const logEntry = {
    timestamp: timestamp || new Date().toISOString(),
    message_id: messageId,
    user_id: userId,
    open_id: openId,
    user_name: userName,
    text: resolvedText
  };
  const logLine = JSON.stringify(logEntry) + '\n';

  // File log for audit — per thread when applicable
  const logId = chatType === 'p2p' ? userId : chatId;
  const safeLogId = String(logId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeThreadId = threadId ? String(threadId).replace(/[^a-zA-Z0-9_-]/g, '_') : null;
  const logFileName = safeThreadId ? `${safeLogId}_t_${safeThreadId}.log` : `${safeLogId}.log`;
  const logFile = path.resolve(LOGS_DIR, logFileName);
  if (!logFile.startsWith(path.resolve(LOGS_DIR) + path.sep)) {
    console.error(`[feishu] Log path escapes LOGS_DIR: ${logFile}`);
    return;
  }
  try {
    fs.appendFileSync(logFile, logLine);
  } catch (err) {
    console.error(`[feishu] Failed to write log: ${err.message}`);
  }

  // In-memory history for context (group chats and threads)
  // Thread messages go to thread history only (context isolation)
  if (threadId) {
    recordHistoryEntry(getHistoryKey(chatId, threadId), logEntry);
  } else if (chatType === 'group') {
    recordHistoryEntry(chatId, logEntry);
  }

  console.log(`[feishu] Logged: [${userName}] ${(resolvedText || '').substring(0, 30)}...`);
}

// Get group context messages (with API fallback after restart): only what
// came after the last group message Core confirmed (the cursor).
async function getGroupContext(chatId, currentMessageId) {
  return getContextWithFallback(chatId, currentMessageId, 'chat', chatId, null, {
    afterMessageId: groupCursors[chatId] || null
  });
}

// Move the group cursor to a message Core confirmed. Called only through
// markCursorDelivered (after delivery), never before sending.
function updateCursor(chatId, messageId) {
  if (isBehindCursor(chatHistories.get(chatId), groupCursors[chatId], messageId)) {
    // An older @mention confirmed after a newer one: keep the newer cursor.
    console.log(`[feishu] Cursor for ${chatId} already past ${messageId}, not moving it back`);
    return;
  }
  groupCursors[chatId] = messageId;
  if (!saveCursors(groupCursors)) {
    console.log(`[feishu] Failed to persist cursor for ${chatId}`);
  }
}

// ============================================================
// Group policy helpers (references OpenClaw policy.ts patterns)
// ============================================================

/**
 * Resolve per-group config from the groups map.
 * @param {string} chatId
 * @returns {object|undefined} Group config or undefined
 */
function resolveGroupConfig(chatId) {
  const groups = config.groups || {};
  return groups[chatId];
}

function hasExplicitGroupConfig(chatId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  if (resolveGroupConfig(normalizedChatId)) return true;
  return [...(config.allowed_groups || []), ...(config.smart_groups || [])]
    .some(group => String(group.chat_id) === normalizedChatId);
}

/**
 * Smart mode must be explicitly configured for the chat. Legacy smart_groups
 * remains supported so existing deployments do not silently stop
 * receiving their operational group traffic after the upgrade.
 */
function isSmartGroup(chatId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  const groupConfig = resolveGroupConfig(normalizedChatId);
  if (groupConfig?.mode === 'smart' || groupConfig?.requireMention === false) return true;
  return (config.smart_groups || []).some(group => String(group.chat_id) === normalizedChatId);
}

/**
 * Check if a group is allowed based on groupPolicy and config.
 * Also handles backward compat with legacy allowed_groups/smart_groups.
 */
function isGroupAllowed(chatId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  const groupPolicy = config.groupPolicy || 'allowlist';

  if (groupPolicy === 'disabled') return false;
  if (groupPolicy === 'open') return true;

  // allowlist mode: check groups map
  const groupConfig = resolveGroupConfig(normalizedChatId);
  if (groupConfig) return true;

  // Backward compat: check legacy arrays if groups map doesn't have this chat
  const legacyAllowed = (config.allowed_groups || []).some(g => String(g.chat_id) === normalizedChatId);
  const legacySmart = (config.smart_groups || []).some(g => String(g.chat_id) === normalizedChatId);
  if (legacyAllowed || legacySmart) return true;

  return false;
}

/**
 * Check if a sender is allowed in a specific group.
 * If the group has an allowFrom list, check it; otherwise allow all.
 */
function isSenderAllowedInGroup(chatId, senderUserId, senderOpenId) {
  const groupConfig = resolveGroupConfig(chatId);
  if (!groupConfig?.allowFrom || groupConfig.allowFrom.length === 0) {
    return true; // No per-group sender restriction
  }
  const allowed = groupConfig.allowFrom.map(s => String(s).toLowerCase());
  const normalizedSenderUserId = senderUserId === undefined || senderUserId === null ? '' : String(senderUserId).toLowerCase();
  const normalizedSenderOpenId = senderOpenId === undefined || senderOpenId === null ? '' : String(senderOpenId).toLowerCase();
  if (allowed.includes('*')) return true;
  if (normalizedSenderUserId && allowed.includes(normalizedSenderUserId)) return true;
  if (normalizedSenderOpenId && allowed.includes(normalizedSenderOpenId)) return true;
  return false;
}

/**
 * Get the history limit for a specific group.
 */
function getGroupHistoryLimit(chatId) {
  const groupConfig = resolveGroupConfig(chatId);
  return groupConfig?.historyLimit || config.message?.context_messages || DEFAULT_HISTORY_LIMIT;
}

/**
 * Get display name for a group.
 */
function getGroupName(chatId) {
  const groupConfig = resolveGroupConfig(chatId);
  if (groupConfig?.name) return groupConfig.name;
  const legacyAllowed = (config.allowed_groups || []).find(g => String(g.chat_id) === String(chatId));
  if (legacyAllowed?.name) return legacyAllowed.name;
  const legacySmart = (config.smart_groups || []).find(g => String(g.chat_id) === String(chatId));
  if (legacySmart?.name) return legacySmart.name;
  return String(chatId || 'unknown');
}

/**
 * Resolve @_user_N placeholders in message text to real names.
 * Feishu replaces @mentions with @_user_1, @_user_2, etc. in the raw text.
 * The mentions array contains the mapping: { key: "@_user_1", name: "Name", id: { ... } }
 */
function resolveMentions(
  text,
  mentions,
  {
    stripBot = false,
    botOpenId: botOpenIdValue = botOpenId,
    botAppId: botAppIdValue = botAppId,
  } = {},
) {
  if (!text || !mentions || !Array.isArray(mentions) || mentions.length === 0) return text;

  let resolved = text;
  for (const m of mentions) {
    if (!m.key) continue;
    const mentionIds = [m.id?.open_id, m.id?.app_id].filter(Boolean).map(String);
    const botIds = [botOpenIdValue, botAppIdValue].filter(Boolean).map(String);
    const isBotMention = botIds.some(id => mentionIds.includes(id));
    if (stripBot && isBotMention) {
      resolved = resolved.replace(new RegExp(m.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*', 'g'), '');
    } else if (m.name) {
      resolved = resolved.replace(m.key, `@${m.name}`);
    }
  }
  return resolved.trim();
}

/**
 * Send a message to the agent via C4 (src/lib/c4.js). c4-receive gets
 * FEISHU_INTERNAL_SECRET in its environment, as before.
 */
function parseC4Response(stdout) {
  if (!stdout) return null;
  const lines = stdout.trim().split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch {
      // Keep looking for an earlier structured line.
    }
  }
  return null;
}

const RESPONSE_STREAM_TIMEOUT_SWEEP_INTERVAL_MS = 30_000;
let conversationResponseStream = null;

function getConversationResponseStream() {
  if (!conversationResponseStream) {
    conversationResponseStream = createConversationResponseStream({
      client: getClient(),
      processDisplay: getStreamProcessDisplay(config),
      queuedTimeoutMs: getResponseStreamQueuedTimeoutMs(config),
      mainTimeoutMs: getResponseStreamMainTimeoutMs(config),
      taskQueuedTimeoutMs: getResponseStreamTaskQueuedTimeoutMs(config),
      taskMainTimeoutMs: getResponseStreamTaskMainTimeoutMs(config),
      // Issue #57: message.useMarkdownCard=false must steer BOTH delivery paths
      // (runtime streaming and c4-send) to plain text. The getter reads the
      // hot-reloaded config at each open so the admin toggle takes effect
      // without a process restart on the streaming path.
      preferPlainPlaceholder: () => config.message?.useMarkdownCard === false,
    });
  }
  return conversationResponseStream;
}

const conversationResponseTimeoutSweep = setInterval(() => {
  const stream = getConversationResponseStream();
  stream.sweepExpired().then(async result => {
    await persistTimeoutPresenceCompletions({
      requestIds: result.presenceCompletionRequestIds ?? [],
      activeMessageIds: [...new Set([
        ...typingDoneMarkers.listActiveMessageIds(),
        ...typingDoneMarkers.claim(),
      ])].sort(),
      requestIdForMessage: assistantRequestId,
      mark: messageId => typingDoneMarkers.mark(messageId),
      acknowledge: requestId => stream.acknowledgePresenceCompletion(requestId),
    });
    if (result.expired > 0) {
      console.warn(`[feishu] Expired ${result.expired} stalled response stream(s)`);
    }
  }).catch(error => {
    console.warn(`[feishu] Response stream timeout sweep failed: ${error.message}`);
  });
}, RESPONSE_STREAM_TIMEOUT_SWEEP_INTERVAL_MS);
conversationResponseTimeoutSweep.unref?.();

function assistantRequestId(messageId) {
  const digest = crypto.createHash('sha256').update(String(messageId)).digest('hex').slice(0, 40);
  return `assistant.feishu.${digest}`;
}

function buildAssistantRequest(messageId, { requireIdle } = {}) {
  return Object.freeze({
    requestId: assistantRequestId(messageId),
    sourceId: String(messageId),
    ...(requireIdle === undefined ? {} : { requireIdle }),
  });
}

async function openConversationResponse({ chatId, chatType, messageId, rootId, parentId, threadId, request, initialPhase, streamKind }) {
  const responseRequest = request || buildAssistantRequest(messageId);
  if (!replyRefactorV1Enabled) {
    // Legacy mode has no card completion path (the projection port is wired only
    // inside the refactor composition), so opening a placeholder here would
    // strand the user on a permanent "receiving…" card (issue #54). Return the
    // request untouched so assistantResponse requestId matching keeps working;
    // replies go out through the legacy text path.
    console.log(`[feishu] Conversation response card skipped (legacy mode), requestId=${responseRequest.requestId}`);
    return responseRequest;
  }
  try {
    await getConversationResponseStream().open({
      requestId: responseRequest.requestId,
      target: {
        chatId,
        chatType,
        replyToMessageId: chatType === 'group'
          ? (parentId || rootId || messageId)
          : (threadId ? (parentId || rootId || messageId || null) : (messageId || null)),
        replyInThread: chatType === 'p2p' && Boolean(threadId),
      },
      ...(initialPhase ? { initialPhase } : {}),
      ...(streamKind ? { streamKind } : {}),
    });
    return responseRequest;
  } catch (error) {
    console.warn(`[feishu] Failed to open immediate response card: ${error.message}`);
    return null;
  }
}

function requiresAssistantResponse({ assistantRequest, workIntakeEnvelope, response }) {
  if (!assistantRequest) return false;
  if (!workIntakeEnvelope) return true;
  return !['create_task', 'confirm'].includes(response?.workIntake?.decision);
}

function failConversationResponse(request) {
  if (!request || !replyRefactorV1Enabled) return Promise.resolve(false);
  return getConversationResponseStream()
    .fail({ requestId: request.requestId, retryable: true })
    .then(result => result.handled)
    .catch(error => {
      console.warn(`[feishu] Failed to close response card after C4 rejection: ${error.message}`);
      return false;
    });
}

function responseProjectionEvent(event, operationId) {
  const payload = event.type === 'OutputDelta' && typeof event.payload?.delta !== 'string'
    ? { ...event.payload, delta: String(event.payload?.text ?? '') }
    : event.payload;
  return {
    schemaVersion: 1,
    eventId: `${operationId}:${event.sequence}`,
    requestId: event.requestId,
    sequence: event.sequence,
    type: event.type,
    occurredAt: new Date().toISOString(),
    payload,
  };
}

function createConversationResponseProjectionPort() {
  const stream = getConversationResponseStream();

  // Decode the originating message id from the presentation route so the
  // typing reaction on the user's own message can be settled when the reply
  // reaches a terminal state (the legacy 2s typing-drain is disabled under
  // the refactor composition).
  function sourceMessageIdFromTargetRef(targetRef) {
    try {
      const match = String(targetRef || '').match(/^feishu-(?:route|source):v1:([A-Za-z0-9_-]+)$/);
      if (!match) return null;
      const route = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
      return route?.messageId ? String(route.messageId) : null;
    } catch {
      return null;
    }
  }

  async function apply(operation, outcome) {
    const snapshot = replyComposition?.inspect(operation.requestId);
    if (!snapshot?.handle) {
      const error = new Error('reply presentation handle is unavailable');
      error.code = 'PRESENTATION_NOT_FOUND';
      throw error;
    }
    let cardId = operation.cardId;
    if (operation.kind === 'open') {
      const opened = await stream.open({
        requestId: operation.requestId,
        target: resolveFeishuRouteTarget(snapshot.handle.route.targetRef),
      });
      cardId = opened.messageId;
      console.log(`[feishu] Response card opened requestId=${operation.requestId} cardId=${cardId}`);
    }
    const events = operation.events
      .filter(event => !['FallbackRequested', 'RunCancelled'].includes(event.type))
      .map(event => responseProjectionEvent(event, operation.operationId));
    if (events.length > 0) {
      const projected = await stream.apply({ requestId: operation.requestId, events });
      // Terminal types come from the actually-projected events: RunCancelled is
      // filtered out above and never reaches the card, so it must not be logged
      // as a projected terminal.
      const terminalTypes = events.map(event => event.type).filter(type => TERMINAL_RUN_EVENTS.has(type));
      console.log(`[feishu] Response card projection requestId=${operation.requestId} events=${events.length} handled=${projected?.handled === true}${terminalTypes.length ? ` terminal=${terminalTypes.join(',')}` : ''}`);
      if (projected?.handled !== true) {
        return {
          outcome: 'rejected',
          errorCode: projected?.reason || 'CARD_PROJECTION_REJECTED',
          retryable: true,
        };
      }
      if (terminalTypes.length) {
        const sourceMessageId = sourceMessageIdFromTargetRef(snapshot.handle.route?.targetRef);
        if (sourceMessageId) {
          // The refactor composition adds the typing reaction via its own
          // presence ledger, not the legacy typing store, so settle the legacy
          // marker AND clear any Typing reaction the bot has on the message
          // directly by id — this also recovers an orphaned reaction.
          await settleTypingIndicator(sourceMessageId).catch(error => {
            console.warn(`[feishu] Failed to settle typing indicator for ${sourceMessageId}: ${error.message}`);
          });
          const cleared = await clearTypingReactions(sourceMessageId).catch(error => {
            console.warn(`[feishu] Failed to clear typing reactions for ${sourceMessageId}: ${error.message}`);
            return { removed: 0 };
          });
          if (cleared?.removed > 0) {
            console.log(`[feishu] Cleared ${cleared.removed} typing reaction(s) for ${sourceMessageId}`);
          }
        }
      }
    }
    return { outcome, cardId };
  }

  return Object.freeze({
    apply(operation) { return apply(operation, 'platform_accepted'); },
    reconcile(operation) { return apply(operation, 'reconciled'); },
  });
}

function createReplyReactionPort() {
  return Object.freeze({
    async add(effect) {
      const result = await addReaction(effect.sourceMessageId, TYPING_EMOJI);
      return result.success && result.reactionId
        ? { outcome: 'platform_accepted', reactionId: result.reactionId }
        : { outcome: 'unknown', message: result.message };
    },
    async remove(effect) {
      const result = await removeReaction(effect.sourceMessageId, effect.reactionId);
      return result.success
        ? { outcome: 'platform_accepted' }
        : { outcome: 'unknown', message: result.message };
    },
    async reconcile(effect) {
      let response;
      try {
        response = await getClient().im.messageReaction.list({
          path: { message_id: effect.sourceMessageId },
          params: { reaction_type: TYPING_EMOJI, page_size: 50 },
        });
      } catch (error) {
        return { outcome: 'unknown', message: error.message };
      }
      if (response?.code !== 0 || !Array.isArray(response.data?.items)) {
        return { outcome: 'unknown', message: response?.msg };
      }
      const owned = response.data.items.find((item) => {
        if (effect.reactionId && item.reaction_id === effect.reactionId) return true;
        const operatorId = item.operator?.operator_id;
        return item.operator?.operator_type === 'app'
          && [botAppId, botOpenId].filter(Boolean).includes(operatorId);
      });
      if (effect.operation === 'add') {
        return owned?.reaction_id
          ? { outcome: 'reconciled', reactionId: owned.reaction_id }
          : { outcome: 'not_found' };
      }
      return owned ? { outcome: 'rejected' } : { outcome: 'not_found' };
    },
  });
}

async function authorizeReplyRefactorMessage(rawEvent) {
  const data = rawEvent?.event ?? rawEvent;
  const message = data?.message;
  const sender = data?.sender;
  if (!message || !sender) return false;
  const senderId = sender.sender_id?.open_id
    || sender.sender_id?.app_id
    || sender.sender_id?.user_id
    || '';
  if (senderId && [botAppId, botOpenId, config.app_id, config.bot_open_id]
    .filter(Boolean)
    .some(value => String(value) === String(senderId))) return false;
  const senderUserId = sender.sender_id?.user_id;
  const senderOpenId = sender.sender_id?.open_id;
  const chatType = message.chat_type;
  if (chatType === 'p2p') {
    return isDmAllowed(senderUserId, senderOpenId, sender);
  }
  if (!['group', 'topic_group'].includes(chatType)) return false;
  const mentioned = hasExactBotMention(message.mentions, { botOpenId, botAppId });
  const activation = decideGroupActivation({
    chatType: 'group',
    mentionedBot: mentioned,
    smartMode: isSmartGroup(message.chat_id),
  });
  if (!activation.process) return false;
  const senderIsOwner = isOwner(senderUserId, senderOpenId);
  const groupPolicy = config.groupPolicy || 'allowlist';
  const groupConfigured = hasExplicitGroupConfig(message.chat_id);
  const groupAllowed = isGroupAllowed(message.chat_id);
  const senderAllowedByGroup = isSenderAllowedInGroup(
    message.chat_id,
    senderUserId,
    senderOpenId,
  );
  const memberAccess = groupPolicy !== 'disabled'
    && groupAllowed
    && !groupConfigured
    && !senderIsOwner
    ? await authorizeConfiguredMemberAccess(senderUserId, senderOpenId, sender)
    : null;
  return decideGroupAccess({
    groupPolicy,
    groupAllowed,
    groupConfigured,
    senderIsOwner,
    senderAllowedByGroup,
    memberAccessAllowed: memberAccess,
    explicitActivation: mentioned,
  }).allowed;
}

/**
 * A Smart-group message accepted without an explicit mention is evaluated but
 * must stay invisible until a substantive answer exists: it carries the shared
 * Smart policy prompt and registers a silent-disposition marker so the C4
 * response hook suppresses [SKIP] answers and failures with zero outbound.
 */
function isPassiveSmartRefactorMessage(target, command) {
  if (target.chatType !== 'group') return false;
  if (normalizedCommandMentionsBot(command, { botOpenId, botAppId })) return false;
  return isSmartGroup(target.chatId);
}

async function acceptReplyRefactorMessage(command, acceptance) {
  const target = resolveFeishuRouteTarget(command.source.targetRef);
  const smartPassive = isPassiveSmartRefactorMessage(target, command);
  const assistantRequest = buildAssistantRequest(command.source.messageId, { requireIdle: false });
  if (smartPassive) {
    smartSilentMarkers?.mark(assistantRequest.requestId, {
      messageId: command.source.messageId,
      chatId: target.chatId,
    });
  }
  const endpoint = buildEndpoint(target.chatId, {
    chatType: target.chatType,
    messageId: command.source.messageId,
    parentId: target.replyToMessageId,
  });
  const response = await sendToC4(
    'feishu',
    endpoint,
    smartPassive ? `${buildSmartModePrompt()}${command.content.text}` : command.content.text,
    null,
    { assistantRequest },
  );
  const requestId = response?.assistantResponse?.requestId || assistantRequest.requestId;
  return Object.freeze({
    schemaVersion: 1,
    type: 'MessageAccepted',
    requestId,
    traceId: command.traceId,
    conversationLaneKey: acceptance.conversationLaneKey,
    laneSequence: acceptance.laneSequence,
    orderingMode: 'acceptance',
    sourceOrder: acceptance.sourceOrder ?? null,
  });
}

/**
 * Presentation policy for the refactor composition: Smart-group traffic without
 * an explicit mention stays presentation-free at acceptance so no typing
 * reaction or card state can leak before the Smart decision is known.
 */
function shouldPresentReplyRefactorMessage(rawEvent, normalized) {
  try {
    const target = resolveFeishuRouteTarget(normalized.message.reply.targetRef);
    return !isPassiveSmartRefactorMessage(target, normalized.message);
  } catch {
    return true;
  }
}

function initializeReplyRefactorComposition(creds) {
  const stream = getConversationResponseStream();
  const delivery = createConversationResponseFinalReplyCompatibility({
    stream,
    resolveTarget: resolveFeishuRouteTarget,
  });
  smartSilentMarkers = openSmartSilentMarkerStore({
    directory: path.join(DATA_DIR, 'smart-silent'),
  });
  try {
    smartSilentMarkers.prune();
  } catch (error) {
    console.warn(`[feishu] Smart silent marker prune failed: ${error.message}`);
  }
  const coreIntake = createCoreMessageIntakeAdapter({ accept: acceptReplyRefactorMessage });
  return openFeishuReplyComposition({
    inboundDbPath: path.join(DATA_DIR, 'inbound-events.db'),
    presentationDbPath: path.join(DATA_DIR, 'reply-presentation.db'),
    accountRef: creds.app_id,
    coreIntake,
    authorize: authorizeReplyRefactorMessage,
    present: shouldPresentReplyRefactorMessage,
    reactionPort: createReplyReactionPort(),
    cardPort: createConversationResponseProjectionPort(),
    delivery,
    workerId: `zylos-feishu:${process.pid}`,
    concurrency: 4,
    leaseMs: 300_000,
    maxAttempts: 5,
    pollIntervalMs: 10,
    baseRetryDelayMs: 2_000,
    maxRetryDelayMs: 60_000,
  });
}

/**
 * Send message to Claude via C4 (with 1 retry on unexpected failure).
 * Explicit task intents atomically carry their normalized envelope.
 */
async function sendToC4(
  source,
  endpoint,
  content,
  onReject,
  { taskEnvelope, workIntakeEnvelope, assistantRequest, priority, onSuccess, silentStatus = false } = {},
) {
  if (!content) {
    throw new TypeError('sendToC4 content must be non-empty');
  }
  const childEnv = { ...process.env, FEISHU_INTERNAL_SECRET: INTERNAL_SECRET };
  const args = buildC4ReceiveArgs({
    receiverPath: C4_RECEIVE,
    source,
    endpoint,
    content,
    priority,
    taskEnvelope,
    assistantRequest,
    workIntakeEnvelope,
  });
  const supportsSessionGroup = c4ReceiveSupportsOption('--session-group');
  if (supportsSessionGroup) {
    const group = sessionGroupFromEndpoint(endpoint);
    if (group) args.splice(args.indexOf('--content'), 0, '--session-group', group);
  }
  if (silentStatus === true) {
    if (!c4ReceiveSupportsOption('--silent-status')) {
      console.error('[feishu] C4 does not support --silent-status; silent message not forwarded');
      return null;
    }
    args.splice(args.indexOf('--content'), 0, '--silent-status');
  }

  const runOnce = () => new Promise((resolve, reject) => {
    execFile('node', args, { encoding: 'utf8', timeout: 35000, env: childEnv }, (error, stdout) => {
      if (!error) {
        resolve({ stdout, response: parseC4Response(stdout) });
        return;
      }
      const response = parseC4Response(error.stdout || stdout);
      const failure = new Error(response?.error?.message || error.message || 'C4 receive failed');
      failure.code = response?.error?.code || 'C4_TRANSPORT_FAILED';
      failure.retryable = isRetryableC4Failure(response);
      failure.persisted = response?.error?.persisted;
      failure.response = response;
      reject(failure);
    });
  });

  let delivered;
  try {
    delivered = await runOnce();
  } catch (firstError) {
    if (Array.isArray(firstError.persisted) && firstError.persisted.length > 0) {
      console.warn(`[feishu] Core stored the message before rejecting (${firstError.code}); not resending`);
      if (onReject) await onReject(null);
      return firstError.response || { ok: false, stored: true };
    }
    if (!firstError.retryable) {
      console.warn(`[feishu] C4 rejected (${firstError.code}): ${firstError.message}`);
      if (onReject) await onReject(firstError.message);
      throw firstError;
    }
    console.warn(`[feishu] C4 send failed, retrying in 2s: ${firstError.message}`);
    await new Promise(resolve => setTimeout(resolve, 2000));
    try {
      delivered = await runOnce();
    } catch (retryError) {
      if (Array.isArray(retryError.persisted) && retryError.persisted.length > 0) {
        console.warn(`[feishu] Core stored the message after retry (${retryError.code}); not resending`);
        if (onReject) await onReject(null);
        return retryError.response || { ok: false, stored: true };
      }
      console.error(`[feishu] C4 send failed after retry (${retryError.code}): ${retryError.message}`);
      if (onReject) await onReject(retryError.message);
      throw retryError;
    }
  }

  const response = delivered.response;
  if (
    requiresAssistantResponse({ assistantRequest, workIntakeEnvelope, response })
    && response?.assistantResponse?.requestId !== assistantRequest.requestId
  ) {
    const failure = new Error('assistant response stream was not accepted');
    failure.code = 'ASSISTANT_RESPONSE_NOT_ACCEPTED';
    failure.retryable = true;
    if (onReject) await onReject(failure.message);
    throw failure;
  }
  if (onSuccess) await onSuccess(response);
  console.log(`[feishu] Sent to C4: ${content.substring(0, 50)}...`);
  return response;
}

function executeC4Receive(args) {
  return new Promise((resolve, reject) => {
    execFile('node', args, {
      encoding: 'utf8',
      timeout: 35000,
      env: { ...process.env, FEISHU_INTERNAL_SECRET: INTERNAL_SECRET },
    }, (error, stdout) => {
      const response = parseC4Response(error?.stdout || stdout);
      if (!error && response?.ok !== false) {
        resolve(response || { ok: true });
        return;
      }
      const failure = new Error(response?.error?.message || error?.message || 'C4 receive failed');
      failure.code = response?.error?.code || 'C4_RECEIVE_FAILED';
      reject(failure);
    });
  });
}

function verifyTaskActionContext(token) {
  if (!taskActionContextSigner) {
    throw new Error('signed task actions are not configured');
  }
  return taskActionContextSigner.verify(token);
}

function executeTaskAction(taskAction) {
  const args = buildZylosTaskCommandArgs(taskAction);
  const zylosCli = resolveZylosCli({ env: process.env });
  return new Promise((resolve, reject) => {
    execFile(zylosCli, args, {
      encoding: 'utf8',
      timeout: 35000,
      env: process.env,
    }, (error, stdout) => {
      if (!error) {
        resolve(parseC4Response(stdout) || { ok: true });
        return;
      }
      const response = parseC4Response(error.stdout || stdout);
      const message = response?.error?.message || error.message;
      const failure = new Error(message);
      failure.code = response?.error?.code || 'TASK_ACTION_TRANSPORT_FAILED';
      failure.retryable = isRetryableC4Failure(response);
      reject(failure);
    });
  });
}

let taskCardActionRuntime = null;
let workIntakeConfirmationRuntime = null;
let workIntakeConfirmationCardRenderer = null;
let workIntakeResultHandler = null;
let workIntakeConfigurationWarningEmitted = false;

function getWorkIntakeConfirmationCardRenderer() {
  if (!workIntakeConfirmationContextSigner) {
    throw new Error('signed WorkIntake confirmations are not configured');
  }
  if (!workIntakeConfirmationCardRenderer) {
    workIntakeConfirmationCardRenderer = createWorkIntakeConfirmationCardRenderer({
      issueContext: (claims) => workIntakeConfirmationContextSigner.issue(claims),
      clock: Date.now,
      contextTtlMs: config.workIntake?.confirmationTtlMs ?? 15 * 60 * 1000,
    });
  }
  return workIntakeConfirmationCardRenderer;
}

async function executeWorkIntakeConfirmation(route) {
  if (!workIntakeConfirmationCapabilityIssuer) {
    throw new Error('Core WorkIntake confirmation capabilities are not configured');
  }
  const capability = workIntakeConfirmationCapabilityIssuer.issue({
    sourceKey: route.confirmationRequest.sourceKey,
    action: route.confirmationRequest.action,
    actorId: route.confirmationRequest.actorId,
    expiresAt: route.claims.expiresAt,
    nonce: `${route.claims.messageId}:${route.action}:${route.actorId}`,
  });
  const args = buildC4ReceiveArgs({
    receiverPath: C4_RECEIVE,
    source: route.claims.channel,
    endpoint: route.claims.endpoint,
    content: '[Feishu WorkIntake confirmation]',
    workIntakeConfirmation: { ...route.confirmationRequest, capability },
  });
  const result = await executeC4Receive(args);
  if (
    route.action === 'edit'
    && result?.workIntakeConfirmation?.effectStatus === 'pending'
  ) {
    const effectKey = result.workIntakeConfirmation.effectKey;
    if (typeof effectKey !== 'string' || effectKey === '') {
      throw new Error('Core returned no WorkIntake edit effect key');
    }
    const [chatId, ...metadata] = route.claims.endpoint.split('|');
    const chatType = metadata.find((part) => part.startsWith('type:'))?.slice(5);
    const prompt = '请重新发送修改后的交办；新消息会使用新的 message_id 重新判断。';
    const deliveryUuid = `zwi_${crypto.createHash('sha256')
      .update(effectKey)
      .digest('hex')
      .slice(0, 40)}`;
    const editDelivery = await (chatType === 'p2p'
      ? sendMessage(chatId, prompt, 'chat_id', 'text', { uuid: deliveryUuid })
      : replyToMessage(route.claims.messageId, prompt, 'text', { uuid: deliveryUuid }));
    if (!editDelivery?.success) {
      throw new Error(editDelivery?.message || 'WorkIntake edit guidance delivery failed');
    }
    const effectCapability = workIntakeConfirmationCapabilityIssuer.issue({
      sourceKey: route.confirmationRequest.sourceKey,
      action: 'edit',
      actorId: route.confirmationRequest.actorId,
      expiresAt: route.claims.expiresAt,
      nonce: `effect:${crypto.createHash('sha256').update(effectKey).digest('hex')}`,
    });
    const effectArgs = buildC4ReceiveArgs({
      receiverPath: C4_RECEIVE,
      source: route.claims.channel,
      endpoint: route.claims.endpoint,
      content: '[Feishu WorkIntake confirmation effect]',
      workIntakeConfirmationEffect: {
        sourceKey: route.confirmationRequest.sourceKey,
        action: 'edit',
        actorId: route.confirmationRequest.actorId,
        effectKey,
        capability: effectCapability,
      },
    });
    await executeC4Receive(effectArgs);
  }
  return result;
}

function getWorkIntakeConfirmationRuntime() {
  if (!workIntakeConfirmationContextSigner || !workIntakeConfirmationCapabilityIssuer) {
    throw new Error('signed WorkIntake confirmations are not configured');
  }
  if (!workIntakeConfirmationRuntime) {
    workIntakeConfirmationRuntime = createWorkIntakeConfirmationRuntime({
      verifyContext: (token) => workIntakeConfirmationContextSigner.verify(token),
      executeDecision: executeWorkIntakeConfirmation,
    });
  }
  return workIntakeConfirmationRuntime;
}

function getTaskCardActionRuntime() {
  if (!taskActionContextSigner) {
    throw new Error('signed task actions are not configured');
  }
  if (!taskCardActionRuntime) {
    taskCardActionRuntime = createTaskCardActionRuntime({
      verifyTaskActionContext,
      executeTaskAction,
    });
  }
  return taskCardActionRuntime;
}

async function handleTaskCardAction(event) {
  if (isWorkIntakeConfirmationAction(event)) {
    return getWorkIntakeConfirmationRuntime().handle(event);
  }
  return getTaskCardActionRuntime().handle(event);
}

const configuredCardActionHandler = createCardActionHandler({
  appId: process.env.FEISHU_APP_ID,
  getSettings: () => getConfig().card_actions,
  logger: createRedactingLogger(),
});
const baseTaskCardEventHandler = createTaskCardEventHandlers({
  handleTaskCardAction,
  onError(error) {
    console.error(`[feishu] Task card action rejected: ${error.message}`);
  },
})['card.action.trigger'];
// Generic SMS/OTP code cards (value.kind = sms_code): handled on the bot's own
// connection, code written to a local 0600 file for the sms-code skill. Other cards fall through unchanged.
const SMS_CODE_DEFAULT_DIR = path.join(process.env.HOME, 'zylos', 'sms-code', 'inbox');
// Expired codes and markers are swept at start and every minute; unclaimed codes are removed on exit.
startSmsCodeSweeper({ getSettings: () => getConfig().sms_code, defaultDropDir: SMS_CODE_DEFAULT_DIR });
const smsCodeCardHandler = createSmsCodeCardHandler({
  getSettings: () => getConfig().sms_code,
  defaultDropDir: SMS_CODE_DEFAULT_DIR,
  notify: async ({ req, purpose, chatId, messageId }) => {
    if (!chatId) return;
    const label = purpose ? `（${purpose}）` : '';
    await sendToC4('feishu', buildEndpoint(chatId, { messageId }),
      `[收码] 请求 ${req}${label} 的验证码已提交。用 sms-code take --req ${req} 取码，聊天里不要复述验证码。`);
  },
  logger: createRedactingLogger(),
});
const taskCardEventHandlers = {
  'card.action.trigger': async (event) => {
    const sms = await smsCodeCardHandler(event);
    if (sms) return sms;
    const result = await configuredCardActionHandler(event);
    if (result?.toast) return result;
    return baseTaskCardEventHandler(event);
  },
};

let taskV2StatusEventIngestor = null;
function openTaskV2StatusInbox() {
  return createTaskV2StatusInbox({
    directory: path.join(DATA_DIR, 'task-v2-status-inbox'),
  });
}

function handleTaskV2StatusEvent(event) {
  if (!taskV2Enabled) throw new Error('Task v2 capability is disabled');
  if (!taskV2StatusEventIngestor) {
    taskV2StatusEventIngestor = createTaskV2StatusEventIngestor({
      appId: process.env.FEISHU_APP_ID,
      inbox: openTaskV2StatusInbox(),
    });
  }
  return taskV2StatusEventIngestor.handle(event);
}

const taskV2EventHandlers = createTaskV2EventHandlerEntries({
  enabled: taskV2Enabled,
  async handle(data) {
    try {
      const result = handleTaskV2StatusEvent(data);
      console.log('[feishu] Task v2 status event: ' + result.status);
    } catch (err) {
      console.error('[feishu] Error queuing Task v2 status event: ' + err.message);
      throw err;
    }
  },
});

function parseAuthorizedTaskMessage(message, text, actorId) {
  return parseExplicitTaskMessage({
    messageType: message.message_type,
    text,
    messageId: message.message_id,
    actorId,
  }, {
    verifyTaskActionContext,
  });
}

async function handleAuthorizedTaskInput({
  message,
  text,
  actorId,
  chatType,
  chatId,
  senderUserId,
  senderOpenId,
  messageId,
  timestamp,
  mentions,
  threadId,
  rootId,
  parentId,
  deliveryAttempt = 1,
}) {
  let route;
  try {
    route = parseAuthorizedTaskMessage(message, text, actorId);
  } catch (error) {
    console.warn(`[feishu] Explicit task input rejected: ${error.message}`);
    sendThreadAwareMessage(
      chatId,
      'Task input rejected. Check the explicit command and signed context.',
      { chatType, rootId, parentId, messageId },
    ).catch(e => console.error('[feishu] task input reject reply failed:', e.message));
    return { handled: true, route: null };
  }

  if (route?.kind !== 'task-action') {
    return { handled: false, route };
  }

  await logMessage(
    chatType,
    chatId,
    senderUserId,
    senderOpenId,
    `[signed task action: ${route.command.type}]`,
    messageId,
    timestamp,
    mentions,
    threadId,
  );
  await addTypingIndicator(messageId);
  let settled = false;
  try {
    await executeTaskAction(route);
    console.log(`[feishu] Applied ${route.command.type} to ${route.command.taskId}`);
    settled = true;
  } catch (error) {
    console.error(`[feishu] Task action failed: ${error.message}`);
    const failure = decideTaskActionFailure({
      retryable: error.retryable !== false,
      attempt: deliveryAttempt,
      maxAttempts: LEGACY_INBOUND_MAX_ATTEMPTS,
    });
    const replyUuid = `zta_${crypto.createHash('sha256')
      .update(`${messageId}:${error.code || 'TASK_ACTION_FAILED'}:${failure.phase}`)
      .digest('hex')
      .slice(0, 40)}`;
    const delivered = await sendThreadAwareMessage(
      chatId,
      failure.message,
      { chatType, rootId, parentId, messageId, uuid: replyUuid },
    );
    if (!delivered) {
      // The final inbox attempt is terminal even when Feishu is unavailable;
      // do not leave an immortal reaction after the row is dead-lettered.
      if (failure.atAttemptLimit) settled = true;
      const deliveryError = new Error('task action status notice was not delivered');
      deliveryError.code = 'TASK_ACTION_NOTICE_DELIVERY_FAILED';
      deliveryError.retryable = !failure.atAttemptLimit;
      throw deliveryError;
    }
    if (failure.retryTask) throw error;
    settled = true;
  } finally {
    if (settled) await settleTypingIndicator(messageId);
  }
  return { handled: true, route };
}

function toIsoTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeWorkIntakeMentions(mentions) {
  if (!Array.isArray(mentions)) return [];
  return mentions.flatMap((mention) => {
    const id = mention.id?.open_id || mention.id?.user_id || mention.id?.app_id || null;
    const name = mention.name || mention.user_name;
    if (!name || !id) return [];
    const isBot = String(id) === String(botOpenId || '')
      || String(id) === String(botAppId || '');
    return [{
      name,
      id,
      candidateIds: [id],
      kind: mention.id?.app_id || isBot ? 'agent' : 'human',
      isBot,
    }];
  });
}

function buildNaturalWorkIntakeEnvelope({
  message,
  text,
  senderId,
  mentionedBot,
  timestamp,
}) {
  if (!config.workIntake?.enabled) return null;
  if (!config.memberAccessPolicy
    || !workIntakeConfirmationContextSigner
    || !workIntakeConfirmationCapabilityIssuer) {
    if (!workIntakeConfigurationWarningEmitted) {
      console.error('[feishu] WorkIntake disabled: memberAccessPolicy, FEISHU_WORK_INTAKE_CONTEXT_SECRET, and C4_WORK_INTAKE_CAPABILITY_SECRET are required');
      workIntakeConfigurationWarningEmitted = true;
    }
    return null;
  }
  const adapter = createFeishuWorkIntakeInboundAdapter({
    // An original platform message is revision one forever. Editing is a new
    // Feishu message with its own message_id; config reloads cannot change the
    // idempotency identity of a replayed event.
    intentRevision: 1,
    timeZone: config.workIntake.timeZone || 'Asia/Shanghai',
  });
  return adapter.toEnvelope({
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type,
    threadId: message.thread_id || null,
    senderId,
    text,
    mentionedBot,
    receivedAt: toIsoTimestamp(timestamp),
    mentions: normalizeWorkIntakeMentions(message.mentions),
  });
}

async function handleWorkIntakeResult(response, {
  inboundEnvelope,
  endpoint,
  messageId,
  chatId,
  chatType,
  rootId,
  parentId,
  threadId,
  assistantRequest,
}) {
  if (!workIntakeResultHandler) {
    workIntakeResultHandler = createWorkIntakeResultHandler({
      sendTaskReceipt: async ({ title, deliveryUuid, context }) => {
        // Open a task status card in the originating conversation. Its phase
        // advances as Core emits task lifecycle events (TaskCreated →
        // TaskStarted → SubmittedForReview → Accepted), and the completion is
        // delivered as a new message so the chat re-notifies. Plain-text mode
        // keeps the original plain receipt (the stream placeholder carries it,
        // and the terminal still arrives as a new plain message); every other
        // unavailable-card condition falls back to the legacy plain receipt.
        const receiptText = `已登记任务：${title}`;
        const plainMode = config.message?.useMarkdownCard === false;
        const opened = replyRefactorV1Enabled && context.assistantRequest
          ? await openConversationResponse({
            chatId: context.chatId,
            chatType: context.chatType,
            messageId: context.messageId,
            rootId: context.rootId,
            parentId: context.parentId,
            threadId: context.threadId,
            request: context.assistantRequest,
            streamKind: 'task',
            ...(plainMode
              ? { initialPhase: receiptText }
              : { initialPhase: '📋 马上创建飞书任务…' }),
          })
          : null;
        if (opened) return { success: true };
        const delivered = await sendThreadAwareMessage(
          context.chatId,
          receiptText,
          {
            chatType: context.chatType,
            rootId: context.rootId,
            parentId: context.parentId,
            messageId: context.messageId,
            uuid: deliveryUuid,
          },
        );
        return { success: delivered };
      },
      startAssistantResponse: async ({ requestId, context }) => {
        if (context.assistantRequest?.requestId !== requestId) {
          return { success: false, message: 'assistant request mismatch' };
        }
        const opened = await openConversationResponse({
          chatId: context.chatId,
          chatType: context.chatType,
          messageId: context.messageId,
          rootId: context.rootId,
          parentId: context.parentId,
          threadId: context.threadId,
          request: context.assistantRequest,
        });
        return opened
          ? { success: true, requestId }
          : { success: false, message: 'assistant response card unavailable' };
      },
      sendConfirmationCard: ({ confirmation, deliveryKey, deliveryUuid, context }) => (
        workIntakeConfirmationDelivery.send({
          deliveryKey,
          deliveryUuid,
          target: context.chatType === 'p2p'
            ? { kind: 'chat', id: context.chatId }
            : { kind: 'reply', id: context.messageId },
          confirmation,
        })
      ),
    });
  }
  return workIntakeResultHandler.handle(response, {
    inboundEnvelope,
    endpoint,
    messageId,
    chatId,
    chatType,
    rootId,
    parentId,
    threadId,
    assistantRequest,
  });
}

/**
 * Fetch content of a quoted/replied message (best-effort).
 * Returns { sender, text } with resolved sender name.
 */
async function fetchQuotedMessage(messageId) {
  try {
    const { getClient } = await import('./lib/client.js');
    const client = getClient();
    const res = await client.im.message.get({
      path: { message_id: messageId },
      params: MESSAGE_GET_PARAMS,
    });
    if (res.code === 0 && res.data?.items?.[0]) {
      const msg = res.data.items[0];
      const senderName = await resolveUserName(null, msg.sender?.id);
      return { sender: senderName, text: parseMessageItemText(msg, messageId) };
    }
  } catch (err) {
    console.log(`[feishu] Failed to fetch quoted message ${messageId}: ${err.message}`);
  }
  return null;
}

/**
 * Fetch a merge_forward message's items via `im.message.get`.
 * Returns the raw items array (wrapper + children). THROWS on a failed call —
 * see itemsFromResponse: a failure must not degrade into "no child messages".
 */
async function fetchMessageItems(messageId) {
  const { getClient } = await import('./lib/client.js');
  const client = getClient();
  const res = await client.im.message.get({
    path: { message_id: messageId },
    params: MESSAGE_GET_PARAMS,
  });
  return itemsFromResponse(res, messageId);
}

/**
 * Fetch and render a merge_forward (合并转发 /「聊天记录」) message's content.
 *
 * The inbound event carries no content for these — Feishu fixes it to the
 * literal string `Merged and Forwarded Message` (「接收消息内容」§合并转发) — so
 * the child messages must be read back with `im.message.get`. The tree
 * assembly (including the undocumented nested-forward case) lives in
 * lib/merge-forward.js so it can be unit-tested without the network.
 */
async function fetchMergeForwardContent(messageId) {
  try {
    return await renderMergeForward({
      items: await fetchMessageItems(messageId),
      rootId: messageId,
      // Resource markers inside a forward must cite the id of the forward
      // message the bot received, not the child's own id — with the child id
      // Feishu rejects the download (400「图片与消息不匹配」); the outer id
      // downloads the same key. renderMergeForward threads that id down through
      // every nesting level.
      parseItemText: (item, outerId) =>
        parseMessageItemText(item, item.message_id, { resourceMessageId: outerId }),
      resolveSenderName: (item) => resolveUserName(null, item.sender?.id),
      fetchItems: fetchMessageItems,
      log: (msg) => console.log(`[feishu] ${msg}`),
    });
  } catch (err) {
    console.log(`[feishu] Failed to fetch merge_forward content ${messageId}: ${err.message}`);
    return '[merge_forward message, failed to fetch content]';
  }
}

/**
 * Resolve a merge_forward's deferred remote fetch. Call only after the message
 * has passed its DM/group access gate — see extractMessageContent's
 * 'merge_forward' case for why the fetch is deferred that far.
 */
async function resolveMergeForwardText(extracted) {
  if (!extracted.deferredMergeForwardId) return extracted.text;
  return fetchMergeForwardContent(extracted.deferredMergeForwardId);
}

/**
 * Format message for C4
 */
function escapeXml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&apos;')
    .replace(/"/g, '&quot;');
}

function formatMessage(
  chatType,
  userName,
  text,
  contextMessages = [],
  mediaPath = null,
  { quotedContent, threadContext, threadRootId, groupName, smartHint } = {}
) {
  const prefix = chatType === 'p2p'
    ? '[Feishu DM]'
    : `[Feishu GROUP:${escapeXml(groupName || 'unknown')}]`;
  const safeUserName = escapeXml(userName);
  const safeText = escapeXml(text);
  let parts = [`${prefix} ${safeUserName} said: `];

  if (threadContext && threadContext.length > 0) {
    const lines = [];
    for (const m of threadContext) {
      const line = `[${escapeXml(m.user_name || m.user_id)}]: ${escapeXml(m.text)}`;
      if (threadRootId && m.message_id === threadRootId) {
        lines.push(`<thread-root>\n${line}\n</thread-root>`);
      } else {
        lines.push(line);
      }
    }
    parts.push(`<thread-context>\n${lines.join('\n')}\n</thread-context>\n\n`);
  } else if (contextMessages.length > 0) {
    const contextLines = contextMessages.map(m => `[${escapeXml(m.user_name || m.user_id)}]: ${escapeXml(m.text)}`).join('\n');
    parts.push(`<group-context>\n${contextLines}\n</group-context>\n\n`);
  }

  // Include quoted message content if replying to a specific message
  // Skip for thread messages (threadContext present) — context is already provided
  if (quotedContent && !threadContext) {
    const sender = escapeXml(quotedContent.sender || 'unknown');
    const quoted = escapeXml(quotedContent.text || '');
    parts.push(`<replying-to>\n[${sender}]: ${quoted}\n</replying-to>\n\n`);
  }

  if (smartHint) {
    parts.push(buildSmartModePrompt());
  }

  parts.push(`<current-message>\n${safeText}\n</current-message>`);

  let message = parts.join('');

  if (mediaPath) {
    message += ` ---- file: ${escapeXml(mediaPath)}`;
  }

  return message;
}

function buildSafeDownloadPath(downloadDir, prefix, fileName) {
  const safeName = path.basename(fileName || 'file').replace(/[^a-zA-Z0-9_.-]/g, '_') || 'file';
  const filePath = path.join(downloadDir, `${prefix}-${safeName}`);
  const resolvedDir = path.resolve(downloadDir);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(resolvedDir + path.sep)) {
    throw new Error('Path traversal blocked');
  }
  return filePath;
}

// Extract content from Feishu message
// Returns imageKeys as array (all images from post messages, or single image)
async function extractMessageContent(message) {
  const msgType = message.message_type;
  let content;
  try {
    content = JSON.parse(message.content || '{}');
  } catch {
    console.error(`[feishu] Failed to parse message content: ${String(message.content).slice(0, 100)}`);
    content = {};
  }

  switch (msgType) {
    case 'text':
      return { text: content.text || '', imageKeys: [], fileKey: null, fileName: null };
    case 'post': {
      if (content.content) {
        const { text, imageKeys } = extractPostText(content.content, message.message_id);
        const fullText = content.title ? `[${content.title}] ${text}` : text;
        return { text: fullText, imageKeys, fileKey: null, fileName: null };
      }
      return { text: '', imageKeys: [], fileKey: null, fileName: null };
    }
    case 'image':
      return { text: '', imageKeys: content.image_key ? [content.image_key] : [], fileKey: null, fileName: null };
    case 'file':
      return { text: '', imageKeys: [], fileKey: content.file_key, fileName: content.file_name || 'unknown' };
    case 'audio':
      return { text: `[audio, file_key: ${content.file_key || 'unknown'}, msg_id: ${message.message_id}]`, imageKeys: [], fileKey: null, fileName: null };
    case 'media':
      return { text: `[media: ${content.file_name || 'video'}, file_key: ${content.file_key || 'unknown'}, msg_id: ${message.message_id}]`, imageKeys: [], fileKey: null, fileName: null };
    case 'sticker':
      return { text: `[sticker, file_key: ${content.file_key || 'unknown'}]`, imageKeys: [], fileKey: null, fileName: null };
    case 'interactive': {
      // The event body may contain only Feishu's rendered/placeholder card.
      // Read the original card after the access gate has passed, requesting
      // user_card_content so Schema 2.0 markdown is retained.
      let card;
      try {
        // Reuse the configured SDK client so this follows the app's selected
        // Feishu/Lark domain and proxy instead of forcing the raw HTTP default.
        card = await getInteractiveCardContent(message.message_id, { client: getClient() });
      } catch (error) {
        console.error(`[feishu] interactive card read-back failed: ${error.message}`);
        card = { success: false };
      }
      if (!card.success) {
        return {
          text: '[interactive card - content fetch failed]',
          imageKeys: [],
          fileKey: null,
          fileName: null,
        };
      }
      return {
        text: extractInteractiveText(card.content),
        imageKeys: extractInteractiveImageKeys(card.content),
        fileKey: null,
        fileName: null,
      };
    }
    case 'merge_forward':
      // Deliberately no remote fetch here. The caller resolves
      // deferredMergeForwardId via resolveMergeForwardText() only after the
      // relevant gate has passed.
      return { text: null, imageKeys: [], fileKey: null, fileName: null, deferredMergeForwardId: message.message_id };
    default:
      return { text: `[${msgType} message]`, imageKeys: [], fileKey: null, fileName: null };
  }
}

// Check if user is owner
function isOwner(userId, openId) {
  const ownerIds = trustedOwnerIds(config.owner);
  return [userId, openId]
    .filter((id) => id !== undefined && id !== null)
    .some((id) => ownerIds.includes(String(id)));
}

function appendMemberAccessAudit(entry) {
  const line = `${JSON.stringify(entry)}\n`;
  fs.appendFileSync(ACCESS_AUDIT_PATH, line, { encoding: 'utf8', mode: 0o600 });
  console.log(`[feishu] member access ${entry.reasonCode} actor=${entry.actorId} allowed=${entry.allowed}`);
}

async function authorizeConfiguredMemberAccess(userId, openId, sender) {
  const configuredPolicy = config.memberAccessPolicy;
  if (!configuredPolicy) return null;
  let departmentIds = [];
  if (configuredPolicy.mode === 'departments') {
    const profile = await getUserInfo(openId || userId);
    if (profile.success) departmentIds = profile.user?.departmentIds || [];
  }
  try {
    const policy = createMemberAccessPolicy({
      policy: {
        mode: configuredPolicy.mode,
        tenantKey: configuredPolicy.tenantKey || '',
        memberIds: configuredPolicy.memberIds || [],
        departmentIds: configuredPolicy.departmentIds || [],
      },
      ownerIds: trustedOwnerIds(config.owner),
      audit: appendMemberAccessAudit,
      clock: () => new Date().toISOString(),
    });
    return policy.authorize({
      openId: openId || null,
      userId: userId || null,
      tenantKey: sender?.tenant_key || null,
      isTenantMember: sender?.sender_type === 'user' && Boolean(sender?.tenant_key),
      departmentIds,
    }).allowed;
  } catch (error) {
    console.error(`[feishu] member access denied because policy/audit failed: ${error.message}`);
    return false;
  }
}

// Check DM access. The optional F2 member policy supersedes legacy dmPolicy
// and records one durable audit row for every decision.
async function isDmAllowed(userId, openId, sender) {
  const memberAccess = await authorizeConfiguredMemberAccess(userId, openId, sender);
  if (memberAccess !== null) return memberAccess;
  return decideLegacyDmAccess({
    ownerBound: Boolean(config.owner?.bound),
    ownerMatched: isOwner(userId, openId),
    policy: config.dmPolicy || 'owner',
    allowFrom: Array.isArray(config.dmAllowFrom) ? config.dmAllowFrom : [],
    userId: normalizeOptionalIdentityId(userId),
    openId: normalizeOptionalIdentityId(openId),
  }).allowed;
}

// Reply-to (threaded/quoted) sends only make sense in group chats and p2p topic
// threads. In a p2p DM outside a thread they silently drop (Feishu returns code:0
// but the reply is not surfaced in the main view), so this must be chat-type- and
// thread-aware — hence chatType (and threadId when present) are passed.
// Delegates the target decision to chooseReplyTarget (via sendThreadAware) so it
// stays consistent with the outbound send routing.
async function sendThreadAwareMessage(chatId, text, { chatType, rootId, parentId, messageId, threadId, uuid } = {}) {
  return sendThreadAware(
    { chatId, text, chatType, rootId, parentId, messageId, threadId, uuid },
    { replyToMessage, sendMessage },
  );
}

/**
 * Handle im.message.receive_v1 event.
 * Shared by both websocket and webhook modes.
 *
 * @param {object} data - { message, sender } from the event
 */
async function handleMessage(data, metadata = {}) {
  const message = data.message;
  const sender = data.sender;
  const mentions = message.mentions;

  const senderId = sender.sender_id?.open_id || sender.sender_id?.app_id || sender.sender_id?.user_id || '';
  if (senderId && (
    String(senderId) === String(botIdentity.appId || '') ||
    String(senderId) === String(botIdentity.openId || '') ||
    String(senderId) === String(config.app_id || '') ||
    String(senderId) === String(config.bot_open_id || '')
  )) return;

  const senderUserId = sender.sender_id?.user_id;
  const senderOpenId = sender.sender_id?.open_id;
  const chatId = message.chat_id;
  const messageId = message.message_id;
  const chatType = message.chat_type;
  const rootId = message.root_id || null;
  const parentId = message.parent_id || null;
  const threadId = message.thread_id || null;
  const upperMessageId = message.upper_message_id || null;

  // DEBUG: log threading fields for analysis
  console.log(`[feishu] DEBUG threading: msg=${messageId} root=${rootId} parent=${parentId} thread=${threadId} upper=${upperMessageId}`);

  // The durable inbox owns retries for the same row. Its first attempt still
  // participates in cross-path dedupe; later attempts must not be mistaken for
  // already completed work by the process Map or shared claim store.
  const inboxRetry = Number.isInteger(metadata.attempt) && metadata.attempt > 1;
  if (!inboxRetry && isDuplicate(messageId)) return;
  await botIdentity.ensureForMessage();
  botOpenId = botIdentity.openId || botOpenId;
  botAppId = botIdentity.appId || botAppId;
  botAppName = botIdentity.appName || botAppName;

  // Mention-only is the safe default. Explicit smart groups retain the legacy
  // no-mention conversation path, while task protocols stay mention-gated.
  const mentionedAtIngress = chatType === 'group' && hasExactBotMention(mentions, {
    botOpenId,
    botAppId,
  });
  const groupActivation = decideGroupActivation({
    chatType,
    mentionedBot: mentionedAtIngress,
    smartMode: chatType === 'group' && isSmartGroup(chatId),
  });
  if (!groupActivation.process) {
    console.log(`[feishu] Group message ${messageId} ignored: bot not mentioned`);
    return;
  }

  // Complete authorization before parsing or logging untrusted content. Owner
  // privilege comes only from an explicit trusted binding, and group access is
  // the intersection of group, member, and per-sender policies.
  let senderIsOwnerAtIngress = false;
  if (chatType === 'p2p' && !(await isDmAllowed(senderUserId, senderOpenId, sender))) {
    console.log(`[feishu] Private message from non-allowed user ${senderUserId} (dmPolicy=${config.dmPolicy || 'owner'}), rejecting`);
    sendMessage(chatId, "Sorry, I'm not available for private messages. Please ask my owner to grant you access.").catch(() => {});
    return;
  }
  if (chatType === 'group') {
    senderIsOwnerAtIngress = isOwner(senderUserId, senderOpenId);
    const groupPolicy = config.groupPolicy || 'allowlist';
    const groupConfigured = hasExplicitGroupConfig(chatId);
    const groupAllowed = isGroupAllowed(chatId);
    const senderAllowedByGroup = isSenderAllowedInGroup(chatId, senderUserId, senderOpenId);
    const memberAccess = groupPolicy !== 'disabled'
      && groupAllowed
      && !groupConfigured
      && !senderIsOwnerAtIngress
      ? await authorizeConfiguredMemberAccess(senderUserId, senderOpenId, sender)
      : null;
    const access = decideGroupAccess({
      groupPolicy,
      groupAllowed,
      groupConfigured,
      senderIsOwner: senderIsOwnerAtIngress,
      senderAllowedByGroup,
      memberAccessAllowed: memberAccess,
      explicitActivation: mentionedAtIngress,
    });
    if (!access.allowed) {
      console.log(`[feishu] Group access denied reason=${access.reasonCode} sender=${senderUserId} chat=${chatId}`);
      if (access.notifySender) {
        const rejection = access.reasonCode === 'ACCESS_GROUP_DISABLED'
          ? 'Sorry, group chat is currently disabled.'
          : access.reasonCode === 'ACCESS_GROUP_NOT_ALLOWED'
            ? "Sorry, I'm not available in this group."
            : "Sorry, you don't have permission to interact with me in this group.";
        replyToMessage(messageId, rejection).catch(() => {});
      }
      return;
    }
  }

  const extracted = await extractMessageContent(message);
  // Issue #53: the runtime admission queue sorts by priority (1 highest, 3
  // default). Owner DMs must not wait behind high-volume bot traffic, so they
  // enter at priority 2; everyone else keeps the default. Group paths are
  // intentionally untouched.
  const dmPriority = chatType === 'p2p' && isOwner(senderUserId, senderOpenId) ? 2 : undefined;
  let { text } = extracted;
  const { imageKeys, fileKey, fileName } = extracted;
  const explicitTaskText = resolveMentions(text, mentions, {
    stripBot: true,
    botOpenId,
  });
  const hasExplicitTaskProtocol = isExplicitTaskProtocolMessage({
    messageType: message.message_type,
    text: explicitTaskText,
  });
  const messagePreview = extracted.deferredMergeForwardId
    ? '[merge_forward, pending access check]'
    : hasExplicitTaskProtocol
      ? '[explicit task protocol]'
      : ((text || '').substring(0, 50) || '[media]');
  console.log(`[feishu] ${chatType} message from ${senderUserId}: ${messagePreview}...`);

  // Build log text with file/image metadata
  let logText = text;
  for (const imgKey of imageKeys) {
    const imageInfo = `[image, image_key: ${imgKey}, msg_id: ${messageId}]`;
    logText = logText ? `${logText}\n${imageInfo}` : imageInfo;
  }
  if (fileKey) {
    const fileInfo = `[file: ${fileName}, file_key: ${fileKey}, msg_id: ${messageId}]`;
    logText = logText ? `${logText}\n${fileInfo}` : fileInfo;
  }
  if (hasExplicitTaskProtocol) {
    logText = '[explicit task protocol]';
  }

  // Build structured endpoint with routing metadata
  const endpoint = buildEndpoint(chatId, { chatType, rootId, parentId, messageId, threadId });
  // Remember DM vs group so a bare chat id (proactive send) maps to its
  // session group without an API call (scripts/session-group.js).
  recordChatType(chatId, chatType);

  // quotedContent is fetched lazily after routing eligibility checks
  let quotedContent = null;
  // Thread context for topic messages
  let threadContext = null;

  // Private chat handling
  if (chatType === 'p2p') {
    let assistantRequest = null;
    if (extracted.deferredMergeForwardId) {
      text = await resolveMergeForwardText(extracted);
      logText = text;
    }

    const taskInput = groupActivation.allowTaskIntake
      ? await handleAuthorizedTaskInput({
        message,
        text: explicitTaskText,
        actorId: senderOpenId || senderUserId,
        chatType,
        chatId,
        senderUserId,
        senderOpenId,
        messageId,
        timestamp: data._timestamp || null,
        mentions,
        threadId,
        rootId,
        parentId,
        deliveryAttempt: metadata.attempt ?? 1,
      })
      : { handled: false, route: null };
    if (taskInput.handled) return;
    const taskRoute = taskInput.route;

    if (taskRoute?.kind === 'task-intent') {
      logText = `[task intent] ${taskRoute.taskEnvelope.task.title}`;
    }

    await logMessage(chatType, chatId, senderUserId, senderOpenId, logText, messageId, data._timestamp || null, mentions, threadId);

    // The response card itself is the acknowledgement for ordinary Agent chat.
    if (!assistantRequest) await addTypingIndicator(messageId);

    // Fetch context: thread context for topic messages, quoted content for replies
    if (threadId) {
      const threadHistoryKey = getHistoryKey(chatId, threadId);
      const threadHistoryLimit = config.message?.context_messages || DEFAULT_HISTORY_LIMIT;
      threadContext = await getContextWithFallback(threadId, messageId, 'thread', threadHistoryKey, threadHistoryLimit);
      // Pin root message first in thread context
      if (threadContext && rootId) {
        threadContext = pinRootMessage(threadContext, rootId, threadHistoryKey);
      }
    } else if (parentId) {
      quotedContent = await fetchQuotedMessage(parentId);
    }

    const senderName = await resolveUserName(senderUserId, senderOpenId);
    const cleanText = resolveMentions(text, mentions);
    const threadRootId = threadId ? rootId : null;
    const rejectReply = async () => {
      let presented = false;
      if (assistantRequest) {
        presented = await failConversationResponse(assistantRequest);
      }
      if (!presented) {
        const conversationId = `${chatId}:${threadId || rootId || parentId || 'chat'}`;
        const requestId = assistantRequest?.requestId || messageId;
        try {
          presented = await sendDeduplicatedFailureNotice({
            deduper: failureNoticeDeduper,
            requestId,
            conversationId,
            send: uuid => sendThreadAwareMessage(
              chatId,
              '处理未完成，请稍后重试。',
              { chatType, rootId, parentId, messageId, uuid },
            ),
          });
        } catch (error) {
          console.error('[feishu] reject reply failed:', error.message);
        }
      }
      await settleTypingIndicator(messageId);
    };

    // Handle images (lazy download: only when message is being sent to C4)
    if (imageKeys.length > 0) {
      assistantRequest = await openConversationResponse({ chatId, chatType, messageId, rootId, parentId, threadId });
      const mediaPaths = [];
      for (const imgKey of imageKeys) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const localPath = path.join(MEDIA_DIR, `feishu-${timestamp}-${imgKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(-8)}.png`);
        const result = await downloadImage(messageId, imgKey, localPath);
        if (result.success) {
          mediaPaths.push(localPath);
        }
      }
      if (mediaPaths.length > 0) {
        const mediaLabel = mediaPaths.length === 1 ? '[image]' : `[${mediaPaths.length} images]`;
        const msg = formatMessage('p2p', senderName, `${mediaLabel}${cleanText ? ' ' + cleanText : ''}`, [], mediaPaths[0], { quotedContent, threadContext, threadRootId });
        await sendToC4('feishu', endpoint, msg, rejectReply, { assistantRequest: assistantRequest || undefined, priority: dmPriority });
      } else {
        const msg = formatMessage('p2p', senderName, '[image download failed]', [], null, { quotedContent, threadContext, threadRootId });
        await sendToC4('feishu', endpoint, msg, rejectReply, { assistantRequest: assistantRequest || undefined, priority: dmPriority });
      }
      return;
    }

    if (fileKey) {
      assistantRequest = await openConversationResponse({ chatId, chatType, messageId, rootId, parentId, threadId });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      let localPath = null;
      try {
        localPath = buildSafeDownloadPath(MEDIA_DIR, `feishu-${timestamp}`, fileName);
      } catch (err) {
        console.warn(`[feishu] Blocked unsafe file path: ${err.message}`);
      }
      const result = localPath ? await downloadFile(messageId, fileKey, localPath) : { success: false };
      if (result.success && localPath) {
        const msg = formatMessage('p2p', senderName, `[file: ${fileName}]`, [], localPath, { quotedContent, threadContext, threadRootId });
        await sendToC4('feishu', endpoint, msg, rejectReply, { assistantRequest: assistantRequest || undefined, priority: dmPriority });
      } else {
        const msg = formatMessage('p2p', senderName, `[file download failed: ${fileName}]`, [], null, { quotedContent, threadContext, threadRootId });
        await sendToC4('feishu', endpoint, msg, rejectReply, { assistantRequest: assistantRequest || undefined, priority: dmPriority });
      }
      return;
    }

    const msg = formatMessage('p2p', senderName, cleanText, [], null, { quotedContent, threadContext, threadRootId });
    const workIntakeEnvelope = taskRoute?.kind === 'task-intent'
      ? null
      : buildNaturalWorkIntakeEnvelope({
        message,
        text: cleanText,
        senderId: senderOpenId || senderUserId,
        mentionedBot: false,
        timestamp: data._timestamp || null,
      });
    if (workIntakeEnvelope) {
      assistantRequest = buildAssistantRequest(messageId);
    } else if (taskRoute?.kind !== 'task-intent') {
      assistantRequest = await openConversationResponse({ chatId, chatType, messageId, rootId, parentId, threadId });
    }
    await sendToC4('feishu', endpoint, msg, rejectReply, {
      taskEnvelope: taskRoute?.kind === 'task-intent'
        ? taskRoute.taskEnvelope
        : undefined,
      workIntakeEnvelope: workIntakeEnvelope || undefined,
      assistantRequest: assistantRequest || undefined,
      priority: dmPriority,
      onSuccess: workIntakeEnvelope
        ? async (response) => {
          const result = await handleWorkIntakeResult(response, {
            inboundEnvelope: workIntakeEnvelope,
            endpoint,
            messageId,
            chatId,
            chatType,
            rootId,
            parentId,
            threadId,
            assistantRequest,
          });
          if (['create_task', 'confirm'].includes(response?.workIntake?.decision)) {
            await settleTypingIndicator(messageId);
          }
          return result;
        }
        : taskRoute?.kind === 'task-intent'
          ? async () => { await settleTypingIndicator(messageId); }
          : undefined,
    });
    return;
  }

  // Group chat handling
  if (chatType === 'group') {
    const mentioned = mentionedAtIngress;
    const senderIsOwner = senderIsOwnerAtIngress;

    let assistantRequest = null;
    if (extracted.deferredMergeForwardId) {
      text = await resolveMergeForwardText(extracted);
      logText = text;
    }

    // Group access was already composed at ingress. Explicit groups own their
    // sender policy; passive Smart traffic remains task-intake gated here.

    const taskInput = groupActivation.allowTaskIntake
      ? await handleAuthorizedTaskInput({
        message,
        text: explicitTaskText,
        actorId: senderOpenId || senderUserId,
        chatType,
        chatId,
        senderUserId,
        senderOpenId,
        messageId,
        timestamp: data._timestamp || null,
        mentions,
        threadId,
        rootId,
        parentId,
        deliveryAttempt: metadata.attempt ?? 1,
      })
      : { handled: false, route: null };
    if (taskInput.handled) return;
    const taskRoute = taskInput.route;

    if (taskRoute?.kind === 'task-intent') {
      logText = `[task intent] ${taskRoute.taskEnvelope.task.title}`;
    }

    await logMessage(chatType, chatId, senderUserId, senderOpenId, logText, messageId, data._timestamp || null, mentions, threadId);

    console.log(groupActivation.smartMode
      ? `[feishu] Smart-group message accepted without @mention in ${chatId}`
      : `[feishu] Bot @mentioned in group ${chatId}`);
    await preloadGroupMembers(chatId);
    const contextMessages = await getGroupContext(chatId, messageId);
    // The cursor moves only once Core confirms delivery (sent, or stored then
    // rejected). TRY_LATER / MAYBE_LOST, a throw below, or a crash before Core
    // answers leave it where it was, so the next @mention still carries this
    // message as context.
    const markCursorDelivered = createCursorMarker(() => updateCursor(chatId, messageId));

    if (!assistantRequest && groupActivation.showImmediateResponse) {
      await addTypingIndicator(messageId);
    }

    // Fetch context: thread context for topic messages, quoted content for replies
    if (threadId) {
      const threadHistoryKey = getHistoryKey(chatId, threadId);
      const threadHistoryLimit = getGroupHistoryLimit(chatId);
      threadContext = await getContextWithFallback(threadId, messageId, 'thread', threadHistoryKey, threadHistoryLimit);
      // Pin root message first in thread context
      if (threadContext && rootId) {
        threadContext = pinRootMessage(threadContext, rootId, threadHistoryKey);
      }
    } else if (parentId) {
      quotedContent = await fetchQuotedMessage(parentId);
    }

    const senderName = await resolveUserName(senderUserId, senderOpenId);
    const cleanText = resolveMentions(text, mentions);
    const threadRootId = threadId ? rootId : null;
    const smartNoMention = groupActivation.smartMode && !mentionedAtIngress;
    const silentGroup = config.c4?.smartNoMentionSilent === true && smartNoMention;
    const groupRejectReply = async (notice) => {
      // Only sendToC4 passes explicit null when Core confirms persistence.
      // Undefined also comes from local media failures and must remain failed.
      if (notice === null) {
        await settleTypingIndicator(messageId);
        markCursorDelivered();
        return;
      }
      if (silentGroup || !groupActivation.showImmediateResponse) return;
      let presented = false;
      if (assistantRequest) {
        presented = await failConversationResponse(assistantRequest);
      }
      if (!presented) {
        const conversationId = `${chatId}:${threadId || rootId || parentId || 'chat'}`;
        const requestId = assistantRequest?.requestId || messageId;
        try {
          presented = await sendDeduplicatedFailureNotice({
            deduper: failureNoticeDeduper,
            requestId,
            conversationId,
            send: uuid => sendThreadAwareMessage(
              chatId,
              '处理未完成，请稍后重试。',
              { chatType, rootId, parentId, messageId, threadId, uuid },
            ),
          });
        } catch (error) {
          console.error('[feishu] reject reply failed:', error.message);
        }
      }
      await settleTypingIndicator(messageId);
    };

    if (smartNoMention) {
      const smartText = cleanText || (imageKeys.length ? '[image]' : fileKey ? `[file: ${fileName}]` : text);
      const msg = formatMessage('group', senderName, smartText, contextMessages, null, {
        quotedContent, threadContext, threadRootId, groupName: getGroupName(chatId), smartHint: true,
      });
      await sendToC4('feishu', endpoint, msg, groupRejectReply, {
        onSuccess: markCursorDelivered,
        silentStatus: silentGroup,
      });
      return;
    }

    // Handle images (lazy download: only for messages being sent to C4)
    if (imageKeys.length > 0) {
      assistantRequest = groupActivation.showImmediateResponse
        ? await openConversationResponse({ chatId, chatType, messageId, rootId, parentId })
        : null;
      const mediaPaths = [];
      for (const imgKey of imageKeys) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const localPath = path.join(MEDIA_DIR, `feishu-group-${timestamp}-${imgKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(-8)}.png`);
        const result = await downloadImage(messageId, imgKey, localPath);
        if (result.success) {
          mediaPaths.push(localPath);
        }
      }
      if (mediaPaths.length > 0) {
        const mediaLabel = mediaPaths.length === 1 ? '[image]' : `[${mediaPaths.length} images]`;
        const msg = formatMessage('group', senderName, `${mediaLabel}${cleanText ? ' ' + cleanText : ''}`, contextMessages, mediaPaths[0], { quotedContent, threadContext, threadRootId, groupName: getGroupName(chatId) });
        await sendToC4('feishu', endpoint, msg, groupRejectReply, { assistantRequest: assistantRequest || undefined, onSuccess: markCursorDelivered });
      } else {
        await groupRejectReply();
      }
      return;
    }

    if (fileKey) {
      assistantRequest = groupActivation.showImmediateResponse
        ? await openConversationResponse({ chatId, chatType, messageId, rootId, parentId })
        : null;
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      let localPath = null;
      try {
        localPath = buildSafeDownloadPath(MEDIA_DIR, `feishu-group-${timestamp}`, fileName);
      } catch (err) {
        console.warn(`[feishu] Blocked unsafe file path: ${err.message}`);
      }
      const result = localPath ? await downloadFile(messageId, fileKey, localPath) : { success: false };
      if (result.success && localPath) {
        const msg = formatMessage('group', senderName, `[file: ${fileName}]${cleanText ? ' ' + cleanText : ''}`, contextMessages, localPath, { quotedContent, threadContext, threadRootId, groupName: getGroupName(chatId) });
        await sendToC4('feishu', endpoint, msg, groupRejectReply, { assistantRequest: assistantRequest || undefined, onSuccess: markCursorDelivered });
      } else {
        await groupRejectReply();
      }
      return;
    }

    const msg = formatMessage('group', senderName, cleanText || text, contextMessages, null, {
      quotedContent,
      threadContext,
      threadRootId,
      groupName: getGroupName(chatId),
      smartHint: groupActivation.smartMode,
    });
    const workIntakeEnvelope = taskRoute?.kind === 'task-intent' || !groupActivation.allowTaskIntake
      ? null
      : buildNaturalWorkIntakeEnvelope({
        message,
        text: cleanText || text,
        senderId: senderOpenId || senderUserId,
        mentionedBot: mentioned,
        timestamp: data._timestamp || null,
      });
    if (workIntakeEnvelope) {
      assistantRequest = buildAssistantRequest(messageId);
    } else if (taskRoute?.kind !== 'task-intent' && groupActivation.showImmediateResponse) {
      assistantRequest = await openConversationResponse({ chatId, chatType, messageId, rootId, parentId });
    }
    await sendToC4('feishu', endpoint, msg, groupRejectReply, {
      taskEnvelope: taskRoute?.kind === 'task-intent'
        ? taskRoute.taskEnvelope
        : undefined,
      workIntakeEnvelope: workIntakeEnvelope || undefined,
      assistantRequest: assistantRequest || undefined,
      onSuccess: workIntakeEnvelope
        ? async (response) => {
          markCursorDelivered();
          const result = await handleWorkIntakeResult(response, {
            inboundEnvelope: workIntakeEnvelope,
            endpoint,
            messageId,
            chatId,
            chatType,
            rootId,
            parentId,
            threadId,
            assistantRequest,
          });
          if (['create_task', 'confirm'].includes(response?.workIntake?.decision)) {
            await settleTypingIndicator(messageId);
          }
          return result;
        }
        : taskRoute?.kind === 'task-intent'
          ? async () => { markCursorDelivered(); await settleTypingIndicator(messageId); }
          : markCursorDelivered,
    });
  }
}

function persistInboundMessage(data, eventId = null) {
  if (!inboundEventInbox) throw new Error('Feishu inbound inbox is not initialized');
  return inboundEventInbox.receive(normalizeInboundMessageEvent(data, eventId));
}

function drainInboundMessages() {
  if (!inboundEventInbox || isShuttingDown) return Promise.resolve(null);
  if (inboundDrainPromise) return inboundDrainPromise;
  inboundDrainPromise = processInboundEventInboxOnce({
    inbox: inboundEventInbox,
    workerId: `zylos-feishu:${process.pid}`,
    // Claim one row at a time so later rows cannot expire inside a shared
    // sequential batch while an earlier C4 call uses its bounded retries.
    leaseMs: 300_000,
    limit: 1,
    baseRetryDelayMs: 2_000,
    maxRetryDelayMs: 60_000,
    handleMessage,
  }).then((summary) => {
    if (summary.claimed > 0) {
      console.log(`[feishu] Inbound inbox claimed=${summary.claimed} committed=${summary.committed} failed=${summary.failed} deadLettered=${summary.deadLettered}`);
    }
    return summary;
  }).finally(() => {
    inboundDrainPromise = null;
  });
  return inboundDrainPromise;
}

async function ingestInboundMessage(data, eventId = null, eventType = 'im.message.receive_v1') {
  if (replyComposition?.enabled) {
    return replyComposition.acceptMessage(data, { eventId, eventType, priority: 2 });
  }
  const received = persistInboundMessage(data, eventId);
  void drainInboundMessages().catch((error) => {
    console.error(`[feishu] Inbound inbox drain failed: ${error.message}`);
  });
  return received;
}

// ============================================================
// Transport: WebSocket mode (Feishu SDK WSClient)
// ============================================================

function startWebSocket(creds) {
  wsClient = new Lark.WSClient({
    appId: creds.app_id,
    appSecret: creds.app_secret,
    domain: Lark.Domain.Feishu,
    loggerLevel: Lark.LoggerLevel.info,
    logger: createRedactingLogger(),
    autoReconnect: true
  });

  console.log('[feishu] Connecting to Feishu via WebSocket...');

  wsClient.start({
    eventDispatcher: new Lark.EventDispatcher({ logger: createRedactingLogger() }).register({
      'im.chat.member.bot.added_v1': async (data) => {
        await handleGroupAutoallow(data, data.event_id || data.header?.event_id || null);
      },
      'im.chat.member.bot.deleted_v1': async (data) => {
        // Leave events are recorded for audit; access cleanup remains manual.
        if (getConfig().groupAutoallow?.enabled !== true) return;
        const body = data?.event || data;
        fs.appendFileSync(path.join(DATA_DIR, 'group-autoallow.jsonl'), `${JSON.stringify({ timestamp: new Date().toISOString(), event_id: data.event_id || data.header?.event_id || null, chat_id: body.chat_id || null, operator_id: body.operator_id?.open_id || null, result: 'bot_removed' })}\n`, { mode: 0o600 });
      },
      'im.message.receive_v1': async (data) => {
        try {
          await ingestInboundMessage(
            data,
            data.event_id || data.header?.event_id || null,
            data.header?.event_type || 'im.message.receive_v1',
          );
        } catch (error) {
          console.error(`[feishu] Inbound message intake failed: ${error.message}`);
          throw error;
        }
      },
      ...taskV2EventHandlers,
      ...taskCardEventHandlers,
      ...taskCommentEventHandlers,
    })
  });
}

// ============================================================
// Transport: Webhook mode (Express HTTP server)
// ============================================================

function startWebhook(creds) {
  const PORT = config.webhook_port || 3458;

  // Dedup is now handled at handleMessage() level (shared by both modes)

  const app = express();
  app.use(express.json());

  app.post('/webhook', async (req, res) => {
    console.log('[feishu] Received webhook request');

    let event = req.body;

    // Handle encrypted events
    if (event.encrypt && config.bot?.encrypt_key) {
      try {
        event = decrypt(event.encrypt, config.bot.encrypt_key);
      } catch (err) {
        console.error('[feishu] Decryption failed:', err.message);
        return res.status(400).json({ error: 'Decryption failed' });
      }
    }

    // Verify token (required for webhook mode)
    const verificationToken = config.bot?.verification_token;
    if (!verificationToken) {
      console.error('[feishu] verification_token not configured — rejecting request. Set bot.verification_token in config.json.');
      return res.status(500).json({ error: 'Server misconfigured: verification_token missing' });
    }
    const eventToken = event.token || event.header?.token;
    if (eventToken !== verificationToken) {
      console.warn(`[feishu] Verification token mismatch, rejecting request`);
      return res.status(403).json({ error: 'Token verification failed' });
    }

    // URL Verification Challenge
    if (event.type === 'url_verification') {
      console.log('[feishu] URL verification challenge received');
      return res.json({ challenge: event.challenge });
    }

    const eventType = event.header?.event_type;
    if (taskV2Enabled && typeof taskV2EventHandlers[eventType] === 'function') {
      try {
        const result = handleTaskV2StatusEvent(event);
        console.log('[feishu] Task v2 status event: ' + result.status);
        return res.status(200).json({ ok: true });
      } catch (error) {
        console.error('[feishu] Task v2 status event failed: ' + error.message);
        return res.status(503).json({ error: 'Task v2 status event unavailable' });
      }
    }
    if (eventType === 'task.task.comment.updated_v1') {
      if (typeof taskCommentEventHandlers[eventType] !== 'function') {
        console.warn('[feishu] Task comment intake is disabled; acknowledging without processing');
        return res.status(200).json({ code: 0, ignored: 'task_comments_disabled' });
      }
      try {
        await taskCommentEventHandlers[eventType](event);
        return res.status(200).json({ code: 0 });
      } catch (error) {
        console.error(`[feishu] Task comment inbox write failed: ${error.message}`);
        return res.status(503).json({ error: 'Task comment intake unavailable' });
      }
    }
    if (eventType === 'im.chat.member.bot.added_v1') {
      try {
        await handleGroupAutoallow(event, event.header?.event_id || null);
        return res.status(200).json({ code: 0 });
      } catch (error) {
        console.error(`[feishu] Group autoallow event failed: ${error.message}`);
        return res.status(503).json({ error: 'Group autoallow unavailable' });
      }
    }
    if (eventType === 'im.chat.member.bot.deleted_v1') {
      if (getConfig().groupAutoallow?.enabled !== true) return res.status(200).json({ code: 0 });
      try {
        const body = event.event || {};
        fs.appendFileSync(path.join(DATA_DIR, 'group-autoallow.jsonl'), `${JSON.stringify({ timestamp: new Date().toISOString(), event_id: event.header?.event_id || null, chat_id: body.chat_id || null, operator_id: body.operator_id?.open_id || null, result: 'bot_removed' })}\n`, { mode: 0o600 });
        return res.status(200).json({ code: 0 });
      } catch { return res.status(503).json({ error: 'Group autoallow ledger unavailable' }); }
    }
    if (eventType === 'im.message.receive_v1') {
      if (!event.event?.message || !event.event?.sender) {
        console.warn('[feishu] Malformed message event: missing event.message or event.sender');
        return res.status(400).json({ error: 'Malformed message event' });
      }
      const data = {
        message: event.event.message,
        sender: event.event.sender,
        _timestamp: event.header.create_time,
      };
      try {
        await ingestInboundMessage(
          data,
          event.header?.event_id || null,
          eventType,
        );
      } catch (error) {
        console.error(`[feishu] Inbound inbox write failed: ${error.message}`);
        return res.status(503).json({ error: 'Inbound message intake unavailable' });
      }
      res.status(200).json({ code: 0 });
      return;
    }
    let callback;
    try {
      callback = await routeVerifiedWebhookEvent(
        event,
        taskCardEventHandlers['card.action.trigger'],
      );
    } catch (error) {
      console.error(`[feishu] Task card callback failed: ${error.message}`);
      return res.status(503).json({ error: 'Task card action unavailable' });
    }

    if (eventType === 'card.action.trigger') {
      if (callback.statusCode === 200) {
        console.log('[feishu] Applied task card action');
      }
      return res.status(callback.statusCode).json(callback.body);
    }

    res.status(callback.statusCode).json(callback.body);
  });

  // Health check
  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'zylos-feishu',
      mode: 'webhook',
      cursors: Object.keys(groupCursors).length,
      botIdentity: botIdentity.status()
    });
  });

  // Internal endpoint: record bot's outgoing messages into in-memory history
  app.post('/internal/record-outgoing', (req, res) => {
    // Validate internal token (process-local secret) to prevent unauthorized injection
    const token = req.headers['x-internal-token'];
    if (!token || token !== INTERNAL_SECRET) {
      return res.status(403).json({ error: 'unauthorized' });
    }
    const { chatId, threadId, text, messageId } = req.body || {};
    if (!text) return res.status(400).json({ error: 'missing text' });
    const entry = {
      timestamp: new Date().toISOString(),
      message_id: messageId || `bot_${Date.now()}`,
      user_id: botIdentity.openId || 'bot',
      user_name: botIdentity.appName || 'bot',
      text
    };
    // Thread messages go to thread only (context isolation)
    if (threadId) {
      recordHistoryEntry(getHistoryKey(chatId, threadId), entry);
    } else if (chatId) {
      recordHistoryEntry(chatId, entry);
    }
    res.json({ ok: true });
  });

  const maxRetries = 5;
  const retryDelayMs = 1000;
  let attempt = 0;

  const listenWithRetry = () => {
    const server = app.listen(PORT, '127.0.0.1', () => {
      webhookServer = server;
      console.log(`[feishu] Webhook server running on 127.0.0.1:${PORT}`);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && attempt < maxRetries) {
        attempt += 1;
        console.warn(`[feishu] Port ${PORT} in use, retrying (${attempt}/${maxRetries})...`);
        try { server.close(); } catch {}
        setTimeout(listenWithRetry, retryDelayMs);
        return;
      }
      console.error(`[feishu] Webhook server failed: ${err.message}`);
      process.exit(1);
    });
  };

  listenWithRetry();
}

// ============================================================
// Startup
// ============================================================

// Graceful shutdown
function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`[feishu] Shutting down...`);

  if (inboundDrainInterval) clearInterval(inboundDrainInterval);
  if (replyMaintenanceInterval) clearInterval(replyMaintenanceInterval);
  clearInterval(conversationResponseTimeoutSweep);
  clearInterval(typingCheckInterval);
  clearInterval(userCachePersistInterval);
  clearInterval(workIntakeConfirmationRetryInterval);
  botIdentity.stop();

  stopWatching();
  persistUserCache();

  for (const [messageId, state] of activeTypingIndicators.entries()) {
    clearTimeout(state.timer);
    activeTypingIndicators.delete(messageId);
  }

  if (wsClient) {
    wsClient.close({ force: false });
  }

  let finalized = false;
  const finalizeExit = () => {
    if (finalized) return;
    finalized = true;
    Promise.allSettled([
      Promise.resolve(inboundDrainPromise),
      replyComposition?.close() ?? Promise.resolve(),
    ]).then((settlements) => {
      for (const settlement of settlements) {
        if (settlement.status === 'rejected') {
          console.error(`[feishu] Inbound drain did not finish cleanly: ${settlement.reason?.message || settlement.reason}`);
        }
      }
      inboundEventInbox?.close();
      inboundEventInbox = null;
      replyComposition = null;
      taskCommentStore?.close();
      taskCommentStore = null;
      process.exit(0);
    });
  };
  if (webhookServer) {
    webhookServer.close(() => finalizeExit());
    setTimeout(finalizeExit, 1000).unref();
  } else {
    finalizeExit();
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Validate credentials
const creds = getCredentials();

if (!creds.app_id || !creds.app_secret) {
  console.error('[feishu] FEISHU_APP_ID and FEISHU_APP_SECRET must be set in ~/zylos/.env');
  process.exit(1);
}

// Fetch bot identity, then start the selected transport
(async () => {
  try {
    await botIdentity.fetchAtStartup();
    botOpenId = botIdentity.openId || botOpenId;
    botAppId = botIdentity.appId || botAppId;
    botAppName = botIdentity.appName || botAppName;
    if (replyRefactorV1Enabled) {
      replyComposition = initializeReplyRefactorComposition(creds);
      console.log('[feishu] Reply refactor v1 composition: enabled');
    } else {
      inboundEventInbox = openInboundEventInbox({
        dbPath: path.join(DATA_DIR, 'inbound-events.db'),
        maxAttempts: LEGACY_INBOUND_MAX_ATTEMPTS,
      });
      console.log('[feishu] Reply refactor v1 composition: legacy rollback path');
    }
    if (!replyRefactorV1Enabled && config?.message?.useMarkdownCard) {
      console.warn('[feishu] WARNING: message.useMarkdownCard is enabled but C4_REPLY_REFACTOR_V1 is unset. '
        + 'The legacy path does not render reply cards; replies go out as plain text. '
        + 'Set C4_REPLY_REFACTOR_V1=1 to enable the refactor composition, or set message.useMarkdownCard=false to silence this warning.');
    }
  } catch (err) {
    console.error(`[feishu] Inbound inbox failed to initialize: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    const taskCommentIntake = await initializeTaskCommentIntake({
      enabled: isTaskCommentsEnabled(process.env),
      appId: creds.app_id,
      dbPath: path.join(DATA_DIR, 'task-comments.db'),
      onError(error) {
        console.error(`[feishu] Task comment event rejected: ${error.message}`);
      },
    });
    taskCommentStore = taskCommentIntake.store;
    taskCommentEventHandlers = taskCommentIntake.eventHandlers;
    console.log(`[feishu] Task comment intake: ${taskCommentStore ? 'enabled' : 'disabled'}`);
  } catch (err) {
    console.error(`[feishu] Task comment intake failed to initialize: ${err.message}`);
    process.exitCode = 1;
    return;
  }



  try {
    if (replyComposition?.enabled) {
      await replyComposition.recover();
      replyMaintenanceInterval = setInterval(() => {
        void replyComposition?.maintain().catch((error) => {
          console.error(`[feishu] Reply presentation reconcile failed: ${error.message}`);
        });
      }, 1_000);
    } else {
      await drainInboundMessages();
      inboundDrainInterval = setInterval(() => {
        void drainInboundMessages().catch((error) => {
          console.error(`[feishu] Inbound inbox drain failed: ${error.message}`);
        });
      }, 1_000);
    }
  } catch (err) {
    console.error(`[feishu] Inbound inbox recovery failed: ${err.message}`);
    process.exitCode = 1;
    inboundEventInbox?.close();
    inboundEventInbox = null;
    await replyComposition?.close().catch(() => {});
    replyComposition = null;
    return;
  }

  // Establish the App-scoped Task v2 relation before either event transport.
  try {
    const subscription = taskV2Enabled
      ? createTaskV2SubscriptionAdapter({
        client: new Lark.Client({
          appId: creds.app_id,
          appSecret: creds.app_secret,
          appType: Lark.AppType.SelfBuild,
          domain: Lark.Domain.Feishu,
          logger: createRedactingLogger(),
        }),
      })
      : undefined;
    await startTaskV2Transport({
      enabled: taskV2Enabled,
      openStatusInbox: taskV2Enabled ? openTaskV2StatusInbox : undefined,
      subscription,
      start: connectionMode === 'webhook'
        ? () => startWebhook(creds)
        : () => startWebSocket(creds),
    });
  } catch (error) {
    console.error(`[feishu] ${connectionMode} startup failed closed: ${error.message}`);
    process.exit(1);
  }
})();
