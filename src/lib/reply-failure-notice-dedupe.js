import { createHash } from 'node:crypto';

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

export function createFailureNoticeUuid({ requestId, conversationId } = {}) {
  const request = requireText(requestId, 'requestId');
  const conversation = requireText(conversationId, 'conversationId');
  const digest = createHash('sha256').update(`${conversation}:${request}`).digest('hex').slice(0, 40);
  return `zfn_${digest}`;
}

export function createFailureNoticeDeduper({
  cooldownMs = 30_000,
  dedupeMs = 24 * 60 * 60_000,
  clock = Date.now,
} = {}) {
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 1) {
    throw new TypeError('cooldownMs must be a positive integer');
  }
  if (!Number.isSafeInteger(dedupeMs) || dedupeMs < cooldownMs) {
    throw new TypeError('dedupeMs must be an integer no smaller than cooldownMs');
  }
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  const requests = new Map();
  const conversations = new Map();

  function prune(map, now) {
    for (const [key, entry] of map) {
      if (entry.state === 'sent' && entry.expiresAt <= now) map.delete(key);
    }
  }

  return Object.freeze({
    claim({ requestId, conversationId } = {}) {
      const request = requireText(requestId, 'requestId');
      const conversation = requireText(conversationId, 'conversationId');
      const now = clock();
      prune(requests, now);
      prune(conversations, now);
      const requestKey = `${conversation}:${request}`;
      if (requests.has(requestKey) || conversations.has(conversation)) return null;

      const token = Object.freeze({});
      requests.set(requestKey, { state: 'pending', token });
      conversations.set(conversation, { state: 'pending', token });
      let finalized = false;

      return Object.freeze({
        commit() {
          if (finalized) return false;
          finalized = true;
          if (requests.get(requestKey)?.token !== token
            || conversations.get(conversation)?.token !== token) return false;
          const committedAt = clock();
          requests.set(requestKey, { state: 'sent', expiresAt: committedAt + dedupeMs });
          conversations.set(conversation, { state: 'sent', expiresAt: committedAt + cooldownMs });
          return true;
        },
        release() {
          if (finalized) return false;
          finalized = true;
          if (requests.get(requestKey)?.token === token) requests.delete(requestKey);
          if (conversations.get(conversation)?.token === token) conversations.delete(conversation);
          return true;
        },
      });
    },
  });
}

export async function sendDeduplicatedFailureNotice({
  deduper,
  requestId,
  conversationId,
  send,
} = {}) {
  if (!deduper || typeof deduper.claim !== 'function') {
    throw new TypeError('deduper must provide claim()');
  }
  if (typeof send !== 'function') throw new TypeError('send must be a function');
  const request = requireText(requestId, 'requestId');
  const conversation = requireText(conversationId, 'conversationId');
  const reservation = deduper.claim({ requestId: request, conversationId: conversation });
  if (!reservation) return false;

  try {
    const delivered = await send(createFailureNoticeUuid({ requestId: request, conversationId: conversation }));
    if (delivered === true) {
      reservation.commit();
      return true;
    }
    reservation.release();
    return false;
  } catch (error) {
    reservation.release();
    throw error;
  }
}
