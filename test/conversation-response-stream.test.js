import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createConversationResponseStream } from '../src/lib/conversation-response-stream.js';
import { persistTimeoutPresenceCompletions } from '../src/lib/typing-done-marker.js';

function eventFor(requestId, sequence, type, payload = {}) {
  return {
    schemaVersion: 1,
    eventId: `${requestId}:${sequence}`,
    requestId,
    sequence,
    type,
    occurredAt: 1_700_000_000 + sequence,
    payload,
  };
}

function event(sequence, type, payload = {}) {
  return eventFor('assistant.feishu.om_1', sequence, type, payload);
}

function createClient({ conversion = true, interactiveFailure = false } = {}) {
  const calls = [];
  let messages = 0;
  const send = async (kind, payload) => {
    calls.push([kind, payload]);
    const content = payload.data?.content;
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    if (interactiveFailure && parsed?.schema === '2.0') {
      return { code: 230001, msg: 'interactive unavailable' };
    }
    messages += 1;
    return { code: 0, data: { message_id: `om_response_${messages}` } };
  };
  const client = {
    im: {
      message: {
        async delete(payload) {
          calls.push(['recall', payload]);
          return { code: 0 };
        },
        create: payload => send('send', payload),
        reply: payload => send('reply', payload),
      },
      v1: {
        message: {
          async patch(payload) {
            calls.push(['patch', payload]);
            return { code: 0 };
          },
        },
      },
    },
    cardkit: {
      v1: {
        card: {
          async idConvert(payload) {
            calls.push(['convert', payload]);
            return conversion
              ? { code: 0, data: { card_id: `AA_${payload.data.message_id}` } }
              : { code: 230001, msg: 'CardKit unavailable' };
          },
          async update(payload) {
            calls.push(['update', payload]);
            return { code: 0 };
          },
          async settings(payload) {
            calls.push(['close', payload]);
            return { code: 0 };
          },
        },
      },
    },
  };
  return { client, calls };
}

function target(chatType = 'p2p') {
  return {
    chatId: 'oc_chat_1',
    chatType,
    replyToMessageId: chatType === 'group' ? 'om_1' : null,
  };
}

function cardElement(card, elementId) {
  return card.body.elements.find(element => element.element_id === elementId);
}

function processDetail(card) {
  return cardElement(card, 'zylos_progress')?.elements?.[0]?.content || '';
}

function withState(testFn) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-response-stream-'));
  return Promise.resolve()
    .then(() => testFn(directory))
    .finally(() => fs.rmSync(directory, { recursive: true, force: true }));
}

function readPersistedState(stateDirectory) {
  const [file] = fs.readdirSync(stateDirectory).filter(name => name.endsWith('.json'));
  assert.ok(file, 'expected a persisted response stream state file');
  return JSON.parse(fs.readFileSync(path.join(stateDirectory, file), 'utf8'));
}

test('opens once, coalesces real deltas, keeps sequence monotonic, and delivers the answer as a new card', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    pause: async milliseconds => { now += milliseconds; },
  });
  const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  const replay = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  assert.equal(opened.messageId, 'om_response_1');
  assert.equal(replay.replayed, true);
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'ProgressUpdated', { stage: 'reading', hidden: 'secret=must-not-render' }),
      event(5, 'OutputDelta', { delta: '真实' }),
      event(6, 'OutputDelta', { delta: '增量' }),
    ],
  });
  const updatesAfterDelta = calls.filter(([name]) => name === 'update');
  assert.equal(updatesAfterDelta.length, 1, 'one batch must coalesce both deltas into one CardKit update');
  const deltaCard = JSON.parse(updatesAfterDelta[0][1].data.card.data);
  assert.equal(cardElement(deltaCard, 'zylos_answer'), undefined, 'the status card never carries the answer');
  assert.equal(deltaCard.body.elements.length, 1);
  assert.match(processDetail(deltaCard), /正在生成回答/);
  assert.equal(JSON.stringify(deltaCard).includes('must-not-render'), false);

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(7, 'RunCompleted', { output: '真实完整答案' })],
  });
  const updates = calls.filter(([name]) => name === 'update').map(([, payload]) => payload);
  const closes = calls.filter(([name]) => name === 'close').map(([, payload]) => payload);
  assert.deepEqual(updates.map(call => call.data.sequence), [1, 2]);
  assert.deepEqual(closes.map(call => call.data.sequence), [3]);
  const finalStatusCard = JSON.parse(updates.at(-1).data.card.data);
  const closeSettings = JSON.parse(closes[0].data.settings);
  assert.equal(finalStatusCard.config.streaming_mode, false);
  assert.equal(finalStatusCard.config.summary.content, '已完成');
  assert.equal(closeSettings.config.summary.content, '已完成');
  assert.equal(cardElement(finalStatusCard, 'zylos_phase').content, '✅ 已完成');
  assert.equal(cardElement(finalStatusCard, 'zylos_answer'), undefined);

  const answerSends = calls.filter(([name]) => name === 'send').slice(1);
  assert.equal(answerSends.length, 1, 'the answer arrives as one new card message');
  const answerCard = JSON.parse(answerSends[0][1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '真实完整答案');
  assert.equal(answerCard.config.streaming_mode, false);
  assert.equal(cardElement(answerCard, 'zylos_phase'), undefined);

  const replayedTerminal = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(7, 'RunCompleted', { output: '真实完整答案' })],
  });
  assert.equal(replayedTerminal.replayed, true, 'a durable terminal replay must not resend the answer');
  assert.equal(calls.filter(([name]) => name === 'send').length, 2);
}));

test('visible Core events may start late and keep their original non-contiguous sequence', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(5, 'ProgressUpdated', { stage: 'reading' })],
  });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(9, 'RunCompleted', { output: '完成' })],
  });
  assert.equal(calls.filter(([name]) => name === 'update').length, 2);
  assert.equal(calls.filter(([name]) => name === 'close').length, 1);
}));

for (const conversion of [true, false]) {
  const mode = conversion ? 'CardKit' : 'ordinary-card fallback';
  test(`keeps interleaved requests and a background completion on separate cards in ${mode}`, () => withState(async stateDirectory => {
    const { client, calls } = createClient({ conversion });
    const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
    const requestA = 'assistant.feishu.om_A';
    const requestB = 'assistant.feishu.om_B';

    await stream.open({ requestId: requestA, target: target() });
    await stream.apply({
      requestId: requestA,
      events: [
        eventFor(requestA, 1, 'AssistantRequestAccepted', { sourceId: 'om_A' }),
        eventFor(requestA, 2, 'RunStarted'),
      ],
    });
    await stream.open({ requestId: requestB, target: target() });
    await stream.apply({
      requestId: requestB,
      events: [
        eventFor(requestB, 1, 'AssistantRequestAccepted', { sourceId: 'om_B' }),
        eventFor(requestB, 2, 'RunStarted'),
      ],
    });
    await stream.apply({
      requestId: requestA,
      events: [eventFor(requestA, 3, 'RunCompleted', { output: 'A 的答案' })],
    });
    await stream.sendCompleted({
      requestId: 'assistant.feishu.background_notice',
      target: target(),
      output: '独立后台通知',
    });
    await stream.apply({
      requestId: requestB,
      events: [eventFor(requestB, 3, 'RunCompleted', { output: 'B 的答案' })],
    });

    const answerCards = calls
      .filter(([operation]) => operation === 'send')
      .map(([, payload]) => JSON.parse(payload.data.content))
      .filter(card => cardElement(card, 'zylos_answer'));

    assert.ok(answerCards.some(card => cardElement(card, 'zylos_answer').content === 'A 的答案'));
    assert.ok(answerCards.some(card => cardElement(card, 'zylos_answer').content === 'B 的答案'));
    const completedSends = calls.filter(([operation, payload]) => {
      if (operation !== 'send') return false;
      const card = JSON.parse(payload.data.content);
      return cardElement(card, 'zylos_answer')?.content === '独立后台通知';
    });
    assert.equal(completedSends.length, 1);
  }));
}

test('phase events stay visible while running and the terminal status card shows 已完成', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
  });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'ProgressUpdated', { stage: 'organizing' }),
    ],
  });
  const progressCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(progressCard, 'zylos_answer'), undefined);
  assert.equal(cardElement(progressCard, 'zylos_progress').header.title.content, '正在整理结果');
  assert.match(processDetail(progressCard), /正在分析问题/);
  assert.match(processDetail(progressCard), /正在整理结果/);
  assert.equal(processDetail(progressCard).includes('chain-of-thought'), false);
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(5, 'RunCompleted', { output: '只有完整答案，没有伪造 token 流。' })],
  });
  const finalStatusCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(finalStatusCard, 'zylos_phase').content, '✅ 已完成');
  assert.equal(cardElement(finalStatusCard, 'zylos_answer'), undefined);
  assert.equal(finalStatusCard.body.elements.some(element => element.element_id === 'zylos_progress'), false);
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '只有完整答案，没有伪造 token 流。');
}));

test('records a queued timeout without inventing a user-visible terminal', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    queuedTimeoutMs: 1_000,
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunQueued')],
  });
  const callsBeforeTimeout = calls.length;

  now = 2_001;
  const timedOut = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [],
  });

  assert.deepEqual(timedOut, {
    handled: true,
    pending: true,
    replayed: true,
    status: 'queued',
    reason: 'queued_timeout_observed',
  });
  assert.equal(calls.length, callsBeforeTimeout);
  const persisted = JSON.parse(fs.readFileSync(
    path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))),
    'utf8',
  ));
  assert.equal(persisted.status, 'queued');
  assert.equal(persisted.compatibilityTerminal, false);
  assert.equal(persisted.queuedTimeoutObservedAt, now);
}));

test('keeps a started stream pending after the main observation window', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    mainTimeoutMs: 1_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'OutputDelta', { delta: '部分答案' }),
    ],
  });
  const callsBeforeTimeout = calls.length;

  now = 2_001;
  const timedOut = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [],
  });

  assert.deepEqual(timedOut, {
    handled: true,
    pending: true,
    replayed: true,
    status: 'started',
    reason: 'main_timeout_observed',
  });
  assert.equal(calls.length, callsBeforeTimeout);
  const persisted = JSON.parse(fs.readFileSync(
    path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))),
    'utf8',
  ));
  assert.equal(persisted.status, 'started');
  assert.equal(persisted.mainTimeoutObservedAt, now);
}));

test('queued timeout observation cannot fail a run that starts before timeout settlement', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const requestId = 'assistant.feishu.queued-start-race';
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    queuedTimeoutMs: 1_000,
    mainTimeoutMs: 1_000,
    logger: { warn() {} },
  });
  await stream.open({ requestId, target: target() });
  await stream.apply({ requestId, events: [eventFor(requestId, 1, 'RunQueued')] });
  now = 2_001;
  assert.equal((await stream.apply({ requestId, events: [] })).reason, 'queued_timeout_observed');
  await stream.apply({ requestId, events: [eventFor(requestId, 2, 'RunStarted')] });
  const failed = await stream.fail({ requestId, failureCode: 'RESPONSE_STREAM_TIMEOUT' });
  assert.equal(failed.reason, 'timeout_activity_observed');
  const state = fs.readdirSync(stateDirectory)
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(fs.readFileSync(path.join(stateDirectory, name), 'utf8')))
    .find(value => value.requestId === requestId);
  assert.equal(state.status, 'started');
}));

