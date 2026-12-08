import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createFailureNoticeDeduper,
  createFailureNoticeUuid,
} from '../src/lib/reply-failure-notice-dedupe.js';

test('claims one failure notice per request and conversation during cooldown', () => {
  let now = 1_000;
  const deduper = createFailureNoticeDeduper({ cooldownMs: 30_000, clock: () => now });

  assert.equal(
    createFailureNoticeUuid({ requestId: 'req-1', conversationId: 'topic-1' }),
    createFailureNoticeUuid({ requestId: 'req-1', conversationId: 'topic-1' }),
    'the platform idempotency key survives process restarts',
  );
  assert.equal(deduper.claim({ requestId: 'req-1', conversationId: 'topic-1' }), true);
  assert.equal(deduper.claim({ requestId: 'req-1', conversationId: 'topic-1' }), false);
  assert.equal(deduper.claim({ requestId: 'req-2', conversationId: 'topic-1' }), false);
  assert.equal(deduper.claim({ requestId: 'req-1', conversationId: 'topic-2' }), true);
  now += 30_000;
  assert.equal(deduper.claim({ requestId: 'req-1', conversationId: 'topic-1' }), false);
  assert.equal(deduper.claim({ requestId: 'req-2', conversationId: 'topic-1' }), true);
});
