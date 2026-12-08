import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

import * as failureNoticeDedupe from '../src/lib/reply-failure-notice-dedupe.js';

const {
  createFailureNoticeDeduper,
  createFailureNoticeUuid,
  sendDeduplicatedFailureNotice,
} = failureNoticeDedupe;
const indexSource = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');

function extractCallback(name, context) {
  const match = indexSource.match(new RegExp(`const ${name} = async \\([^)]*\\) => \\{[\\s\\S]*?\\n    \\};`));
  assert.ok(match, `expected to find ${name} callback in src/index.js`);
  return vm.runInNewContext(`(() => { ${match[0]}; return ${name}; })()`, context);
}

function makeContext(kind, send) {
  let now = 1_000;
  const attempts = [];
  const delivered = [];
  const settled = [];
  const context = {
    assistantRequest: { requestId: 'req-1' },
    messageId: 'om_1',
    chatId: 'oc_test',
    chatType: kind === 'group' ? 'group' : 'p2p',
    threadId: 'omt_test',
    rootId: 'om_root',
    parentId: 'om_parent',
    silentGroup: false,
    groupActivation: { showImmediateResponse: true },
    markCursorDelivered() {},
    failureNoticeDeduper: createFailureNoticeDeduper({ clock: () => now }),
    createFailureNoticeUuid,
    sendDeduplicatedFailureNotice,
    failConversationResponse: async () => false,
    sendThreadAwareMessage: async (chatId, text, options) => {
      attempts.push(options.uuid);
      const result = await send(attempts.length, options.uuid);
      if (result === true) delivered.push(options.uuid);
      return result;
    },
    settleTypingIndicator: async messageId => { settled.push(messageId); },
    console: { error() {} },
  };
  const callback = extractCallback(kind === 'group' ? 'groupRejectReply' : 'rejectReply', context);
  return {
    callback,
    context,
    attempts,
    delivered,
    settled,
    advance(ms) { now += ms; },
  };
}

test('DM failure notice retries after an undelivered send with the same UUID', async () => {
  const run = makeContext('dm', async attempt => {
    if (attempt === 1) throw new Error('mock transient network failure');
    return true;
  });

  await run.callback();
  run.advance(31_000);
  await run.callback();

  assert.equal(run.attempts.length, 2);
  assert.equal(run.delivered.length, 1);
  assert.equal(run.attempts[0], run.attempts[1]);
  assert.equal(run.settled.length, 2);
});

test('group undelivered notice releases request and conversation claims', async () => {
  const run = makeContext('group', async attempt => attempt === 1 ? false : true);

  await run.callback();
  run.context.assistantRequest = { requestId: 'req-2' };
  run.context.messageId = 'om_2';
  await run.callback();
  run.advance(31_000);
  run.context.assistantRequest = { requestId: 'req-1' };
  run.context.messageId = 'om_1';
  await run.callback();

  assert.equal(run.attempts.length, 3);
  assert.equal(run.delivered.length, 2);
  assert.equal(run.attempts[0], run.attempts[2]);
  assert.notEqual(run.attempts[0], run.attempts[1]);
  assert.equal(run.settled.length, 3);
});