test('recent output delta restarts the main observation window and task streams stay observation-only', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    mainTimeoutMs: 1_000,
    taskMainTimeoutMs: 1_000,
    logger: { warn() {} },
  });
  await stream.open({ requestId: 'assistant.feishu.active-output', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.active-output',
    events: [eventFor('assistant.feishu.active-output', 1, 'RunStarted')],
  });
  now = 1_999;
  await stream.apply({
    requestId: 'assistant.feishu.active-output',
    events: [eventFor('assistant.feishu.active-output', 2, 'OutputDelta', { delta: 'partial' })],
  });
  now = 2_001;
  await stream.sweepExpired();
  assert.equal(readPersistedState(stateDirectory).status, 'started');

  await stream.open({ requestId: 'assistant.feishu.task-observation', target: target(), streamKind: 'task' });
  await stream.apply({
    requestId: 'assistant.feishu.task-observation',
    events: [eventFor('assistant.feishu.task-observation', 1, 'RunStarted')],
  });
  now = 10_000;
  await stream.sweepExpired();
  const taskState = fs.readdirSync(stateDirectory)
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(fs.readFileSync(path.join(stateDirectory, name), 'utf8')))
    .find(state => state.requestId === 'assistant.feishu.task-observation');
  assert.ok(taskState);
  assert.equal(taskState.status, 'started');
}));

test('sweeps a stalled queued stream into a retryable terminal failure', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    queuedTimeoutMs: 1_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.queued-stalled', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.queued-stalled',
    events: [eventFor('assistant.feishu.queued-stalled', 1, 'RunQueued')],
  });
  now = 2_001;

  const swept = await stream.sweepExpired();
  const state = JSON.parse(fs.readFileSync(
    path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))),
    'utf8',
  ));

  assert.equal(swept.expired, 1);
  assert.equal(state.status, 'failed');
  assert.equal(state.failureCode, 'RESPONSE_STREAM_TIMEOUT');
  assert.equal(state.failureRetryable, true);
  assert.equal((await stream.sweepExpired()).expired, 0);
}));

test('sweeps a stalled started stream into a retryable terminal failure', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    mainTimeoutMs: 1_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.stalled', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.stalled',
    events: [eventFor('assistant.feishu.stalled', 1, 'RunStarted')],
  });
  now = 2_001;

  const swept = await stream.sweepExpired();
  const state = JSON.parse(fs.readFileSync(
    path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))),
    'utf8',
  ));

  assert.equal(swept.expired, 1);
  assert.equal(state.status, 'failed');
  assert.equal(state.failureRetryable, true);
  assert.equal((await stream.sweepExpired()).expired, 0);
}));

test('sweep retries a failed timeout terminal render after the send recovers', () => withState(async stateDirectory => {
  const { client } = createClient({ conversion: false });
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    mainTimeoutMs: 1_000,
    preferPlainPlaceholder: true,
    logger: { warn() {} },
  });
  const requestId = 'assistant.feishu.timeout-send-retry';

  await stream.open({ requestId, target: target() });
  await stream.apply({ requestId, events: [eventFor(requestId, 1, 'RunStarted')] });
  const originalCreate = client.im.message.create;
  let failOnce = true;
  client.im.message.create = async payload => {
    if (failOnce) {
      failOnce = false;
      throw new Error('mock transient terminal send failure');
    }
    return originalCreate(payload);
  };
  now = 2_001;

  const first = await stream.sweepExpired();
  const afterFirst = readPersistedState(stateDirectory);
  assert.equal(first.failed, 1);
  assert.equal(afterFirst.status, 'failed');
  assert.equal(afterFirst.terminalRenderPending, true);

  const second = await stream.sweepExpired();
  const afterSecond = readPersistedState(stateDirectory);
  assert.equal(second.checked, 1);
  assert.equal(afterSecond.status, 'failed');
  assert.equal(afterSecond.terminalRenderPending, undefined);
}));

test('timeout failure persists typing completion until the done marker is written', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    mainTimeoutMs: 1_000,
    logger: { warn() {} },
  });
  const requestId = 'assistant.feishu.timeout-presence';
  await stream.open({ requestId, target: target() });
  await stream.apply({ requestId, events: [eventFor(requestId, 1, 'RunStarted')] });
  now = 2_001;

  const swept = await stream.sweepExpired();
  const afterSweep = readPersistedState(stateDirectory);
  assert.deepEqual(swept.presenceCompletionRequestIds, [requestId]);
  assert.equal(afterSweep.presenceCompletionPending, true);

  const calls = [];
  const result = await persistTimeoutPresenceCompletions({
    requestIds: swept.presenceCompletionRequestIds,
    activeMessageIds: ['om_timeout'],
    requestIdForMessage: () => requestId,
    mark: messageId => calls.push(`mark:${messageId}`),
    acknowledge: async id => {
      calls.push(`ack:${id}`);
      return stream.acknowledgePresenceCompletion(id);
    },
    logger: { warn() {} },
  });
  assert.deepEqual(result, { settled: 1, unresolved: 0 });
  assert.deepEqual(calls, [`mark:om_timeout`, `ack:${requestId}`]);
  assert.equal(readPersistedState(stateDirectory).presenceCompletionPending, undefined);
}));

test('sweeps a started stream into an observation without closing the response', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    mainTimeoutMs: 1_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunStarted')],
  });

  now = 2_001;
  const swept = await stream.sweepExpired();

  assert.deepEqual(swept, {
    checked: 1,
    expired: 1,
    failed: 0,
    presenceCompletionRequestIds: ['assistant.feishu.om_1'],
  });
  const retry = await stream.sweepExpired();
  assert.equal(retry.expired, 0, 'terminalized streams are excluded from later sweeps');
  assert.deepEqual(retry.presenceCompletionRequestIds, ['assistant.feishu.om_1']);
  assert.equal(await stream.acknowledgePresenceCompletion('assistant.feishu.om_1'), true);
  const persisted = JSON.parse(fs.readFileSync(
    path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))),
    'utf8',
  ));
  assert.equal(persisted.status, 'failed');
  assert.equal(persisted.failureCode, 'RESPONSE_STREAM_TIMEOUT');
  assert.equal(persisted.failureRetryable, true);
}));

test('preserves partial output durably without spawning answer cards mid-stream', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    answerBytesPerCard: 300,
    mainTimeoutMs: 1_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target('group') });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'OutputDelta', { delta: 'x'.repeat(750) }),
    ],
  });
  assert.equal(calls.filter(([name]) => name === 'reply').length, 1, 'deltas never spawn cards before the terminal');

  const updatesBeforeTimeout = calls.filter(([name]) => name === 'update').length;
  now = 2_001;
  await stream.sweepExpired();
  const timeoutUpdates = calls
    .filter(([name]) => name === 'update')
    .slice(updatesBeforeTimeout);

  assert.ok(timeoutUpdates.length > 0, 'the sweep projects a terminal failure');
  const persisted = JSON.parse(fs.readFileSync(
    path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))),
    'utf8',
  ));
  assert.equal(persisted.output, undefined, 'terminal output is compacted');
  assert.equal(persisted.status, 'failed');
  assert.equal(persisted.failureCode, 'RESPONSE_STREAM_TIMEOUT');
  assert.equal(persisted.failureRetryable, true);
  assert.equal(typeof persisted.outputHash, 'string');
}));

test('starts the main timeout only after RunStarted and keeps the queued timeout separate', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    queuedTimeoutMs: 1_000,
    mainTimeoutMs: 2_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunQueued')],
  });
  now = 1_999;
  const started = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(2, 'RunStarted')],
  });
  assert.equal(started.status, 'started');

  now = 3_998;
  const stillRunning = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [],
  });
  assert.equal(stillRunning.status, 'started');

  now = 3_999;
  const timedOut = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [],
  });
  assert.equal(timedOut.status, 'started');
  assert.equal(timedOut.pending, true);
  assert.equal(timedOut.reason, 'main_timeout_observed');
}));

test('does not expire queued work that starts before the timeout boundary', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    queuedTimeoutMs: 1_000,
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunQueued')],
  });
  now = 1_999;
  const started = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(2, 'RunStarted')],
  });
  assert.equal(started.status, 'started');

  now = 10_000;
  const stillRunning = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [],
  });
  assert.equal(stillRunning.replayed, true);
  assert.equal(stillRunning.status, 'started');
}));

test('allows canonical completion to repair a queued-timeout compatibility terminal', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    queuedTimeoutMs: 1_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunQueued')],
  });
  now = 2_001;
  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [] });
  const completed = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(2, 'RunStarted'),
      event(3, 'RunCompleted', { output: '延迟到达的真实答案' }),
    ],
  });

  assert.equal(completed.status, 'completed');
  const finalStatusCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(finalStatusCard, 'zylos_phase').content, '✅ 已完成');
  assert.doesNotMatch(JSON.stringify(finalStatusCard), /排队超时/);
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '延迟到达的真实答案');
  assert.doesNotMatch(JSON.stringify(answerCard), /排队超时/);
}));

test('allows canonical completion to repair a main-timeout compatibility terminal', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    mainTimeoutMs: 1_000,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunStarted')],
  });
  now = 2_001;
  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [] });
  const completed = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(2, 'RunCompleted', { output: '迟到但真实的答案' }),
    ],
  });

  assert.equal(completed.status, 'completed');
  const finalStatusCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(finalStatusCard, 'zylos_phase').content, '✅ 已完成');
  assert.doesNotMatch(JSON.stringify(finalStatusCard), /回复超时/);
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '迟到但真实的答案');
  assert.doesNotMatch(JSON.stringify(answerCard), /回复超时/);
}));

test('keeps one current status in the collapsed panel without numbered boilerplate', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'ProgressUpdated', { stage: 'reading' }),
      event(3, 'ProgressUpdated', { stage: 'organizing' }),
    ],
  });

  const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const [status] = card.body.elements;
  assert.equal(card.body.elements.length, 1, 'the status card carries only the process panel');
  assert.equal(status.tag, 'collapsible_panel');
  assert.equal(status.element_id, 'zylos_progress');
  assert.equal(status.expanded, false);
  assert.equal(status.header.title.content, '正在整理结果');
  assert.match(status.elements[0].content, /正在分析问题/);
  assert.match(status.elements[0].content, /正在读取资料/);
  assert.equal(/^\d+\./m.test(status.elements[0].content), false);
  assert.equal(card.body.elements.some(element => element.element_id === 'zylos_phase'), false);
  assert.equal(card.body.elements.some(element => element.element_id === 'zylos_answer'), false);
}));

test('uses the compact thinking status before tool progress arrives', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunStarted')],
  });

  const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(card, 'zylos_progress').header.title.content, '思考中');
}));

test('keeps the collapsed process panel when CardKit falls back to ordinary card patches', () => withState(async stateDirectory => {
  const { client, calls } = createClient({ conversion: false });
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'ProgressUpdated', { stage: 'reading' }),
    ],
  });

  const card = JSON.parse(calls.filter(([name]) => name === 'patch').at(-1)[1].data.content);
  assert.equal(card.config.streaming_mode, false);
  assert.equal(cardElement(card, 'zylos_progress').tag, 'collapsible_panel');
  assert.equal(cardElement(card, 'zylos_progress').expanded, false);
  assert.match(cardElement(card, 'zylos_progress').elements[0].content, /正在读取资料/);
  assert.equal(cardElement(card, 'zylos_answer'), undefined);
}));

