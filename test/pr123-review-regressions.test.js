import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  createMemberAccessPolicy,
  decideLegacyDmAccess,
  normalizeOptionalIdentityId,
  trustedOwnerIds,
} from '../src/lib/work-intake-access.js';
import { decideGroupActivation } from '../src/lib/group-activation-policy.js';
import { decideGroupAccess } from '../src/lib/group-access-policy.js';
import { createCursorMarker, selectContextWindow } from '../src/lib/group-context.js';
import { buildEndpoint } from '../src/lib/endpoint.js';
import { openInboundEventInbox, processInboundEventInboxOnce } from '../src/lib/inbound-event-inbox.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = SOURCE.indexOf(startMarker);
  const end = SOURCE.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `could not locate ${startMarker}`);
  return SOURCE.slice(start, end);
}

const HANDLE_MESSAGE = sourceBetween('async function handleMessage(', '\nfunction persistInboundMessage(');
const SEND_TO_C4 = sourceBetween('async function sendToC4(', '\nfunction executeC4Receive(');
const IS_DUPLICATE = sourceBetween('function isDuplicate(', '\n// Periodic cleanup');
const quietConsole = { log() {}, warn() {}, error() {} };

function inboundEvent(chatType = 'p2p') {
  return {
    message: {
      chat_id: 'oc_review_test',
      message_id: 'om_review_test',
      chat_type: chatType,
      message_type: 'text',
      mentions: [],
      content: '{}',
    },
    sender: {
      sender_type: 'user',
      tenant_key: 'tenant_untrusted',
      sender_id: { user_id: 'u_untrusted', open_id: 'ou_untrusted' },
    },
  };
}

function commonSandbox(config = { owner: { bound: true }, dmPolicy: 'owner', message: {} }) {
  return {
    process: { env: {} },
    console: quietConsole,
    path,
    config,
    botIdentity: {
      appId: 'app_bot', openId: 'ou_bot', appName: 'Bot',
      async ensureForMessage() {},
    },
    botOpenId: 'ou_bot',
    botAppId: 'app_bot',
    botAppName: 'Bot',
    isDuplicate: () => false,
    hasExactBotMention: () => true,
    isSmartGroup: () => false,
    decideGroupActivation,
    decideGroupAccess,
    isOwner(userId, openId) {
      const ids = trustedOwnerIds(config.owner);
      return [userId, openId].filter(Boolean).some(id => ids.includes(String(id)));
    },
    hasExplicitGroupConfig: () => true,
    isGroupAllowed: () => true,
    isSenderAllowedInGroup: () => true,
    async authorizeConfiguredMemberAccess() { return null; },
    async sendMessage() { return { success: true }; },
    async replyToMessage() { return { success: true }; },
  };
}

test('unbound owner is never claimed by a first private sender before DM authorization', async () => {
  for (const policy of ['owner', 'allowlist', 'memberAccessPolicy']) {
    const config = {
      owner: { bound: false, user_id: null, open_id: null },
      dmPolicy: policy === 'allowlist' ? 'allowlist' : 'owner',
      dmAllowFrom: ['ou_allowed'],
      message: {},
      ...(policy === 'memberAccessPolicy' ? {
        memberAccessPolicy: {
          mode: 'allowlist', tenantKey: 'tenant_trusted',
          memberIds: ['ou_allowed'], departmentIds: [],
        },
      } : {}),
    };
    let persistedOwner = null;
    let extracted = false;
    const sandbox = commonSandbox(config);
    Object.assign(sandbox, {
      createMemberAccessPolicy,
      decideLegacyDmAccess,
      normalizeOptionalIdentityId,
      trustedOwnerIds,
      async resolveUserName() { return 'Untrusted user'; },
      saveConfig(nextConfig) {
        persistedOwner = structuredClone(nextConfig.owner);
        return true;
      },
      appendMemberAccessAudit() {},
      async getUserInfo() { return { success: true, user: { departmentIds: [] } }; },
      async isDmAllowed(userId, openId, sender) {
        const policyResult = config.memberAccessPolicy
          ? createMemberAccessPolicy({
            policy: config.memberAccessPolicy,
            ownerIds: trustedOwnerIds(config.owner),
            audit: () => {},
            clock: () => '2026-12-07T00:00:00.000Z',
          }).authorize({
            openId: openId || null,
            userId: userId || null,
            tenantKey: sender.tenant_key,
            isTenantMember: true,
            departmentIds: [],
          }).allowed
          : decideLegacyDmAccess({
            ownerBound: Boolean(config.owner.bound),
            ownerMatched: [userId, openId].some(id => trustedOwnerIds(config.owner).includes(String(id))),
            policy: config.dmPolicy,
            allowFrom: config.dmAllowFrom,
            userId: normalizeOptionalIdentityId(userId),
            openId: normalizeOptionalIdentityId(openId),
          }).allowed;
        return policyResult;
      },
      async extractMessageContent() {
        extracted = true;
        throw new Error('unexpected authorization');
      },
    });

    const binding = SOURCE.includes('async function bindOwner(')
      ? sourceBetween('async function bindOwner(', '\n// Check if user is owner')
      : '';
    const ownerCheck = sourceBetween('function isOwner(', '\nfunction appendMemberAccessAudit(');
    const memberCheck = sourceBetween('async function authorizeConfiguredMemberAccess(', '\n// Check DM access.');
    const dmCheck = sourceBetween('async function isDmAllowed(', '\n// Reply-to');
    const run = vm.runInNewContext(
      `${binding}\n${ownerCheck}\n${memberCheck}\n${dmCheck}\n${HANDLE_MESSAGE}\nhandleMessage`,
      sandbox,
    );

    await run(inboundEvent());
    assert.equal(extracted, false, `${policy}: rejected sender must not reach content extraction`);
    assert.equal(persistedOwner, null, `${policy}: sender must not be persisted as owner`);
  }
});

