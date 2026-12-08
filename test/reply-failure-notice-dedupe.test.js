import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createFailureNoticeDeduper,
  createFailureNoticeUuid,
  sendDeduplicatedFailureNotice,
} from '../src/lib/reply-failure-notice-dedupe.js';

test('claims an in-flight failure notice and commits request/cooldown only after delivery', () => {
  let now = 1_000;
  const deduper = createFailureNoticeDeduper({ cooldownMs: 30_000, clock: () => now });

  assert.equal(
    createFailureNoticeUuid({ requestId: 'req-1', conversationId: 'topic-1' }),
    createFailureNoticeUuid({ requestId: 'req-1', conversationId: 'topic-1' }),
    'the platform idempotency key survives process restarts',
  );
  const first = deduper.claim({ requestId: 'req-1', conversationId: 'topic-1' });
  assert.ok(first);
  assert.equal(deduper.claim({ requestId: 'req-1', conversationId: 'topic-1' }), null);
  assert.equal(deduper.claim({ requestId: 'req-2', conversationId: 'topic-1' }), null);
  first.commit();
  const otherConversation = deduper.claim({ requestId: 'req-1', conversationId: 'topic-2' });
  assert.ok(otherConversation);
  otherConversation.release();

  now += 30_000;
  const second = deduper.claim({ requestId: 'req-2', conversationId: 'topic-1' });
  assert.ok(second);
  second.commit();
  assert.equal(deduper.claim({ requestId: 'req-2', conversationId: 'topic-1' }), null);
});

test('releases request and conversation reservations after an undelivered send', async () => {
  let now = 1_000;
  const deduper = createFailureNoticeDeduper({ cooldownMs: 30_000, clock: () => now });
  const uuids = [];

  assert.equal(await sendDeduplicatedFailureNotice({
    deduper,
    requestId: 'req-1',
    conversationId: 'topic-1',
    send: async uuid => { uuids.push(uuid); return false; },
  }), false);
  assert.equal(await sendDeduplicatedFailureNotice({
    deduper,
    requestId: 'req-2',
    conversationId: 'topic-1',
    send: async uuid => { uuids.push(uuid); return true; },
  }), true);
  assert.equal(await sendDeduplicatedFailureNotice({
    deduper,
    requestId: 'req-1',
    conversationId: 'topic-1',
    send: async uuid => { uuids.push(uuid); return true; },
  }), false, 'a successful send starts the conversation cooldown');

  now += 30_000;
  assert.equal(await sendDeduplicatedFailureNotice({
    deduper,
    requestId: 'req-1',
    conversationId: 'topic-1',
    send: async uuid => { uuids.push(uuid); return true; },
  }), true);
  assert.equal(uuids[0], uuids[2], 'retries reuse the deterministic Feishu UUID');
});