function rejectPanelCardUpdates(client, calls) {
  const originalUpdate = client.cardkit.v1.card.update;
  client.cardkit.v1.card.update = async payload => {
    const card = JSON.parse(payload.data.card.data);
    if (card.body?.elements?.some(element => element.element_id === 'zylos_progress')) {
      calls.push(['update', payload]);
      return { code: 230001, msg: 'collapsible_panel unsupported on this client' };
    }
    return originalUpdate(payload);
  };
}

test('probes the collapsible panel at runtime and degrades a rejected panel update to answer-only', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  rejectPanelCardUpdates(client, calls);
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunStarted')],
  });

  const updates = calls.filter(([name]) => name === 'update').map(([, payload]) => payload);
  assert.equal(updates.length, 2, 'the rejected panel update is retried once without the panel');
  const rejectedCard = JSON.parse(updates[0].data.card.data);
  assert.equal(cardElement(rejectedCard, 'zylos_progress')?.tag, 'collapsible_panel');
  const degradedCard = JSON.parse(updates[1].data.card.data);
  assert.equal(cardElement(degradedCard, 'zylos_progress'), undefined, 'the degraded card never renders a process list');
  assert.equal(cardElement(degradedCard, 'zylos_phase').content, '思考中');
  assert.equal(/^\s*\d+[.、]/m.test(JSON.stringify(degradedCard)), false, 'the fallback must not be a numbered list');

  const persisted = readPersistedState(stateDirectory);
  assert.equal(persisted.processDisplay, 'answer_only', 'the probe decision is persisted');

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(2, 'ProgressUpdated', { stage: 'reading' })],
  });
  const laterCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(laterCard, 'zylos_progress'), undefined);
  assert.equal(cardElement(laterCard, 'zylos_phase').content, '正在读取资料');

  // The recorded decision survives a restart: a new stream instance on the
  // same state keeps rendering answer-only.
  const restarted = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await restarted.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(3, 'RunCompleted', { output: '终态答案' })],
  });
  const finalCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(finalCard, 'zylos_progress'), undefined);
  assert.equal(cardElement(finalCard, 'zylos_phase').content, '✅ 已完成');
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '终态答案');
}));

test('the ordinary-card patch path degrades a rejected panel through the same answer-only fallback', () => withState(async stateDirectory => {
  const { client, calls } = createClient({ conversion: false });
  const originalPatch = client.im.v1.message.patch;
  client.im.v1.message.patch = async payload => {
    const card = JSON.parse(payload.data.content);
    if (card.body?.elements?.some(element => element.element_id === 'zylos_progress')) {
      return { code: 230001, msg: 'collapsible_panel unsupported on this client' };
    }
    return originalPatch(payload);
  };
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0, logger: { warn() {} } });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'ProgressUpdated', { stage: 'reading' }),
    ],
  });

  const card = JSON.parse(calls.filter(([name]) => name === 'patch').at(-1)[1].data.content);
  assert.equal(cardElement(card, 'zylos_progress'), undefined);
  assert.equal(cardElement(card, 'zylos_phase').content, '正在读取资料');
  assert.equal(readPersistedState(stateDirectory).processDisplay, 'answer_only');
}));

test('task streams never probe or degrade their phase rendering (issue #86 untouched)', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  rejectPanelCardUpdates(client, calls);
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '📋 马上创建飞书任务…',
    streamKind: 'task',
  });
  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [eventFor('assistant.feishu.om_task', 1, 'AssistantRequestAccepted')],
  });
  await assert.rejects(
    stream.apply({
      requestId: 'assistant.feishu.om_task',
      events: [eventFor('assistant.feishu.om_task', 2, 'RunStarted')],
    }),
    error => error?.code === 230001,
    'a rejected task-panel update keeps the pre-existing error semantics',
  );
  assert.equal(readPersistedState(stateDirectory).processDisplay, 'collapsible');
}));

test('unknown panel-update outcomes keep retrying in collapsible mode instead of degrading', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const originalUpdate = client.cardkit.v1.card.update;
  let losing = true;
  client.cardkit.v1.card.update = async payload => {
    const card = JSON.parse(payload.data.card.data);
    if (card.body?.elements?.some(element => element.element_id === 'zylos_progress') && losing) {
      throw new Error('connection reset while updating the card');
    }
    return originalUpdate(payload);
  };
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await assert.rejects(
    stream.apply({
      requestId: 'assistant.feishu.om_1',
      events: [event(1, 'RunStarted')],
    }),
    /connection reset/,
  );
  assert.equal(readPersistedState(stateDirectory).processDisplay, 'collapsible');

  // The reliable redelivery replays the same event once the transport heals,
  // and the stream is still allowed to render the panel.
  losing = false;
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunStarted')],
  });
  const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(card, 'zylos_progress').header.title.content, '思考中');
}));

test('repeated identical progress events update nothing until a real semantic transition', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });

  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [event(1, 'RunStarted')] });
  assert.equal(calls.filter(([name]) => name === 'update').length, 1);
  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [event(2, 'ProgressUpdated', { stage: 'reading' })] });
  assert.equal(calls.filter(([name]) => name === 'update').length, 2);

  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [event(3, 'ProgressUpdated', { stage: 'reading' })] });
  assert.equal(calls.filter(([name]) => name === 'update').length, 2, 'a duplicate tool event must not re-render the card');

  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [event(4, 'ProgressUpdated', { stage: 'querying' })] });
  assert.equal(calls.filter(([name]) => name === 'update').length, 3);
  const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(card, 'zylos_progress').header.title.content, '正在查询数据');
}));

test('tool events carrying commands, credentials, paths, or raw output never reach the card JSON', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'ProgressUpdated', {
        stage: 'executing',
        action: 'execute_operation',
        status: 'started',
        command: 'rm -rf /tmp/secret',
        token: 'sk-internal-credential',
        path: '/home/deploy/.ssh/id_rsa',
        stdout: 'RAW TOOL OUTPUT LEAK',
        summary: '隐藏推理不允许进入卡片',
      }),
    ],
  });

  const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const json = JSON.stringify(card);
  for (const secret of ['rm -rf', 'sk-internal-credential', '.ssh', 'RAW TOOL OUTPUT LEAK', '隐藏推理不允许进入卡片']) {
    assert.equal(json.includes(secret), false, `the card must not expose ${secret}`);
  }
  assert.equal(cardElement(card, 'zylos_progress').header.title.content, '正在执行所需操作');
}));

test('uses a user-facing chat-list summary in both running card modes', async () => {
  for (const conversion of [true, false]) {
    await withState(async stateDirectory => {
      const { client, calls } = createClient({ conversion });
      const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
      await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
      await stream.apply({
        requestId: 'assistant.feishu.om_1',
        events: [event(1, 'RunStarted')],
      });

      const [kind, payload] = calls
        .filter(([name]) => name === (conversion ? 'update' : 'patch'))
        .at(-1);
      const card = JSON.parse(kind === 'update' ? payload.data.card.data : payload.data.content);
      assert.equal(card.config.summary.content, '正在回复…');
      assert.equal(card.config.summary.content.includes('Zylos'), false);
    });
  }
});

test('normalizes the completed answer into the delivered answer-card chat-list summary', async () => {
  for (const chatType of ['p2p', 'group']) {
    await withState(async stateDirectory => {
      const { client, calls } = createClient({ conversion: false });
      const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
      const output = '# 真实结果\n\n- 已完成 [详情](https://example.com/result)';

      await stream.open({ requestId: 'assistant.feishu.om_1', target: target(chatType) });
      await stream.apply({
        requestId: 'assistant.feishu.om_1',
        events: [
          event(1, 'RunStarted'),
          event(2, 'RunCompleted', { output }),
        ],
      });

      const statusCard = JSON.parse(calls.filter(([name]) => name === 'patch').at(-1)[1].data.content);
      assert.equal(statusCard.config.summary.content, '已完成');
      assert.equal(cardElement(statusCard, 'zylos_answer'), undefined);
      const answerCard = JSON.parse(calls.filter(([name]) => name === 'send' || name === 'reply').at(-1)[1].data.content);
      assert.equal(answerCard.config.summary.content, '真实结果 已完成 详情');
      assert.equal(cardElement(answerCard, 'zylos_answer').content, output);
    });
  }
});

test('strips markdown decoration from the chat-list summary while the body keeps the answer verbatim', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const output = [
    '## **发布结论**',
    '',
    '- 请先看 `release-notes` 里的 ~~旧版本~~ 说明',
    '> 补充：截图见 ![发布图](https://example.com/release.png)',
    '---',
    '详情见 [发布页](https://example.com/release)。',
  ].join('\n');

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunCompleted', { output })],
  });

  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  const summary = answerCard.config.summary.content;
  assert.equal(summary, '发布结论 请先看 release-notes 里的 旧版本 说明 补充：截图见 详情见 发布页。');
  for (const marker of ['**', '`', '~~', '![](', '](', '>', '---']) {
    assert.equal(summary.includes(marker), false, `summary must not contain ${marker}`);
  }
  // The normalization is preview-only: the delivered answer body stays verbatim.
  assert.equal(cardElement(answerCard, 'zylos_answer').content, output);
}));

test('falls back to explicit summary copy when the answer has no previewable text', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const output = '![仅有的图片](https://example.com/chart.png)\n\n---\n\n***';

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'RunCompleted', { output })],
  });

  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(answerCard.config.summary.content, '处理完成。');
  assert.equal(cardElement(answerCard, 'zylos_answer').content, output);
}));

test('canonical, ordinary-card, and proactive completions share one chat-list summary', async () => {
  const output = '# **升级结果**\n\n- 已完成 [详情](https://example.com/done)';
  const summaries = [];
  for (const { conversion, proactive } of [
    { conversion: true, proactive: false },
    { conversion: false, proactive: false },
    { conversion: true, proactive: true },
  ]) {
    await withState(async stateDirectory => {
      const { client, calls } = createClient({ conversion });
      const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
      if (proactive) {
        await stream.sendCompleted({
          requestId: 'assistant.feishu.proactive.summary',
          target: target(),
          output,
        });
      } else {
        await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
        await stream.apply({
          requestId: 'assistant.feishu.om_1',
          events: [event(1, 'RunCompleted', { output })],
        });
      }
      const answerCard = JSON.parse(calls
        .filter(([name]) => name === 'send' || name === 'reply')
        .at(-1)[1].data.content);
      assert.equal(cardElement(answerCard, 'zylos_answer').content, output);
      summaries.push(answerCard.config.summary.content);
    });
  }
  assert.equal(new Set(summaries).size, 1, 'all completion paths must agree on one summary');
  assert.equal(summaries[0], '升级结果 已完成 详情');
});

