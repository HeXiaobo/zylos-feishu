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
  const claims = new Map();

  return Object.freeze({
    claim({ requestId, conversationId } = {}) {
      const request = requireText(requestId, 'requestId');
      const conversation = requireText(conversationId, 'conversationId');
      const now = clock();
      for (const [key, expiresAt] of claims) {
        if (expiresAt <= now) claims.delete(key);
      }
      const requestKey = `request:${conversation}:${request}`;
      const conversationKey = `conversation:${conversation}`;
      if ((claims.get(requestKey) ?? 0) > now || (claims.get(conversationKey) ?? 0) > now) {
        return false;
      }
      claims.set(requestKey, now + dedupeMs);
      claims.set(conversationKey, now + cooldownMs);
      return true;
    },
  });
}
