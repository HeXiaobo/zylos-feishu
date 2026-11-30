import test from 'node:test';
import assert from 'node:assert/strict';

import { hasMarkdownContent, shouldUseCard } from '../src/lib/card-decision.js';

test('hasMarkdownContent detects supported markdown constructs', () => {
  assert.equal(hasMarkdownContent('```js\nconsole.log(1)\n```'), true);
  assert.equal(hasMarkdownContent('# Heading'), true);
  assert.equal(hasMarkdownContent('**bold text**'), true);
  assert.equal(hasMarkdownContent('- bullet item'), true);
  assert.equal(hasMarkdownContent('1. numbered item'), true);
  assert.equal(hasMarkdownContent('| a | b |\n| --- | --- |\n| 1 | 2 |'), true);
  assert.equal(hasMarkdownContent('plain text reply'), false);
  assert.equal(hasMarkdownContent(''), false);
  assert.equal(hasMarkdownContent(null), false);
});

test('shouldUseCard returns false when useMarkdownCard is off, even if alwaysCard is true', () => {
  assert.equal(shouldUseCard({ useMarkdownCard: false, alwaysCard: true }, '**bold**'), false);
  assert.equal(shouldUseCard({ useMarkdownCard: false, alwaysCard: true }, 'plain'), false);
  assert.equal(shouldUseCard({}, '**bold**'), false);
  assert.equal(shouldUseCard(undefined, '**bold**'), false);
});

test('shouldUseCard preserves auto-detection when alwaysCard is unset or false', () => {
  assert.equal(shouldUseCard({ useMarkdownCard: true }, '**bold**'), true);
  assert.equal(shouldUseCard({ useMarkdownCard: true }, 'plain text'), false);
  assert.equal(shouldUseCard({ useMarkdownCard: true, alwaysCard: false }, '**bold**'), true);
  assert.equal(shouldUseCard({ useMarkdownCard: true, alwaysCard: false }, 'plain text'), false);
});

test('shouldUseCard sends plain text as a card when useMarkdownCard and alwaysCard are both true', () => {
  assert.equal(shouldUseCard({ useMarkdownCard: true, alwaysCard: true }, 'plain text'), true);
  assert.equal(shouldUseCard({ useMarkdownCard: true, alwaysCard: true }, '收到'), true);
  assert.equal(shouldUseCard({ useMarkdownCard: true, alwaysCard: true }, '**bold**'), true);
});

test('shouldUseCard requires strict boolean true for alwaysCard', () => {
  assert.equal(shouldUseCard({ useMarkdownCard: true, alwaysCard: 'true' }, 'plain text'), false);
  assert.equal(shouldUseCard({ useMarkdownCard: true, alwaysCard: 1 }, 'plain text'), false);
});