test('rejects empty completed answers and preserves explicit failure summaries', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  const callsBeforeInvalidCompletion = calls.length;
  await assert.rejects(
    stream.apply({
      requestId: 'assistant.feishu.om_1',
      events: [event(1, 'RunCompleted', { output: ' \n\t' })],
    }),
    error => error?.code === 'MISSING_OUTPUT',
  );
  assert.equal(calls.length, callsBeforeInvalidCompletion);

  await withState(async failedStateDirectory => {
    const failed = createClient();
    const failedStream = createConversationResponseStream({
      client: failed.client,
      stateDirectory: failedStateDirectory,
      throttleMs: 0,
    });
    await failedStream.open({ requestId: 'assistant.feishu.om_1', target: target() });
    await failedStream.apply({
      requestId: 'assistant.feishu.om_1',
      events: [event(1, 'RunFailed', { retryable: true })],
    });
    const finalStatusCard = JSON.parse(failed.calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
    assert.equal(finalStatusCard.config.summary.content, '⚠️ 回复暂时中断');
    assert.equal(cardElement(finalStatusCard, 'zylos_phase').content, '⚠️ 回复暂时中断');
    assert.equal(cardElement(finalStatusCard, 'zylos_answer'), undefined);
    const failureNotices = failed.calls
      .filter(([name]) => name === 'send')
      .map(([, payload]) => JSON.parse(payload.data.content))
      .filter(content => Object.hasOwn(content, 'text'));
    assert.equal(failureNotices.length, 1, 'the failure notice arrives as a new message');
    assert.equal(failureNotices[0].text, '⚠️ 回复暂时中断，消息已记录。');
  });
}));

test('can hide transient process UI behind a compact phase line while the answer streams separately', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    processDisplay: 'answer_only',
  });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'ProgressUpdated', { stage: 'executing' }),
      event(3, 'PublicReasoningDelta', { delta: '这段公开摘要也不应占用卡片。' }),
      event(4, 'OutputDelta', { delta: '答案正在逐步出现。' }),
    ],
  });

  const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.deepEqual(card.body.elements.map(element => element.element_id), ['zylos_phase']);
  assert.equal(card.body.elements[0].content, '正在生成回答');
  assert.equal(card.config.streaming_mode, true);
}));

test('keeps long completed answers free of extra copy actions', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'RunCompleted', { output: '这是一段需要方便复制的较长回答。'.repeat(12) }),
    ],
  });

  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(Buffer.byteLength(answerCard.config.summary.content, 'utf8') <= 120, true);
  assert.equal(answerCard.config.summary.content.endsWith('…'), true);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '这是一段需要方便复制的较长回答。'.repeat(12));
  assert.equal(answerCard.body.elements.some(element => element.element_id === 'zylos_copy'), false);
  assert.deepEqual(answerCard.body.elements.map(element => element.tag), ['markdown']);
}));

test('sends proactive text as the same completed response card without a placeholder', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const output = '主动汇报也应该使用统一的完成卡片。';

  const sent = await stream.sendCompleted({
    requestId: 'assistant.feishu.proactive.1',
    target: target(),
    output,
  });
  const replay = await stream.sendCompleted({
    requestId: 'assistant.feishu.proactive.1',
    target: target(),
    output,
  });

  assert.equal(sent.messageId, 'om_response_1');
  assert.equal(replay.replayed, true);
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);
  assert.equal(calls.filter(([name]) => name === 'convert').length, 0);
  const card = JSON.parse(calls.find(([name]) => name === 'send')[1].data.content);
  assert.equal(card.config.streaming_mode, false);
  assert.equal(card.config.summary.content, output);
  assert.equal(cardElement(card, 'zylos_phase'), undefined);
  assert.equal(cardElement(card, 'zylos_answer').content, output);
  assert.equal(card.body.elements.length, 1);
}));

test('persists proactive delivery intent and retries the same Feishu UUID after an unknown outcome', () => withState(async stateDirectory => {
  const attempts = [];
  let loseFirstResponse = true;
  const { client, calls } = createClient();
  const originalCreate = client.im.message.create;
  client.im.message.create = async payload => {
    attempts.push(payload.data.uuid);
    if (loseFirstResponse) {
      loseFirstResponse = false;
      throw new Error('response lost after Feishu accepted the card');
    }
    return originalCreate(payload);
  };
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const request = {
    requestId: 'c4.delivery.4821',
    target: target(),
    output: '稳定投递的主动消息',
  };

  await assert.rejects(
    stream.sendCompleted(request),
    error => error?.code === 'FEISHU_DELIVERY_OUTCOME_UNKNOWN',
  );
  const pending = JSON.parse(fs.readFileSync(
    path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))),
    'utf8',
  ));
  assert.equal(pending.delivery.status, 'pending');
  assert.equal(pending.output, request.output);

  const recovered = await stream.sendCompleted(request);
  assert.equal(recovered.replayed, false);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);
}));

test('uses one idempotent plain fallback only after Feishu explicitly rejects a proactive card', () => withState(async stateDirectory => {
  const { client, calls } = createClient({ interactiveFailure: true });
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });
  const request = {
    requestId: 'c4.delivery.explicit-reject',
    target: target(),
    output: '纯文本安全降级',
  };

  const delivered = await stream.sendCompleted(request);
  const replay = await stream.sendCompleted(request);
  const textSends = calls.filter(([, payload]) => Object.hasOwn(JSON.parse(payload.data.content), 'text'));

  assert.equal(delivered.mode, 'plain_text');
  assert.equal(replay.replayed, true);
  assert.equal(textSends.length, 1);
  assert.equal(JSON.parse(textSends[0][1].data.content).text, request.output);
}));

test('treats a completed pre-v2 state without delivery metadata as an already-sent replay', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const request = {
    requestId: 'assistant.feishu.legacy-completed',
    target: target(),
    output: '旧版已发送回答',
  };
  await stream.sendCompleted(request);
  const filePath = path.join(
    stateDirectory,
    fs.readdirSync(stateDirectory).find(name => name.endsWith('.json')),
  );
  const legacy = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  delete legacy.delivery;
  delete legacy.outputHash;
  delete legacy.terminalAt;
  delete legacy.terminalTombstone;
  legacy.output = request.output;
  fs.writeFileSync(filePath, `${JSON.stringify(legacy)}\n`);

  const replay = await stream.sendCompleted(request);
  assert.equal(replay.replayed, true);
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);
}));

test('streams public reasoning in its own card region without mixing it into the answer', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'PublicReasoningDelta', { delta: '先核对任务边界。\n' }),
      event(5, 'PublicReasoningDelta', { delta: '再验证关键数据。\n' }),
      event(6, 'OutputDelta', { delta: '这是答案。' }),
    ],
  });

  const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(card, 'zylos_answer'), undefined, 'the answer never mixes into the status card');
  assert.equal(cardElement(card, 'zylos_progress').header.title.content, '正在生成回答');
  assert.match(processDetail(card), /正在分析问题[\s\S]*正在生成回答/);
  assert.match(processDetail(card), /工作摘要/);
  assert.match(processDetail(card), /先核对任务边界。[\s\S]*再验证关键数据。/);
  assert.match(processDetail(card), /不含模型隐藏思维/);

  const persisted = JSON.parse(fs.readFileSync(
    fs.readdirSync(stateDirectory)
      .filter(name => name.endsWith('.json'))
      .map(name => path.join(stateDirectory, name))[0],
    'utf8',
  ));
  assert.equal(persisted.output, '这是答案。');
  assert.equal(persisted.publicReasoning, '先核对任务边界。\n再验证关键数据。\n');

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(7, 'RunCompleted', { output: '这是最终答案。' })],
  });
  const finalStatusCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(finalStatusCard.body.elements.some(element => element.element_id === 'zylos_progress'), false);
  const finalAnswerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(finalAnswerCard, 'zylos_answer').content, '这是最终答案。');
  const finalState = JSON.parse(fs.readFileSync(
    fs.readdirSync(stateDirectory)
      .filter(name => name.endsWith('.json'))
      .map(name => path.join(stateDirectory, name))[0],
    'utf8',
  ));
  assert.equal(finalState.publicReasoning, '');
  assert.deepEqual(finalState.progress, []);
  assert.equal(finalState.output, undefined);
  assert.match(finalState.outputHash, /^[a-f0-9]{64}$/);
  assert.equal(finalState.terminalTombstone, true);
  assert.equal(JSON.stringify(finalState).includes('这是最终答案。'), false);
}));

test('keeps a bounded, de-duplicated public progress trace across restart', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const first = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await first.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await first.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_trace' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'ProgressUpdated', { stage: 'reading' }),
      event(5, 'ProgressUpdated', { stage: 'reading' }),
    ],
  });
  const second = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await second.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(6, 'ProgressUpdated', { stage: 'querying' })],
  });

  const runningCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const trace = processDetail(runningCard);
  assert.equal((trace.match(/正在读取资料/g) || []).length, 1);
  assert.match(trace, /正在分析问题[\s\S]*正在读取资料[\s\S]*正在查询数据/);
  await second.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(7, 'RunCompleted', { output: '完成' })],
  });
  const finalCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(finalCard.body.elements.some(element => element.element_id === 'zylos_progress'), false);
}));

test('renders fixed public action progress without exposing model-authored summaries', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'ProgressUpdated', {
        stage: 'searching',
        action: 'search_sources',
        status: 'started',
        summary: 'private model text must not render',
      }),
      event(3, 'ProgressUpdated', {
        stage: 'searching',
        action: 'search_sources',
        status: 'completed',
        summary: 'another private model text must not render',
      }),
    ],
  });

  const runningCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const trace = processDetail(runningCard);
  assert.match(trace, /正在分析问题[\s\S]*正在查找相关信息[\s\S]*已找到相关信息/);
  assert.equal(JSON.stringify(runningCard).includes('private model text'), false);
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(4, 'RunCompleted', { output: '完成' })],
  });
  const finalCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(finalCard.body.elements.some(element => element.element_id === 'zylos_progress'), false);
}));

test('splits the delivered answer across new cards only when it exceeds one card', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    answerBytesPerCard: 300,
  });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target('group') });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'OutputDelta', { delta: 'x'.repeat(750) }),
    ],
  });
  assert.equal(calls.filter(([name]) => name === 'reply').length, 1, 'only the status card exists mid-stream');

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(5, 'RunCompleted', { output: 'x'.repeat(750) })],
  });
  const answerReplies = calls.filter(([name]) => name === 'reply').slice(1);
  assert.equal(answerReplies.length, 3, 'the overlong answer arrives as three new cards');
  const cards = answerReplies.map(([, payload]) => JSON.parse(payload.data.content));
  assert.equal(cards[0].body.elements[0].content.includes('续'), false);
  assert.match(cards[1].body.elements[0].content, /续 2/);
  assert.match(cards[2].body.elements[0].content, /续 3/);
}));

test('overlong output remains deliverable when CardKit conversion is unavailable', () => withState(async stateDirectory => {
  const { client, calls } = createClient({ conversion: false });
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    answerBytesPerCard: 300,
    logger: { warn() {} },
  });
  const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target('group') });
  assert.equal(opened.mode, 'ordinary_card');
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'RunCompleted', { output: '降级'.repeat(260) }),
    ],
  });
  assert.equal(calls.filter(([name]) => name === 'reply').length >= 3, true);
  assert.equal(calls.filter(([name]) => name === 'patch').length >= 2, true);
  assert.equal(calls.some(([name]) => name === 'update' || name === 'close'), false);
}));

