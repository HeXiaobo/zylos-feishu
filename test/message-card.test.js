import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCardSummary, buildMarkdownCard, buildMarkdownElements } from '../src/lib/message.js';

test('buildMarkdownElements splits markdown sections at horizontal rules', () => {
  assert.deepEqual(buildMarkdownElements('第一段\n\n---\n\n第二段'), [
    { tag: 'markdown', content: '第一段' },
    { tag: 'markdown', content: '第二段' },
  ]);
});

test('buildMarkdownElements keeps markdown separators inside code blocks', () => {
  const elements = buildMarkdownElements('```md\n---\n```\n---\n正文');
  assert.equal(elements.length, 2);
  assert.match(elements[0].content, /---/);
  assert.equal(elements[1].content, '正文');
});

test('buildMarkdownElements keeps setext headings and tilde code fences intact', () => {
  assert.equal(buildMarkdownElements('标题\n---\n正文').length, 1);
  const elements = buildMarkdownElements('~~~md\n---\n~~~\n\n---\n\n正文');
  assert.equal(elements.length, 2);
  assert.match(elements[0].content, /~~~md[\s\S]*---/);
});

test('buildCardSummary produces a short plain text summary', () => {
  assert.equal(buildCardSummary('# 标题\n\n**正文** [链接](https://example.com)'), '标题 正文 链接');
  assert.equal(buildCardSummary('一二三四五', 4), '一二三…');
});

test('buildMarkdownCard includes independently copyable elements and summary', () => {
  const card = buildMarkdownCard('第一段\n\n---\n\n第二段');
  assert.equal(card.config.summary.content, '第一段 第二段');
  assert.equal(card.body.elements.length, 2);
});
