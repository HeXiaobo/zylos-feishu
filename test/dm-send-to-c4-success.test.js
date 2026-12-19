import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');

function functionSource(startMarker, endMarker) {
  const start = SOURCE.indexOf(startMarker);
  const end = SOURCE.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `could not locate ${startMarker}`);
  return SOURCE.slice(start, end);
}

const SEND_TO_C4 = functionSource('async function sendToC4(', '\nfunction executeC4Receive(');
const HANDLE_MESSAGE = functionSource('async function handleMessage(', '\nfunction persistInboundMessage(');

function makeHarness(scenario, { ownerBound = true, dmAllowed = true, assistantAck = true } = {}) {
  let c4Calls = 0;
  let workIntakeCalls = 0;
  let typingSettles = 0;
  let ownerBindCalls = 0;
  const response = {
    ...(assistantAck && { assistantResponse: { requestId: 'assistant-request-1' } }),
    workIntake: { decision: 'create_task' },
  };
  const sandbox = {
    process: { env: {} },
    console: { log() {}, warn() {}, error() {} },
    INTERNAL_SECRET: 'test-secret',
    C4_RECEIVE: '/fake/c4-receive.js',
    config: { owner: { bound: ownerBound }, dmPolicy: 'owner', message: {} },
    botIdentity: {
      appId: 'app-id', openId: 'bot-id', appName: 'bot',
      async ensureForMessage() {},
    },
    botOpenId: 'bot-id',
    botAppId: 'app-id',
    botAppName: 'bot',
    isDuplicate: () => false,
    decideGroupActivation: () => ({
      process: true, allowTaskIntake: true, smartMode: false, showImmediateResponse: true,
    }),
    isSmartGroup: () => false,
    hasExactBotMention: () => false,
    isOwner: () => true,
    async bindOwner() { ownerBindCalls++; return true; },
    async isDmAllowed() { return dmAllowed; },
    async sendMessage() { return { success: true }; },
    async extractMessageContent() {
      return { text: 'hello', imageKeys: [], fileKey: null, fileName: null };
    },
    resolveMentions: text => text,
    isExplicitTaskProtocolMessage: () => false,
    async handleAuthorizedTaskInput() {
      if (scenario === 'task-intent') {
        return {
          handled: false,
          route: { kind: 'task-intent', taskEnvelope: { task: { title: 'test task' } } },
        };
      }
      return { handled: false, route: null };
    },
    async logMessage() {},
    buildEndpoint: () => 'oc_dm_chat|type:p2p|msg:om_message',
    recordChatType() {},
    async addTypingIndicator() {},
    async settleTypingIndicator() { typingSettles++; },
    async resolveUserName() { return 'Alice'; },
    formatMessage: () => 'formatted inbound message',
    buildNaturalWorkIntakeEnvelope: () => scenario === 'work-intake' ? { id: 'work-intake-1' } : null,
    buildAssistantRequest: () => ({ requestId: 'assistant-request-1' }),
    async openConversationResponse() { return { requestId: 'assistant-request-1' }; },
    async handleWorkIntakeResult() { workIntakeCalls++; return { decision: 'create_task' }; },
    buildC4ReceiveArgs: ({ content }) => ['--content', content],
    c4ReceiveSupportsOption: () => false,
    sessionGroupFromEndpoint: () => null,
    parseC4Response: stdout => JSON.parse(stdout),
    requiresAssistantResponse: ({ assistantRequest, workIntakeEnvelope, response: c4Response }) => {
      if (!assistantRequest) return false;
      if (!workIntakeEnvelope) return true;
      return !['create_task', 'confirm'].includes(c4Response?.workIntake?.decision);
    },
    isRetryableC4Failure: () => false,
    execFile(_command, _args, _options, callback) {
      c4Calls++;
      callback(null, JSON.stringify(response));
    },
  };
  const run = vm.runInNewContext(`${SEND_TO_C4}\n${HANDLE_MESSAGE}\nhandleMessage`, sandbox);
  const event = {
    message: {
      mentions: [], chat_id: 'oc_dm_chat', message_id: 'om_message',
      chat_type: 'p2p', message_type: 'text', content: '{}',
    },
    sender: { sender_id: { open_id: 'ou_alice', user_id: 'ou_alice' } },
  };
  return {
    run: () => run(event),
    counts: () => ({ c4Calls, workIntakeCalls, typingSettles, ownerBindCalls }),
  };
}

test('ordinary private message completes the real sendToC4 success path', async () => {
  const harness = makeHarness('ordinary');
  await harness.run();
  assert.deepEqual(harness.counts(), { c4Calls: 1, workIntakeCalls: 0, typingSettles: 0, ownerBindCalls: 0 });
});

test('ordinary private message succeeds without assistant acknowledgement on older c4-receive', async () => {
  const harness = makeHarness('ordinary', { assistantAck: false });
  await assert.doesNotReject(harness.run());
  assert.deepEqual(harness.counts(), { c4Calls: 1, workIntakeCalls: 0, typingSettles: 0, ownerBindCalls: 0 });
});

test('WorkIntake private message completes sendToC4 and handles its result', async () => {
  const harness = makeHarness('work-intake');
  await harness.run();
  assert.deepEqual(harness.counts(), { c4Calls: 1, workIntakeCalls: 1, typingSettles: 1, ownerBindCalls: 0 });
});

test('task-intent private message completes sendToC4 and settles typing', async () => {
  const harness = makeHarness('task-intent');
  await harness.run();
  assert.deepEqual(harness.counts(), { c4Calls: 1, workIntakeCalls: 0, typingSettles: 1, ownerBindCalls: 0 });
});

test('an unbound first DM sender is checked and rejected without owner promotion', async () => {
  const harness = makeHarness('ordinary', { ownerBound: false, dmAllowed: false });
  await harness.run();
  assert.deepEqual(harness.counts(), { c4Calls: 0, workIntakeCalls: 0, typingSettles: 0, ownerBindCalls: 0 });
});