test('never converts or patches delivered answer cards', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let conversionAttempts = 0;
  client.cardkit.v1.card.idConvert = async payload => {
    calls.push(['convert', payload]);
    conversionAttempts += 1;
    return conversionAttempts === 1
      ? { code: 0, data: { card_id: 'AA_initial' } }
      : { code: 230001, msg: 'deep card conversion unavailable' };
  };
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    answerBytesPerCard: 300,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target('group') });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'RunCompleted', { output: '混合深层卡片内容'.repeat(260) }),
    ],
  });

  const answerReplies = calls.filter(([name]) => name === 'reply').slice(1);
  assert.equal(answerReplies.length >= 2, true);
  const answerCards = answerReplies.map(([, payload]) => JSON.parse(payload.data.content));
  assert.equal(answerCards.every(card => cardElement(card, 'zylos_answer')), true);
  assert.equal(conversionAttempts, 1, 'only the status placeholder is converted to CardKit');
  assert.equal(calls.filter(([name]) => name === 'patch').length, 0, 'answer cards are never patched in place');
  assert.equal(calls.filter(([name]) => name === 'update').length, 1, 'only the terminal status card is updated');
}));

test('survives process restart and resumes from persisted sequence without duplicate send', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const first = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await first.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await first.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
    ],
  });
  const second = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await second.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(4, 'RunCompleted', { output: '重启后完成' })],
  });
  assert.equal(calls.filter(([name]) => name === 'send').length, 2, 'status placeholder plus one answer card');
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '重启后完成');
  assert.deepEqual(
    calls.filter(([name]) => name === 'update').map(([, payload]) => payload.data.sequence),
    [1, 2],
  );
}));

for (const completionPath of ['RunCompleted', 'completeWithFullAnswer()']) {
  test(`completed projection retries retain the original answer after a failed send via ${completionPath}`, () => withState(async stateDirectory => {
    const { client, calls } = createClient();
    let projectionUnavailable = true;
    let answerSendFailures = 0;
    const originalConvert = client.cardkit.v1.card.idConvert;
    client.cardkit.v1.card.idConvert = async payload => {
      if (projectionUnavailable) throw new Error('mock projection unavailable');
      return originalConvert(payload);
    };
    const originalPatch = client.im.v1.message.patch;
    client.im.v1.message.patch = async payload => {
      if (projectionUnavailable) throw new Error('mock projection unavailable');
      return originalPatch(payload);
    };
    for (const method of ['create', 'reply']) {
      const originalSend = client.im.message[method];
      client.im.message[method] = async payload => {
        const content = JSON.parse(payload.data.content);
        const isAnswer = content.body?.elements?.some(element => element.element_id === 'zylos_answer')
          || content.text === 'EXPECTED_COMPLETE_ANSWER';
        if (isAnswer && answerSendFailures > 0) {
          answerSendFailures -= 1;
          throw new Error('mock answer send failed once');
        }
        return originalSend(payload);
      };
    }

    const requestId = `assistant.feishu.projection-retry-${completionPath === 'RunCompleted' ? 'canonical' : 'compat'}`;
    const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0, logger: { warn() {} } });
    await stream.open({ requestId, target: target() });
    if (completionPath === 'RunCompleted') {
      await stream.apply({
        requestId,
        events: [eventFor(requestId, 1, 'RunCompleted', { output: 'EXPECTED_COMPLETE_ANSWER' })],
      });
    } else {
      await stream.completeWithFullAnswer({ requestId, output: 'EXPECTED_COMPLETE_ANSWER' });
    }
    assert.equal(readPersistedState(stateDirectory).terminalProjectionPending, true);

    projectionUnavailable = false;
    answerSendFailures = 1;
    const first = await createConversationResponseStream({ client, stateDirectory, throttleMs: 0, logger: { warn() {} } }).sweepExpired();
    const afterFirst = readPersistedState(stateDirectory);
    assert.equal(first.failed, 1);
    assert.equal(afterFirst.output, 'EXPECTED_COMPLETE_ANSWER');
    assert.equal(afterFirst.durableOutput, 'EXPECTED_COMPLETE_ANSWER');
    assert.equal(afterFirst.terminalProjectionPending, true);

    const second = await createConversationResponseStream({ client, stateDirectory, throttleMs: 0, logger: { warn() {} } }).sweepExpired();
    const afterSecond = readPersistedState(stateDirectory);
    const answers = calls.flatMap(([name, payload]) => {
      if (!['send', 'reply'].includes(name)) return [];
      const content = JSON.parse(payload.data.content);
      const answer = content.body?.elements?.find(element => element.element_id === 'zylos_answer')?.content;
      return answer === undefined ? [] : [answer];
    });
    assert.equal(second.failed, 0);
    assert.deepEqual(answers, ['EXPECTED_COMPLETE_ANSWER']);
    assert.equal(afterSecond.outputHash, createHash('sha256').update('EXPECTED_COMPLETE_ANSWER').digest('hex'));
    assert.equal(afterSecond.durableOutput, undefined);
    assert.equal(afterSecond.terminalProjectionPending, undefined);
    const third = await createConversationResponseStream({ client, stateDirectory, throttleMs: 0, logger: { warn() {} } }).sweepExpired();
    assert.equal(third.checked, 0);
  }));
}

test('retries the same terminal projection when CardKit close fails after the content update', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let closeAttempts = 0;
  client.cardkit.v1.card.settings = async payload => {
    calls.push(['close', payload]);
    closeAttempts += 1;
    return closeAttempts === 1
      ? { code: 230099, msg: 'temporary close failure' }
      : { code: 0 };
  };
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
    ],
  });

  await assert.rejects(
    stream.apply({
      requestId: 'assistant.feishu.om_1',
      events: [event(4, 'RunCompleted', { output: '可恢复终态' })],
    }),
    /temporary close failure/,
  );
  const retried = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(4, 'RunCompleted', { output: '可恢复终态' })],
  });

  assert.equal(retried.replayed, false);
  assert.equal(retried.status, 'completed');
  assert.equal(calls.filter(([name]) => name === 'close').length, 2);
}));

test('serializes worker updates with the compatibility full-answer process', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const originalUpdate = client.cardkit.v1.card.update;
  let enterUpdate;
  let releaseUpdate;
  const updateEntered = new Promise(resolve => { enterUpdate = resolve; });
  const updateGate = new Promise(resolve => { releaseUpdate = resolve; });
  client.cardkit.v1.card.update = async payload => {
    enterUpdate();
    await updateGate;
    return originalUpdate(payload);
  };
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  const progress = stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
    ],
  });
  await updateEntered;
  let compatibilityFinished = false;
  const compatibility = stream.completeWithFullAnswer({
    requestId: 'assistant.feishu.om_1',
    output: '并发兼容答案',
  }).then(result => {
    compatibilityFinished = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(compatibilityFinished, false);
  releaseUpdate();
  await Promise.all([progress, compatibility]);

  assert.deepEqual(
    calls.filter(([name]) => name === 'update').map(([, payload]) => payload.data.sequence),
    [1, 2],
  );
  assert.deepEqual(
    calls.filter(([name]) => name === 'close').map(([, payload]) => payload.data.sequence),
    [3],
  );
}));

test('falls back to plain text when interactive creation fails and sends one terminal answer', () => withState(async stateDirectory => {
  const { client, calls } = createClient({ interactiveFailure: true });
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0, logger: { warn() {} } });
  const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  assert.equal(opened.mode, 'plain_text');
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'RunCompleted', { output: '纯文本降级答案' }),
    ],
  });
  const textSends = calls.filter(([name, payload]) => {
    if (!['send', 'reply'].includes(name)) return false;
    const content = JSON.parse(payload.data.content);
    return Object.hasOwn(content, 'text');
  });
  assert.equal(textSends.length, 2);
  assert.equal(JSON.parse(textSends[1][1].data.content).text, '纯文本降级答案');
}));

test('does not send a second plain message when placeholder delivery has an unknown outcome', () => withState(async stateDirectory => {
  const attempts = [];
  let loseFirstResponse = true;
  const { client, calls } = createClient();
  const originalCreate = client.im.message.create;
  client.im.message.create = async payload => {
    attempts.push(payload.data.uuid);
    if (loseFirstResponse) {
      loseFirstResponse = false;
      throw new Error('socket closed after upload');
    }
    return originalCreate(payload);
  };
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });

  await assert.rejects(
    stream.open({ requestId: 'assistant.feishu.om_1', target: target() }),
    error => error?.code === 'FEISHU_DELIVERY_OUTCOME_UNKNOWN',
  );
  assert.equal(calls.filter(([name]) => name === 'send').length, 0);

  const recovered = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  assert.equal(recovered.replayed, false);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);
  const persisted = JSON.parse(fs.readFileSync(
    fs.readdirSync(stateDirectory).find(name => name.endsWith('.json'))
      ? path.join(stateDirectory, fs.readdirSync(stateDirectory).find(name => name.endsWith('.json')))
      : '',
    'utf8',
  ));
  assert.equal(persisted.delivery.status, 'sent');
}));

test('keeps the sent placeholder and repairs CardKit conversion without sending a second placeholder', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const originalConvert = client.cardkit.v1.card.idConvert;
  let conversionAttempts = 0;
  client.cardkit.v1.card.idConvert = async payload => {
    conversionAttempts += 1;
    if (conversionAttempts === 1) throw new Error('temporary conversion transport failure');
    return originalConvert(payload);
  };
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });

  const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  assert.equal(opened.mode, 'conversion_pending');
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);

  const applied = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
    ],
  });
  assert.equal(applied.status, 'started');
  assert.equal(conversionAttempts, 2);
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);
  assert.equal(calls.filter(([name]) => name === 'update').length, 1);
}));

test('repairs compatibility completion through the existing placeholder when CardKit conversion fails', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  client.cardkit.v1.card.idConvert = async payload => {
    calls.push(['convert', payload]);
    throw new Error('conversion transport remains unavailable');
  };
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });

  const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  assert.equal(opened.mode, 'conversion_pending');
  const completed = await stream.completeWithFullAnswer({
    requestId: 'assistant.feishu.om_1',
    output: '等待可靠事件投影的答案',
  });

  assert.equal(completed.handled, true);
  assert.equal(completed.pending, undefined);
  assert.equal(calls.filter(([name]) => name === 'send').length, 2, 'status placeholder plus one answer card');
  assert.equal(calls.filter(([name]) => name === 'patch').length, 2);
  const terminalStatusCard = JSON.parse(calls.filter(([name]) => name === 'patch').at(-1)[1].data.content);
  assert.equal(cardElement(terminalStatusCard, 'zylos_phase').content, '✅ 已完成');
  assert.equal(cardElement(terminalStatusCard, 'zylos_answer'), undefined);
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '等待可靠事件投影的答案');
}));

test('projects an explicit failure notice when C4 rejects while CardKit conversion fails', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  client.cardkit.v1.card.idConvert = async payload => {
    calls.push(['convert', payload]);
    throw new Error('conversion transport remains unavailable');
  };
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  const failed = await stream.fail({ requestId: 'assistant.feishu.om_1', retryable: true });

  assert.equal(failed.handled, true);
  assert.equal(failed.pending, undefined);
  const terminalStatusCard = JSON.parse(calls.filter(([name]) => name === 'patch').at(-1)[1].data.content);
  assert.equal(cardElement(terminalStatusCard, 'zylos_phase').content, '⚠️ 回复暂时中断');
  assert.equal(cardElement(terminalStatusCard, 'zylos_answer'), undefined);
  assert.doesNotMatch(JSON.stringify(terminalStatusCard), /没有可显示的回答/);
  const failureNotices = calls
    .filter(([name]) => name === 'send')
    .map(([, payload]) => JSON.parse(payload.data.content))
    .filter(content => Object.hasOwn(content, 'text'));
  assert.equal(failureNotices.length, 1);
  assert.equal(failureNotices[0].text, '⚠️ 回复暂时中断，消息已记录。');
}));

