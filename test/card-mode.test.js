import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldUseCard } from '../src/lib/card-mode.js';

const markdown = (text) => /\*\*[^*]+\*\*/.test(text);

test('cardMode defaults to markdown detection; always forces cards; disabled overrides both', () => {
  assert.equal(shouldUseCard({ useMarkdownCard: true }, 'plain text', markdown), false);
  assert.equal(shouldUseCard({ useMarkdownCard: true }, '**formatted**', markdown), true);
  assert.equal(shouldUseCard({ useMarkdownCard: true, cardMode: 'unknown' }, 'plain text', markdown), false);
  assert.equal(shouldUseCard({ useMarkdownCard: true, cardMode: 'always' }, 'plain text', markdown), true);
  assert.equal(shouldUseCard({ useMarkdownCard: false, cardMode: 'always' }, 'plain text', markdown), false);
  assert.equal(shouldUseCard({ useMarkdownCard: false }, '**formatted**', markdown), false);
});