test('durable inbox retry bypasses the initial message claim and reaches Core again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-inbox-dedupe-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  let c4Calls = 0;
  let fail = true;
  const inbox = openInboundEventInbox({ dbPath: path.join(dir, 'inbox.db'), clock: () => now });
  t.after(() => inbox.close());
  let claimCalls = 0;
  const sandbox = commonSandbox();
  Object.assign(sandbox, {
    INTERNAL_SECRET: 'test-only',
    C4_RECEIVE: '/fake/c4-receive.js',
    processedMessages: new Map(),
    claimStore: {
      claim() { claimCalls++; return true; },
      ownerOf() { return { via: 'test' }; },
    },
    DEDUP_TTL: 300_000,
    Date,
    async isDmAllowed() { return true; },
    async extractMessageContent() { return { text: 'hello', imageKeys: [], fileKey: null, fileName: null }; },
    resolveMentions: text => text,
    isExplicitTaskProtocolMessage: () => false,
    async handleAuthorizedTaskInput() { return { handled: false, route: null }; },
    async logMessage() {},
    buildEndpoint,
    recordChatType() {},
    async addTypingIndicator() {},
    async settleTypingIndicator() {},
    async resolveUserName() { return 'User'; },
    formatMessage: () => 'hello',
    buildNaturalWorkIntakeEnvelope: () => null,
    async openConversationResponse() { return { requestId: 'request-review' }; },
    async failConversationResponse() { return true; },
    buildC4ReceiveArgs: () => ['--content', 'hello'],
    c4ReceiveSupportsOption: () => false,
    parseC4Response: text => text ? JSON.parse(text) : null,
    requiresAssistantResponse: () => false,
    isRetryableC4Failure: () => true,
    setTimeout(callback) { callback(); return 0; },
    execFile(_command, _args, _options, callback) {
      c4Calls++;
      if (fail) {
        const error = new Error('Core busy');
        error.stdout = JSON.stringify({ ok: false, error: { code: 'TRY_LATER', message: 'Core busy', persisted: [] } });
        callback(error, error.stdout);
      } else {
        callback(null, JSON.stringify({ ok: true }));
      }
    },
  });
  const run = vm.runInNewContext(`${IS_DUPLICATE}\n${SEND_TO_C4}\n${HANDLE_MESSAGE}\nhandleMessage`, sandbox);
  inbox.receive({ eventId: 'evt_review_retry', messageId: 'om_review_retry', payload: inboundEvent() });
  const drain = () => processInboundEventInboxOnce({
    inbox,
    handleMessage: run,
    workerId: 'review-test',
    limit: 1,
    baseRetryDelayMs: 2_000,
  });

  const first = await drain();
  assert.equal(first.failed, 1);
  assert.equal(inbox.query({ eventId: 'evt_review_retry' }).status, 'failed');
  const callsBeforeRetry = c4Calls;
  now += 2_000;
  fail = false;
  const second = await drain();

  assert.equal(second.committed, 1);
  assert.equal(inbox.query({ eventId: 'evt_review_retry' }).status, 'committed');
  assert.equal(c4Calls - callsBeforeRetry, 1, 'the retry must invoke Core');
  assert.equal(claimCalls, 1, 'the retry reuses its original claim instead of claiming as a duplicate');
});

test('group media download failures preserve the cursor and present a failure response', async () => {
  for (const media of ['image', 'file']) {
    let cursor = 'om_previous';
    let c4Calls = 0;
    let failureResponses = 0;
    const sandbox = commonSandbox({
      owner: { bound: true, user_id: 'u_owner', open_id: 'ou_owner' },
      dmPolicy: 'owner', groupPolicy: 'allowlist', message: {}, c4: {},
    });
    Object.assign(sandbox, {
      async extractMessageContent() {
        return {
          text: 'inspect this',
          imageKeys: media === 'image' ? ['img_review'] : [],
          fileKey: media === 'file' ? 'file_review' : null,
          fileName: 'review.pdf',
        };
      },
      resolveMentions: text => text,
      isExplicitTaskProtocolMessage: () => false,
      async handleAuthorizedTaskInput() { return { handled: false, route: null }; },
      async logMessage() {},
      buildEndpoint,
      recordChatType() {},
      async preloadGroupMembers() {},
      async getGroupContext() { return []; },
      createCursorMarker,
      updateCursor(_chatId, messageId) { cursor = messageId; },
      async addTypingIndicator() {},
      async settleTypingIndicator() {},
      async resolveUserName() { return 'User'; },
      async openConversationResponse() { return { requestId: 'request-review' }; },
      async failConversationResponse() { failureResponses++; return true; },
      async sendThreadAwareMessage() { return true; },
      MEDIA_DIR: '/review-media',
      async downloadImage() { return { success: false, message: 'temporary API failure' }; },
      buildSafeDownloadPath: () => '/review-media/review.pdf',
      async downloadFile() { return { success: false, message: 'temporary API failure' }; },
      async sendToC4() { c4Calls++; },
    });
    const run = vm.runInNewContext(`${HANDLE_MESSAGE}\nhandleMessage`, sandbox);
    await run(inboundEvent('group'));

    assert.equal(cursor, 'om_previous', `${media}: failed media must not advance the cursor`);
    assert.equal(c4Calls, 0, `${media}: Core is not called when download fails`);
    assert.equal(failureResponses, 1, `${media}: show the failure response`);
  }
});