test('legacy full-answer completion finalizes the existing card and durable terminal replay is a no-op', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  const completed = await stream.completeWithFullAnswer({
    requestId: 'assistant.feishu.om_1',
    output: '兼容完整答案',
  });
  assert.equal(completed.handled, true);
  const compatibilityCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const compatibilityClose = JSON.parse(calls.filter(([name]) => name === 'close').at(-1)[1].data.settings);
  assert.equal(compatibilityCard.config.summary.content, '已完成');
  assert.equal(compatibilityClose.config.summary.content, '已完成');
  assert.equal(cardElement(compatibilityCard, 'zylos_phase').content, '✅ 已完成');
  assert.equal(cardElement(compatibilityCard, 'zylos_answer'), undefined);
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(answerCard.config.summary.content, '兼容完整答案');
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '兼容完整答案');
  const apiCallCount = calls.length;
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'RunCompleted', { output: '兼容完整答案' }),
    ],
  });
  assert.equal(calls.length, apiCallCount, 'durable replay must not reopen or duplicate a closed compatibility card');
}));

test('canonical Core completion corrects an earlier local ambiguous failure on the same card', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.fail({ requestId: 'assistant.feishu.om_1', retryable: true });
  const callsAfterLocalFailure = calls.length;

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
    ],
  });
  assert.equal(calls.length, callsAfterLocalFailure, 'nonterminal replay must not mutate a locally closed card');

  const completed = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(4, 'RunCompleted', { output: 'Core 的最终答案' })],
  });
  assert.equal(completed.status, 'completed');
  const finalUpdate = calls.filter(([name]) => name === 'update').at(-1)[1];
  const finalStatusCard = JSON.parse(finalUpdate.data.card.data);
  assert.equal(cardElement(finalStatusCard, 'zylos_phase').content, '✅ 已完成');
  assert.equal(cardElement(finalStatusCard, 'zylos_answer'), undefined);
  const answerCard = JSON.parse(calls.filter(([name]) => name === 'send').at(-1)[1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, 'Core 的最终答案');
}));

test('canonical Core completion corrects an earlier local failure in plain-text fallback', () => withState(async stateDirectory => {
  const { client, calls } = createClient({ interactiveFailure: true });
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.fail({ requestId: 'assistant.feishu.om_1', retryable: true });

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'RunCompleted', { output: 'Core 的纯文本最终答案' }),
    ],
  });

  const texts = calls.flatMap(([, payload]) => {
    const content = JSON.parse(payload.data?.content || '{}');
    return typeof content.text === 'string' ? [content.text] : [];
  });
  assert.deepEqual(texts, [
    '已接收，正在处理…',
    '⚠️ 回复暂时中断，消息已记录。',
    'Core 的纯文本最终答案',
  ]);
}));

test('renders one recorded-message notice for a compatibility failure', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });

  await stream.fail({ requestId: 'assistant.feishu.om_1', retryable: true });

  const terminalStatusCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(terminalStatusCard.config.summary.content, '⚠️ 回复暂时中断');
  assert.equal(cardElement(terminalStatusCard, 'zylos_phase').content, '⚠️ 回复暂时中断');
  assert.equal(cardElement(terminalStatusCard, 'zylos_answer'), undefined);
  assert.doesNotMatch(JSON.stringify(terminalStatusCard), /本次处理未完成|本次回复未生成|重新发送/);
  const failureNotices = calls
    .filter(([name]) => name === 'send')
    .map(([, payload]) => JSON.parse(payload.data.content))
    .filter(content => Object.hasOwn(content, 'text'));
  assert.equal(failureNotices.length, 1, 'one recorded-message notice as a new message');
  assert.equal(failureNotices[0].text, '⚠️ 回复暂时中断，消息已记录。');
}));

test('retries a deferred terminal projection after both CardKit conversion and patch fail', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let patchFailures = 1;
  client.cardkit.v1.card.idConvert = async payload => {
    calls.push(['convert', payload]);
    throw new Error('conversion transport remains unavailable');
  };
  client.im.v1.message.patch = async payload => {
    calls.push(['patch', payload]);
    if (patchFailures > 0) {
      patchFailures -= 1;
      throw new Error('patch transport remains unavailable');
    }
    return { code: 0 };
  };
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  const deferred = await stream.fail({ requestId: 'assistant.feishu.om_1', retryable: true });
  assert.equal(deferred.pending, true);

  const repaired = await stream.apply({ requestId: 'assistant.feishu.om_1', events: [] });
  assert.equal(repaired.repaired, true);
  const terminalStatusCard = JSON.parse(calls.filter(([name]) => name === 'patch').at(-1)[1].data.content);
  assert.equal(cardElement(terminalStatusCard, 'zylos_phase').content, '⚠️ 回复暂时中断');
  assert.equal(cardElement(terminalStatusCard, 'zylos_answer'), undefined);
  const failureNotices = calls
    .filter(([name]) => name === 'send')
    .map(([, payload]) => JSON.parse(payload.data.content))
    .filter(content => Object.hasOwn(content, 'text'));
  assert.equal(failureNotices.length, 1);
  assert.equal(failureNotices[0].text, '⚠️ 回复暂时中断，消息已记录。');
}));

test('legacy compatibility completion cannot overwrite an existing terminal result', () => withState(async stateDirectory => {
  const { client } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.completeWithFullAnswer({
    requestId: 'assistant.feishu.om_1',
    output: '第一个终态答案',
  });

  await assert.rejects(
    stream.completeWithFullAnswer({
      requestId: 'assistant.feishu.om_1',
      output: '冲突的第二个答案',
    }),
    error => error?.code === 'ASSISTANT_TERMINAL_CONFLICT',
  );
}));

test('ignores and diagnoses a higher-sequence event that arrives after canonical terminal state', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const warnings = [];
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn(message, details) { warnings.push([message, details]); } },
  });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunStarted'),
      event(3, 'RunCompleted', { output: '不可变终态' }),
    ],
  });
  const callsAtTerminal = calls.length;

  const late = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(4, 'OutputDelta', { delta: '迟到且不得覆盖' })],
  });

  assert.deepEqual(late, {
    handled: true,
    ignored: true,
    reason: 'terminal_state',
    status: 'completed',
  });
  assert.equal(calls.length, callsAtTerminal);
  assert.deepEqual(warnings, [[
    'Ignored response event after terminal state',
    {
      requestId: 'assistant.feishu.om_1',
      status: 'completed',
      lastEventSequence: 3,
      receivedSequences: [4],
    },
  ]]);
}));

test('preferPlainPlaceholder opens with a plain receipt and delivers the answer as a separate new message (issue #57)', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let flagged = false;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    preferPlainPlaceholder: () => {
      // Getter form: read once at open to emulate hot-reloaded config.
      return flagged;
    },
  });

  // Getter false before open: ordinary interactive card (existing behavior).
  assert.equal(flagged, false);
  flagged = true; // admin toggles useMarkdownCard off before the intake open.

  const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  assert.equal(opened.mode, 'plain_text');

  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'AssistantRequestAccepted', { sourceId: 'om_1' }),
      event(2, 'RunQueued'),
      event(3, 'RunStarted'),
      event(4, 'ProgressUpdated', { stage: 'reading' }),
      event(5, 'OutputDelta', { delta: '半截' }),
      event(6, 'RunCompleted', { output: '纯文本完整答案' }),
    ],
  });

  const textSends = calls.filter(([name]) => name === 'send' || name === 'reply').filter(([, payload]) => {
    const content = JSON.parse(payload.data.content);
    return Object.hasOwn(content, 'text');
  });
  assert.equal(textSends.length, 2, 'receipt and answer are two new messages');
  assert.equal(JSON.parse(textSends[0][1].data.content).text, '已接收，正在处理…');
  assert.equal(JSON.parse(textSends[1][1].data.content).text, '纯文本完整答案');

  assert.equal(calls.filter(([name]) => ['convert', 'update', 'close'].includes(name)).length, 0,
    'plain mode never touches CardKit or patches a card in place');
}));

test('degrades a rejected final answer card to one plain segment message', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let interactiveSends = 0;
  const originalCreate = client.im.message.create;
  client.im.message.create = async payload => {
    const content = JSON.parse(payload.data.content);
    if (content.schema === '2.0') {
      interactiveSends += 1;
      if (interactiveSends > 1) {
        return { code: 230001, msg: 'interactive unavailable' };
      }
    }
    return originalCreate(payload);
  };
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    logger: { warn() {} },
  });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [
      event(1, 'RunStarted'),
      event(2, 'RunCompleted', { output: '卡片被拒后的答案' }),
    ],
  });

  const textSends = calls
    .filter(([name]) => name === 'send')
    .map(([, payload]) => JSON.parse(payload.data.content))
    .filter(content => Object.hasOwn(content, 'text'));
  assert.equal(textSends.length, 1, 'the rejected answer card degrades to one plain message');
  assert.equal(textSends[0].text, '卡片被拒后的答案');
  const replay = await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(2, 'RunCompleted', { output: '卡片被拒后的答案' })],
  });
  assert.equal(replay.replayed, true, 'the durable terminal replay must not resend the degraded answer');
  assert.equal(calls.filter(([name]) => name === 'send').length, 2);
}));

test('open() renders a custom initial phase for a task status card', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  const opened = await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '📋 马上创建飞书任务…',
  });
  assert.equal(opened.handled, true);

  const initialCard = JSON.parse(calls.find(([name]) => name === 'send')[1].data.content);
  assert.equal(cardElement(initialCard, 'zylos_phase').content, '📋 马上创建飞书任务…');
  assert.equal(cardElement(initialCard, 'zylos_answer'), undefined);
  assert.equal(initialCard.config.streaming_mode, true);
}));

test('explicit plain preference sends completed replies as text and replays without duplicate delivery', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, preferPlainPlaceholder: true });
  const request = { requestId: 'plain-completed', target: target(), output: 'Keep this reply plain.' };
  const sent = await stream.sendCompleted(request);
  const replay = await stream.sendCompleted(request);
  assert.equal(sent.mode, 'plain_text');
  assert.equal(replay.replayed, true);
  const sends = calls.filter(([name]) => name === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0][1].data.msg_type, 'text');
  assert.equal(JSON.parse(sends[0][1].data.content).text, request.output);
  assert.ok(sends[0][1].data.uuid);
  assert.equal(calls.some(([name]) => ['convert','update','close'].includes(name)), false);
}));

test('plain completed delivery retries its persisted UUID even after the preference changes', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const send = client.im.message.create;
  const attempts = [];
  client.im.message.create = async payload => {
    attempts.push(payload.data);
    if (attempts.length === 1) throw new Error('network outcome unknown');
    return send(payload);
  };
  let plain = true;
  const stream = createConversationResponseStream({ client, stateDirectory, preferPlainPlaceholder: () => plain });
  const request = { requestId: 'plain-completed-retry', target: target(), output: 'One logical plain reply.' };
  await assert.rejects(stream.sendCompleted(request), /network outcome unknown/);
  plain = false;
  await stream.sendCompleted(request);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].uuid, attempts[1].uuid);
  assert.equal(attempts[1].msg_type, 'text');
  await stream.sendCompleted({ ...request, requestId: 'new-card-request' });
  assert.equal(calls.at(-1)[1].data.msg_type, 'interactive');
}));

test('plain preference opens a text receipt and persists the configured reason (issues #61 #62)', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0, preferPlainPlaceholder: true });
  const opened = await stream.open({ requestId: 'assistant.feishu.om_plain_open', target: target() });
  assert.equal(opened.mode, 'plain_text');
  const sends = calls.filter(([name]) => name === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0][1].data.msg_type, 'text');
  const state = readPersistedState(stateDirectory);
  assert.equal(state.delivery.kind, 'plain_placeholder');
  assert.equal(state.delivery.reason, 'configured');

  // The final answer must stay plain too — a plain receipt never turns into
  // a card answer on the completed-delivery path (issue #61 follow-up).
  await stream.completeWithFullAnswer({ requestId: 'assistant.feishu.om_plain_open', output: '最终答案，保持纯文本。' });
  assert.equal(calls.some(([, payload]) => payload.data?.msg_type === 'interactive'), false);
  const answerIndex = calls.findIndex(([, payload]) => payload.data?.msg_type === 'text'
    && JSON.parse(payload.data.content).text === '最终答案，保持纯文本。');
  const recallIndex = calls.findIndex(([name]) => name === 'recall');
  assert.ok(answerIndex !== -1);
  assert.ok(recallIndex > answerIndex, 'the temporary plain receipt is recalled only after the answer is delivered');
}));

test('default opening persists an interactive placeholder without a plain reason (issue #61)', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const opened = await stream.open({ requestId: 'assistant.feishu.om_card_open', target: target() });
  assert.equal(opened.mode, 'cardkit');
  const sends = calls.filter(([name]) => name === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0][1].data.msg_type, 'interactive');
  const state = readPersistedState(stateDirectory);
  assert.equal(state.delivery.kind, 'interactive_placeholder');
  assert.equal(state.delivery.reason, undefined);
}));

test('a rejected interactive placeholder degrades to a plain delivery marked degraded with evidence (issue #62)', () => withState(async stateDirectory => {
  const { client, calls } = createClient({ interactiveFailure: true });
  const baseCreate = client.im.message.create;
  let persistedDuringFallback = null;
  client.im.message.create = async payload => {
    if (payload.data?.msg_type === 'text') {
      // Observed while the fallback plain send is in flight: the degrade swap
      // must already persist both the reason and the rejection evidence.
      persistedDuringFallback = readPersistedState(stateDirectory);
    }
    return baseCreate(payload);
  };
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const opened = await stream.open({ requestId: 'assistant.feishu.om_degrade', target: target() });
  assert.equal(opened.mode, 'plain_text');
  const sends = calls.filter(([name]) => name === 'send');
  assert.equal(sends[0][1].data.msg_type, 'interactive');
  assert.equal(sends[1][1].data.msg_type, 'text');
  assert.equal(persistedDuringFallback.delivery.reason, 'degraded');
  assert.equal(persistedDuringFallback.delivery.lastError, 'interactive unavailable');
  const state = readPersistedState(stateDirectory);
  assert.equal(state.delivery.kind, 'plain_placeholder');
  assert.equal(state.delivery.reason, 'degraded');
  assert.equal(state.delivery.lastError, undefined);
}));

test('configured and degraded plain placeholders share one idempotency uuid (issue #62)', () => withState(async configuredDirectory => {
  const degradedDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-response-stream-'));
  try {
    const configured = createConversationResponseStream({
      client: createClient().client,
      stateDirectory: configuredDirectory,
      preferPlainPlaceholder: true,
    });
    await configured.open({ requestId: 'assistant.feishu.om_provenance', target: target() });
    const degraded = createConversationResponseStream({
      client: createClient({ interactiveFailure: true }).client,
      stateDirectory: degradedDirectory,
    });
    await degraded.open({ requestId: 'assistant.feishu.om_provenance', target: target() });
    const configuredState = readPersistedState(configuredDirectory);
    const degradedState = readPersistedState(degradedDirectory);
    assert.equal(configuredState.delivery.kind, 'plain_placeholder');
    assert.equal(configuredState.delivery.reason, 'configured');
    assert.equal(degradedState.delivery.kind, 'plain_placeholder');
    assert.equal(degradedState.delivery.reason, 'degraded');
    // One idempotency key for both causes: a requestId that traverses
    // "opened as a card, then degraded" and "opened plain" must collapse onto
    // the same uuid instead of producing two messages (issue #62 forbids
    // splitting it).
    assert.equal(configuredState.delivery.uuid, degradedState.delivery.uuid);
  } finally {
    fs.rmSync(degradedDirectory, { recursive: true, force: true });
  }
}));

for (const mode of ['cardkit', 'ordinary', 'plain']) {
  test(`DM ${mode} status and all final segments quote the same source inline`, () => withState(async stateDirectory => {
    const {client, calls} = createClient({conversion: mode !== 'ordinary'});
    const stream = createConversationResponseStream({client, stateDirectory, preferPlainPlaceholder: mode === 'plain', answerBytesPerCard: 256});
    await stream.open({requestId: 'assistant.feishu.om_1', target: {...target(), replyToMessageId: 'om_trigger'}});
    await stream.completeWithFullAnswer({requestId: 'assistant.feishu.om_1', output: 'x'.repeat(600)});
    const replies = calls.filter(([name]) => name === 'reply');
    assert.equal(replies.length, mode === 'plain' ? 2 : 4);
    for (const [,payload] of replies) {
      assert.equal(payload.path.message_id, 'om_trigger');
      assert.equal(payload.data.reply_in_thread, false);
    }
    assert.equal(calls.filter(([name]) => name === 'send').length, 0);
    const before = calls.length;
    const restarted = createConversationResponseStream({client, stateDirectory});
    await restarted.completeWithFullAnswer({requestId: 'assistant.feishu.om_1', output: 'x'.repeat(600)});
    assert.equal(calls.length, before);
  }));
}

test('topic DM status and final answer stay inside the source thread', () => withState(async stateDirectory => {
  const {client, calls} = createClient();
  const stream = createConversationResponseStream({client, stateDirectory});
  await stream.open({
    requestId: 'assistant.feishu.om_topic',
    target: { ...target(), replyToMessageId: 'om_topic_parent', replyInThread: true },
  });
  await stream.completeWithFullAnswer({ requestId: 'assistant.feishu.om_topic', output: 'topic answer' });
  const replies = calls.filter(([name]) => name === 'reply');
  assert.equal(replies.length, 2);
  for (const [,payload] of replies) {
    assert.equal(payload.path.message_id, 'om_topic_parent');
    assert.equal(payload.data.reply_in_thread, true);
  }
  assert.equal(calls.filter(([name]) => name === 'send').length, 0);
}));

test('explicitly rejected DM quotes fall back to base send for status and answer', () => withState(async stateDirectory => {
  const {client, calls} = createClient();
  client.im.message.reply = async payload => { calls.push(['rejected-reply', payload]); return {code: 230011, msg: 'source recalled'}; };
  const stream = createConversationResponseStream({client, stateDirectory});
  await stream.open({requestId: 'assistant.feishu.om_1', target: {...target(), replyToMessageId: 'om_gone'}});
  await stream.completeWithFullAnswer({requestId: 'assistant.feishu.om_1', output: 'answer'});
  assert.equal(calls.filter(([name]) => name === 'send').length, 2);
  assert.equal(calls.filter(([name]) => name === 'rejected-reply').length, 2);
}));

test('unknown DM quote outcome does not create a duplicate base message', () => withState(async stateDirectory => {
  const {client, calls} = createClient();
  client.im.message.reply = async () => { throw new Error('socket timeout'); };
  const stream = createConversationResponseStream({client, stateDirectory});
  await assert.rejects(stream.open({requestId: 'assistant.feishu.om_1', target: {...target(), replyToMessageId: 'om_trigger'}}), /socket timeout/);
  assert.equal(calls.filter(([name]) => name === 'send').length, 0);
}));

// Issue #73: successful temporary receipts disappear only after the answer is safe.
for (const mode of ['cardkit', 'ordinary', 'plain', 'plain-fallback']) {
  test(`recalls ${mode} status after final delivery and preserves replay idempotency`, () => withState(async stateDirectory => {
    const { client, calls } = createClient({ conversion: mode !== 'ordinary', interactiveFailure: mode === 'plain-fallback' });
    const options = { client, stateDirectory, preferPlainPlaceholder: mode === 'plain', throttleMs: 0, logger: { warn() {} } };
    let stream = createConversationResponseStream(options);
    const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target('group') });
    const events = [event(1, 'RunCompleted', { output: '最终结果' })];
    await stream.apply({ requestId: 'assistant.feishu.om_1', events });
    const recalls = calls.filter(([name]) => name === 'recall');
    assert.deepEqual(recalls, [['recall', { path: { message_id: opened.messageId } }]]);
    assert.equal(calls.at(-1)[0], 'recall', 'answer and stream closure precede recall');
    const before = calls.length;
    stream = createConversationResponseStream(options);
    await stream.apply({ requestId: 'assistant.feishu.om_1', events });
    await stream.sweepExpired();
    assert.equal(calls.length, before, 'restart and replay do not resend or recall again');
  }));
}

test('partial/unknown answer delivery keeps status until all segments are acknowledged', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, answerBytesPerCard: 256, throttleMs: 0 });
  const opened = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  const send = client.im.message.create;
  let part = 0;
  client.im.message.create = async payload => {
    part += 1;
    if (part === 2) throw new Error('unknown delivery outcome');
    return send(payload);
  };
  const events = [event(1, 'RunCompleted', { output: 'x'.repeat(700) })];
  await assert.rejects(stream.apply({ requestId: 'assistant.feishu.om_1', events }), /unknown delivery outcome/);
  assert.equal(calls.filter(([name]) => name === 'recall').length, 0);
  await stream.apply({ requestId: 'assistant.feishu.om_1', events });
  assert.equal(calls.filter(([name]) => name === 'send').length, 4, 'placeholder plus three acknowledged answer parts');
  assert.deepEqual(calls.at(-1), ['recall', { path: { message_id: opened.messageId } }]);
}));

for (const recoveredCode of [0, 230011, 'http-already-recalled']) {
  test(`cleanup retries survive restart without redelivery (recall response ${recoveredCode})`, () => withState(async stateDirectory => {
    const { client, calls } = createClient();
    let now = 1000;
    let attempts = 0;
    client.im.message.delete = async payload => {
      calls.push(['recall', payload]);
      if (++attempts === 1) throw new Error('lost recall response');
      if (recoveredCode === 'http-already-recalled') {
        const error = new Error('already recalled');
        error.response = { data: { code: 230011 } };
        throw error;
      }
      return { code: recoveredCode };
    };
    const options = { client, stateDirectory, clock: () => now, throttleMs: 0, logger: { warn() {} } };
    let stream = createConversationResponseStream(options);
    await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
    await stream.apply({ requestId: 'assistant.feishu.om_1', events: [event(1, 'RunCompleted', { output: '结果' })] });
    const sends = calls.filter(([name]) => name === 'send').length;
    stream = createConversationResponseStream(options);
    await stream.sweepExpired();
    assert.equal(attempts, 1, 'backoff survives restart');
    now += 30_000;
    await stream.sweepExpired();
    now += 30_000;
    await stream.sweepExpired();
    assert.equal(attempts, 2);
    assert.equal(calls.filter(([name]) => name === 'send').length, sends);
  }));
}

test('recall permission errors are bounded and do not fail successful delivery', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  let now = 1000;
  let attempts = 0;
  client.im.message.delete = async () => { attempts += 1; return { code: 230027, msg: 'permission denied' }; };
  const stream = createConversationResponseStream({ client, stateDirectory, clock: () => now, logger: { warn() {} } });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.completeWithFullAnswer({ requestId: 'assistant.feishu.om_1', output: '结果' });
  for (let n = 0; n < 8; n++) { now += 30_000; await stream.sweepExpired(); }
  assert.equal(attempts, 5);
  assert.equal(calls.filter(([name]) => name === 'send').length, 2);
}));

test('failure and another active request keep their own status messages', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory });
  const first = await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.open({ requestId: 'assistant.feishu.om_2', target: target() });
  await stream.fail({ requestId: 'assistant.feishu.om_1' });
  assert.equal(calls.filter(([name]) => name === 'recall').length, 0);
  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [event(1, 'RunCompleted', { output: '修复后的结果' })] });
  assert.deepEqual(calls.filter(([name]) => name === 'recall'), [['recall', { path: { message_id: first.messageId } }]]);
}));

test('canonical correction delivers its answer without patching an already recalled card', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory });
  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.completeWithFullAnswer({ requestId: 'assistant.feishu.om_1', output: '兼容答案' });
  client.cardkit.v1.card.update = async () => { throw new Error('cannot update recalled card'); };
  await stream.apply({ requestId: 'assistant.feishu.om_1', events: [event(1, 'RunFailed', { retryable: true })] });
  assert.equal(calls.filter(([name]) => name === 'recall').length, 1);
  const lastAnswer = calls.filter(([name]) => name === 'send').at(-1)[1];
  assert.match(JSON.parse(lastAnswer.data.content).text, /回复暂时中断/);
}));

test('a task stream renders task lifecycle phases in place', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '📋 马上创建飞书任务…',
    streamKind: 'task',
  });
  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [eventFor('assistant.feishu.om_task', 1, 'AssistantRequestAccepted')],
  });
  const acceptedCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(acceptedCard, 'zylos_phase').content, '📋 任务已登记');

  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [eventFor('assistant.feishu.om_task', 2, 'RunStarted')],
  });
  const startedCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(startedCard, 'zylos_progress').header.title.content, '🚀 任务执行中');

  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [
      eventFor('assistant.feishu.om_task', 3, 'ProgressUpdated', {
        stage: 'executing',
        action: 'execute_operation',
        status: 'started',
      }),
    ],
  });
  const runningCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(runningCard, 'zylos_progress').header.title.content, '正在执行所需操作');
  assert.match(processDetail(runningCard), /正在分析问题/);
  assert.equal(cardElement(runningCard, 'zylos_answer'), undefined);
}));

test('task review progress renders submission and awaiting-review phases', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });
  const requestId = 'assistant.feishu.om_task_review';
  await stream.open({ requestId, target: target(), streamKind: 'task' });
  await stream.apply({ requestId, events: [
    eventFor(requestId, 1, 'AssistantRequestAccepted'),
    eventFor(requestId, 2, 'RunStarted'),
  ] });
  for (const [sequence, status, expected] of [
    [3, 'started', '正在提交任务验收'],
    [4, 'completed', '📋 待验收'],
  ]) {
    // Core publicProgressForRuntimeTool(task-review-notify) wire contract.
    await stream.apply({ requestId, events: [eventFor(requestId, sequence, 'ProgressUpdated', {
      stage: 'communicating', action: 'task_review', status,
    })] });
    const card = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
    assert.equal(cardElement(card, 'zylos_progress').header.title.content, expected);
    assert.doesNotMatch(processDetail(card), /正在处理通信/);
  }
}));

test('task completion delivers the result as a new card and recalls the temporary status', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  const opened = await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '📋 马上创建飞书任务…',
    streamKind: 'task',
  });
  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [
      eventFor('assistant.feishu.om_task', 1, 'AssistantRequestAccepted'),
      eventFor('assistant.feishu.om_task', 2, 'RunStarted'),
      eventFor('assistant.feishu.om_task', 3, 'RunCompleted', { output: '✅ 任务「编译发布」已完成。' }),
    ],
  });

  const statusId = opened.messageId;
  const closed = calls.filter(([name]) => name === 'close');
  assert.equal(closed.length, 1, 'the temporary status card is closed at the terminal');
  const answerSends = calls.filter(([name]) => name === 'send').slice(-1);
  assert.equal(answerSends.length, 1, 'the task result arrives as exactly one new card message');
  assert.equal(calls.filter(([name]) => name === 'send').length, 2, 'open placeholder + answer card only');
  const answerCard = JSON.parse(answerSends[0][1].data.content);
  assert.equal(cardElement(answerCard, 'zylos_answer').content, '✅ 任务「编译发布」已完成。');
  assert.deepEqual(calls.filter(([name]) => name === 'recall'), [['recall', { path: { message_id: statusId } }]]);
  const replay = await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [eventFor('assistant.feishu.om_task', 3, 'RunCompleted', { output: '✅ 任务「编译发布」已完成。' })],
  });
  assert.equal(replay.replayed, true);
  assert.equal(calls.filter(([name]) => name === 'send').length, 2, 'a replay never re-sends the task result');
}));

test('task cancellation renders the cancelled phase and notifies with a plain message', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '📋 马上创建飞书任务…',
    streamKind: 'task',
  });
  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [
      eventFor('assistant.feishu.om_task', 1, 'AssistantRequestAccepted'),
      eventFor('assistant.feishu.om_task', 2, 'RunStarted'),
      eventFor('assistant.feishu.om_task', 3, 'RunFailed', { code: 'TASK_CANCELLED', retryable: false }),
    ],
  });

  const statusCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const panel = cardElement(statusCard, 'zylos_progress');
  const phase = panel ? panel.header.title.content : cardElement(statusCard, 'zylos_phase').content;
  assert.equal(phase, '🚫 任务已取消');
  const notice = calls.filter(([name]) => name === 'send').at(-1)[1];
  assert.equal(notice.data.msg_type, 'text');
  assert.equal(JSON.parse(notice.data.content).text, '任务已取消。');
  assert.equal(calls.filter(([name]) => name === 'recall').length, 0);
}));

test('a failed task run notifies with task failure wording, distinct from chat failures', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '📋 马上创建飞书任务…',
    streamKind: 'task',
  });
  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [
      eventFor('assistant.feishu.om_task', 1, 'RunStarted'),
      eventFor('assistant.feishu.om_task', 2, 'RunFailed', { code: 'RUN_STALE_AFTER_RESTART', retryable: true }),
    ],
  });

  const statusCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const phase = cardElement(statusCard, 'zylos_progress')?.header.title.content
    ?? cardElement(statusCard, 'zylos_phase').content;
  assert.equal(phase, '⚠️ 任务暂时中断');
  const notice = calls.filter(([name]) => name === 'send').at(-1)[1];
  assert.equal(JSON.parse(notice.data.content).text, '⚠️ 任务暂时中断，请留意后续通知。');
}));

test('chat streams keep their historical phases and failure wording', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({ requestId: 'assistant.feishu.om_1', target: target() });
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(1, 'AssistantRequestAccepted')],
  });

  const acceptedCard = JSON.parse(calls.filter(([name]) => name === 'update')[0][1].data.card.data);
  assert.equal(cardElement(acceptedCard, 'zylos_phase').content, '✅ 已接收');
  await stream.apply({
    requestId: 'assistant.feishu.om_1',
    events: [event(2, 'RunFailed', { retryable: false })],
  });
  const failedCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  assert.equal(cardElement(failedCard, 'zylos_phase').content, '⚠️ 回复中断');
  const notice = calls.filter(([name]) => name === 'send').at(-1)[1];
  assert.equal(JSON.parse(notice.data.content).text, '⚠️ 回复中断，消息已记录。');
}));

test('a task receipt upgrades a lazily opened chat-kind stream without resending the card', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({ client, stateDirectory, throttleMs: 0 });

  await stream.open({ requestId: 'assistant.feishu.om_task', target: target() });
  assert.equal(calls.filter(([name]) => name === 'send').length, 1);
  const upgraded = await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '📋 马上创建飞书任务…',
    streamKind: 'task',
  });
  assert.equal(upgraded.replayed, true);
  assert.equal(calls.filter(([name]) => name === 'send').length, 1, 'the upgrade must never send a second card');

  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [eventFor('assistant.feishu.om_task', 1, 'RunStarted')],
  });
  const runningCard = JSON.parse(calls.filter(([name]) => name === 'update').at(-1)[1].data.card.data);
  const panel = cardElement(runningCard, 'zylos_progress');
  assert.equal(panel.header.title.content, '🚀 任务执行中');
  const persisted = readPersistedState(stateDirectory);
  assert.equal(persisted.kind, 'task');
}));

test('task streams observe their own longer timeout window', () => withState(async stateDirectory => {
  const { client } = createClient();
  let now = 1_000;
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    clock: () => now,
    throttleMs: 0,
    queuedTimeoutMs: 1_000,
    taskQueuedTimeoutMs: 1_000_000,
    logger: { warn() {} },
  });

  await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    streamKind: 'task',
  });
  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [eventFor('assistant.feishu.om_task', 1, 'RunQueued')],
  });

  now = 2_001;
  const result = await stream.apply({ requestId: 'assistant.feishu.om_task', events: [] });
  assert.equal(result.reason, undefined, 'the chat queued window must not time out a task stream');
  assert.equal(result.status, 'queued');
}));

test('a plain-mode task receipt opens with the original plain receipt text', () => withState(async stateDirectory => {
  const { client, calls } = createClient();
  const stream = createConversationResponseStream({
    client,
    stateDirectory,
    throttleMs: 0,
    preferPlainPlaceholder: true,
  });

  await stream.open({
    requestId: 'assistant.feishu.om_task',
    target: target(),
    initialPhase: '已登记任务：编译发布',
    streamKind: 'task',
  });
  const receipt = calls.filter(([name]) => name === 'send')[0][1];
  assert.equal(receipt.data.msg_type, 'text');
  assert.equal(JSON.parse(receipt.data.content).text, '已登记任务：编译发布');

  await stream.apply({
    requestId: 'assistant.feishu.om_task',
    events: [
      eventFor('assistant.feishu.om_task', 1, 'AssistantRequestAccepted'),
      eventFor('assistant.feishu.om_task', 2, 'RunCompleted', { output: '✅ 任务「编译发布」已完成。' }),
    ],
  });
  const sends = calls.filter(([name]) => name === 'send');
  assert.equal(sends.length, 2);
  assert.equal(JSON.parse(sends[1][1].data.content).text, '✅ 任务「编译发布」已完成。');

  await stream.open({
    requestId: 'assistant.feishu.om_chat',
    target: target(),
  });
  const chatPlaceholder = calls.filter(([name]) => name === 'send').at(-1)[1];
  assert.equal(JSON.parse(chatPlaceholder.data.content).text, '已接收，正在处理…');
}));
