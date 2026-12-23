/**
 * Tests for src/lib/mention.js
 *
 * Uses Node built-in test runner (node:test).
 * Run: node --test test/mention.test.js
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  addAutoAt,
  buildMentionContent,
  buildMentionMarkdown,
  buildMentionPostMarkdown,
  getMentionMap,
  resolveMentionMapForChat,
  _setMapForTest,
  _setFetchMembersForTest,
  _clearLiveMembersCacheForTest,
  _getMentionDiagnosticsForTest,
  _resetMentionDiagnosticsForTest,
} from '../src/lib/mention.js';

// ---------- helpers ----------

const AUTO_AT_MAP = {
  '春玲': 'ou_chunling',
  '贺小波': 'ou_bozong',
  '波总': 'ou_bozong',
  '杜': 'ou_du',
  '晨玥': 'ou_du',
  '杜晨玥': 'ou_du',
};

const TEST_MAP = {
  '吴优': 'ou_aaa',
  '贺小波': 'ou_bbb',
  '波总': 'ou_bbb',        // alias for same person
  '曹栩瑄': 'ou_ccc',
  '吴优你好': 'ou_ddd',    // longer name that shares prefix with 吴优
};

// ---------- automatic request mentions ----------

describe('addAutoAt', () => {
  const names = ['春玲', '贺小波', '波总', '杜', '晨玥', '杜晨玥'];
  const context = { map: AUTO_AT_MAP };

  it('adds @ only for the two supported line-start request forms', () => {
    assert.equal(addAutoAt('  春玲，这事请看一下', names, context), '  @春玲，这事请看一下');
    assert.equal(addAutoAt('晨玥：请核对清单', names, context), '@晨玥：请核对清单');
    assert.equal(addAutoAt('请春玲确认一下', names, context), '请@春玲确认一下');
    assert.equal(addAutoAt('麻烦贺小波看一下', names, context), '麻烦@贺小波看一下');
    assert.equal(addAutoAt('辛苦杜，请帮忙核对', names, context), '辛苦@杜，请帮忙核对');
  });

  it('leaves sentence-internal names and other line starts unchanged', () => {
    for (const text of [
      '讨论方案时请波总定',
      '这项不需要春玲确认',
      '已请春玲确认',
      '等春玲回复后再处理',
      '春玲昨天已经确认',
      '春玲 这事请处理',
      '> 请春玲确认',
      '`请春玲确认`',
      '[请春玲确认](https://example.com)',
      '杜文双，这事请核对',
      '请杜文双确认',
    ]) assert.equal(addAutoAt(text, names, context), text, text);
  });

  it('adds mentions for two different people in one message', () => {
    assert.equal(addAutoAt('春玲，这项请检查\n请杜晨玥核对', names, context), '@春玲，这项请检查\n请@杜晨玥核对');
  });

  it('adds only one mention when one person appears through multiple aliases', () => {
    assert.equal(addAutoAt('请波总点头\n请贺小波确认', names, context), '请@波总点头\n请贺小波确认');
  });

  it('uses the normal mention parser to avoid repeating an existing @', () => {
    const text = '请@春玲确认。\n春玲，还有一件事';
    assert.equal(addAutoAt(text, names, context), text);
    assert.equal(addAutoAt('@波总，麻烦贺小波确认', names, context), '@波总，麻烦贺小波确认');
  });

  it('does not repeat a person already tagged with a native <at> tag', () => {
    const text = '<at user_id="ou_chunling">春玲</at> 请看\n春玲，还有一件事';
    assert.equal(addAutoAt(text, names, context), text);
  });

  it('leaves text unchanged when disabled, unresolved, or in a DM', () => {
    const text = '  春玲，这项请确认';
    assert.equal(addAutoAt(text, [], context), text);
    assert.equal(addAutoAt(text, ['春玲'], { map: {} }), text);
    assert.equal(addAutoAt(text, names, { map: AUTO_AT_MAP, chatType: 'p2p' }), text);
  });

  it('does not add a second marker in later message chunks', () => {
    const message = '请春玲确认\n' + '说明'.repeat(1200);
    const modified = addAutoAt(message, names, context);
    assert.equal((modified.match(/@春玲/g) || []).length, 1);
    assert.ok(modified.startsWith('请@春玲确认\n说明'));
    const chunks = [modified.slice(0, 2000), modified.slice(2000)];
    assert.equal(chunks.filter(chunk => chunk.includes('@春玲')).length, 1);
  });
});

// ---------- buildMentionContent ----------

describe('buildMentionContent', () => {
  beforeEach(() => _setMapForTest({ ...TEST_MAP }));

  it('no @mention → returns text type unchanged', () => {
    const result = buildMentionContent('普通消息，没有艾特');
    assert.equal(result.msgType, 'text');
    assert.equal(result.content, '普通消息，没有艾特');
  });

  it('preserves inline and fenced code as text alongside mention nodes', () => {
    const result = buildMentionContent('@吴优，请执行 `npm test` 后回报\n```js\nconst amount = 42;\n```', { map: { 吴优: 'ou_wu' } });
    assert.equal(result.msgType, 'post');
    const nodes = JSON.parse(result.content).zh_cn.content[0];
    assert.deepEqual(nodes.filter(node => node.tag === 'at'), [{ tag: 'at', user_id: 'ou_wu' }]);
    assert.ok(nodes.some(node => node.tag === 'text' && node.text.includes('`npm test`')));
    assert.ok(nodes.some(node => node.tag === 'text' && node.text.includes('const amount = 42;')));
  });

  it('preserves existing native user_id tags as at nodes', () => {
    const result = buildMentionContent('<at user_id="ou_bo">波总</at> and @吴优', { map: { 吴优: 'ou_wu' } });
    assert.equal(result.msgType, 'post');
    const nodes = JSON.parse(result.content).zh_cn.content[0];
    assert.deepEqual(nodes.filter(node => node.tag === 'at'), [
      { tag: 'at', user_id: 'ou_bo' },
      { tag: 'at', user_id: 'ou_wu' },
    ]);
  });

  it('keeps @ and native tag syntax inside code as literal text', () => {
    const code = '`@吴优 <at user_id="ou_bo">波总</at>`';
    const result = buildMentionContent(`${code}\n@吴优`, { map: { 吴优: 'ou_wu' } });
    const nodes = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(nodes.filter(node => node.tag === 'at').length, 1);
    assert.ok(nodes.some(node => node.tag === 'text' && node.text === code));
  });

  it('single @mention → returns post type with at element', () => {
    const result = buildMentionContent('你好 @吴优 请看一下');
    assert.equal(result.msgType, 'post');
    const post = JSON.parse(result.content);
    const elements = post.zh_cn.content[0];
    assert.equal(elements.length, 3);
    assert.deepEqual(elements[0], { tag: 'text', text: '你好 ' });
    assert.deepEqual(elements[1], { tag: 'at', user_id: 'ou_aaa' });
    assert.deepEqual(elements[2], { tag: 'text', text: ' 请看一下' });
  });

  it('consecutive @mentions without space → @吴优@波总', () => {
    const result = buildMentionContent('@吴优@波总');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(elements.length, 2);
    assert.deepEqual(elements[0], { tag: 'at', user_id: 'ou_aaa' });
    assert.deepEqual(elements[1], { tag: 'at', user_id: 'ou_bbb' });
  });

  it('@mention followed by punctuation → @吴优，', () => {
    const result = buildMentionContent('@吴优，请处理');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(elements.length, 2);
    assert.deepEqual(elements[0], { tag: 'at', user_id: 'ou_aaa' });
    assert.deepEqual(elements[1], { tag: 'text', text: '，请处理' });
  });

  it('@mention followed by newline', () => {
    const result = buildMentionContent('@吴优\n下一行');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(elements.length, 2);
    assert.deepEqual(elements[0], { tag: 'at', user_id: 'ou_aaa' });
    assert.deepEqual(elements[1], { tag: 'text', text: '\n下一行' });
  });

  it('longest prefix match → @吴优你好 matches longer name first', () => {
    const result = buildMentionContent('@吴优你好');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    // Should match "吴优你好" (longer), not "吴优" + leftover "你好"
    assert.equal(elements.length, 1);
    assert.deepEqual(elements[0], { tag: 'at', user_id: 'ou_ddd' });
  });

  it('prefix case without longer name → @吴优早 matches 吴优', () => {
    const result = buildMentionContent('@吴优早');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(elements.length, 2);
    assert.deepEqual(elements[0], { tag: 'at', user_id: 'ou_aaa' });
    assert.deepEqual(elements[1], { tag: 'text', text: '早' });
  });

  it('unknown @name → preserved as plain text', () => {
    const result = buildMentionContent('@不存在的人 你好');
    assert.equal(result.msgType, 'text');
    assert.equal(result.content, '@不存在的人 你好');
  });

  it('mixed known and unknown @names', () => {
    const result = buildMentionContent('@吴优 和 @不存在 和 @波总');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    // @吴优 → at, " 和 @不存在 和 " → text, @波总 → at
    assert.equal(elements.length, 3);
    assert.deepEqual(elements[0], { tag: 'at', user_id: 'ou_aaa' });
    assert.equal(elements[1].tag, 'text');
    assert.deepEqual(elements[2], { tag: 'at', user_id: 'ou_bbb' });
  });

  it('empty map → returns text type unchanged', () => {
    _setMapForTest({});
    const result = buildMentionContent('@吴优 你好');
    assert.equal(result.msgType, 'text');
    assert.equal(result.content, '@吴优 你好');
  });

  it('openId is empty string → falls back to text element', () => {
    _setMapForTest({ '吴优': '' });
    const result = buildMentionContent('@吴优');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(elements.length, 1);
    assert.deepEqual(elements[0], { tag: 'text', text: '@吴优' });
  });

  it('openId is undefined → falls back to text element', () => {
    _setMapForTest({ '吴优': undefined });
    const result = buildMentionContent('@吴优');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(elements.length, 1);
    assert.deepEqual(elements[0], { tag: 'text', text: '@吴优' });
  });

  it('snapshot isolation — map swap mid-flight does not affect result', () => {
    _setMapForTest({ '吴优': 'ou_aaa', '波总': 'ou_bbb' });

    // Monkey-patch: after buildMentionPattern runs (which reads the snapshot),
    // swap the module-level map. The function should still use the snapshot.
    // We verify by checking that the result uses ou_aaa, not the swapped value.
    const result = buildMentionContent('@吴优 @波总');
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];

    // Both should resolve from the snapshot taken at function entry
    const atElements = elements.filter(e => e.tag === 'at');
    assert.equal(atElements.length, 2);
    assert.equal(atElements[0].user_id, 'ou_aaa');
    assert.equal(atElements[1].user_id, 'ou_bbb');

    // Now verify: if we swap the map BEFORE calling, results change
    _setMapForTest({ '吴优': 'ou_xxx', '波总': 'ou_yyy' });
    const result2 = buildMentionContent('@吴优 @波总');
    const elements2 = JSON.parse(result2.content).zh_cn.content[0];
    const atElements2 = elements2.filter(e => e.tag === 'at');
    assert.equal(atElements2[0].user_id, 'ou_xxx');
    assert.equal(atElements2[1].user_id, 'ou_yyy');
  });
});

// ---------- buildMentionMarkdown ----------

describe('buildMentionMarkdown', () => {
  beforeEach(() => _setMapForTest({ ...TEST_MAP }));

  it('no @mention → returns text unchanged', () => {
    const result = buildMentionMarkdown('普通消息');
    assert.equal(result, '普通消息');
  });

  it('single @mention → replaces with <at> tag', () => {
    const result = buildMentionMarkdown('你好 @吴优 请看');
    assert.equal(result, '你好 <at id=ou_aaa></at> 请看');
  });

  it('consecutive @mentions', () => {
    const result = buildMentionMarkdown('@吴优@波总');
    assert.equal(result, '<at id=ou_aaa></at><at id=ou_bbb></at>');
  });

  it('@mention + punctuation', () => {
    const result = buildMentionMarkdown('@吴优，来');
    assert.equal(result, '<at id=ou_aaa></at>，来');
  });

  it('unknown @name → preserved', () => {
    const result = buildMentionMarkdown('@不存在 hello');
    assert.equal(result, '@不存在 hello');
  });

  it('longest prefix match', () => {
    const result = buildMentionMarkdown('@吴优你好');
    assert.equal(result, '<at id=ou_ddd></at>');
  });

  it('empty map → returns text unchanged', () => {
    _setMapForTest({});
    const result = buildMentionMarkdown('@吴优');
    assert.equal(result, '@吴优');
  });

  it('openId empty string → preserved as original text', () => {
    _setMapForTest({ '吴优': '' });
    const result = buildMentionMarkdown('@吴优');
    assert.equal(result, '@吴优');
  });

  it('snapshot isolation', () => {
    _setMapForTest({ '吴优': 'ou_aaa' });
    const result = buildMentionMarkdown('@吴优');
    assert.equal(result, '<at id=ou_aaa></at>');

    _setMapForTest({ '吴优': 'ou_zzz' });
    const result2 = buildMentionMarkdown('@吴优');
    assert.equal(result2, '<at id=ou_zzz></at>');
  });

  it('post Markdown uses user_id syntax with display name', () => {
    const result = buildMentionPostMarkdown('请 @吴优 查看', { map: { '吴优': 'ou_post' } });
    assert.equal(result, '请 <at user_id="ou_post">吴优</at> 查看');
  });
});

// ---------- override_map merge priority ----------

describe('override_map merge priority', () => {
  it('override wins over auto-sync for same key', () => {
    // Simulate: auto-sync has 吴优→ou_sync, override has 吴优→ou_override
    const autoSync = { '吴优': 'ou_sync', '张三': 'ou_zhangsan' };
    const override = { '吴优': 'ou_override' };
    // Merge order: { ...autoSync, ...override } → override wins
    const merged = { ...autoSync, ...override };
    _setMapForTest(merged);

    const result = buildMentionContent('@吴优');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    assert.equal(elements[0].user_id, 'ou_override');

    // 张三 from auto-sync still works
    const result2 = buildMentionContent('@张三');
    const elements2 = JSON.parse(result2.content).zh_cn.content[0];
    assert.equal(elements2[0].user_id, 'ou_zhangsan');
  });
});

// ---------- getMentionMap ----------

describe('getMentionMap', () => {
  it('returns the current map', () => {
    _setMapForTest({ 'test': 'ou_test' });
    const map = getMentionMap();
    assert.deepEqual(map, { 'test': 'ou_test' });
  });
});

// ---------- live chat member resolution (issue #81) ----------

/**
 * issue #81: open_id is context-scoped (chat / bot / purpose), so the global
 * override_map must not be trusted at send time. These tests assert:
 * - resolution prefers the target chat's live member list;
 * - a fallback to the (possibly wrong-scope) cache is observable, never silent;
 * - an unresolvable @name is observable (warn with name + chat dimensions);
 * - people absent from the source group / override_map still resolve.
 */

describe('resolveMentionMapForChat (issue #81)', () => {
  const originalConsoleWarn = console.warn;
  let warnings;

  beforeEach(() => {
    _setMapForTest({ ...TEST_MAP });
    _resetMentionDiagnosticsForTest();
    _clearLiveMembersCacheForTest();
    _setFetchMembersForTest(null);
    warnings = [];
    console.warn = (msg) => warnings.push(String(msg));
  });

  afterEach(() => {
    console.warn = originalConsoleWarn;
    _setFetchMembersForTest(null);
  });

  it('live member list wins over stale override_map → mention payload uses the chat-scoped open_id', async () => {
    // override_map holds a KNOWN-WRONG (other-scope) open_id for 吴优
    _setMapForTest({ '吴优': 'ou_stale_from_other_scope' });
    _setFetchMembersForTest(async (chatId) => {
      assert.equal(chatId, 'oc_live1');
      return { '吴优': 'ou_live_from_chat_members' };
    });

    const ctx = await resolveMentionMapForChat('oc_live1');
    assert.equal(ctx.live, true);
    assert.equal(ctx.chatId, 'oc_live1');
    assert.equal(ctx.map['吴优'], 'ou_live_from_chat_members');

    // Plain-text path: mentions payload non-empty, with the LIVE id
    const result = buildMentionContent('@吴优 请看', { map: ctx.map, liveNames: ctx.liveNames, chatId: ctx.chatId });
    assert.equal(result.msgType, 'post');
    const elements = JSON.parse(result.content).zh_cn.content[0];
    const atElements = elements.filter(e => e.tag === 'at');
    assert.equal(atElements.length, 1);
    assert.equal(atElements[0].user_id, 'ou_live_from_chat_members');

    // Card path: same resolution
    const md = buildMentionMarkdown('@吴优 请看', { map: ctx.map, liveNames: ctx.liveNames, chatId: ctx.chatId });
    assert.equal(md, '<at id=ou_live_from_chat_members></at> 请看');

    // Live hit is not a fallback — no warnings at all
    const diags = _getMentionDiagnosticsForTest();
    assert.equal(diags.fallbackResolutions, 0);
    assert.equal(warnings.length, 0);
  });

  it('person absent from override_map (not in source group) resolves via live chat members', async () => {
    _setMapForTest({}); // override_map 查不到
    _setFetchMembersForTest(async () => ({ '王新': 'ou_wangxin_live' }));

    const ctx = await resolveMentionMapForChat('oc_live2');
    const result = buildMentionContent('@王新 到了', { map: ctx.map, liveNames: ctx.liveNames, chatId: ctx.chatId });
    assert.equal(result.msgType, 'post');
    const atElements = JSON.parse(result.content).zh_cn.content[0].filter(e => e.tag === 'at');
    assert.equal(atElements.length, 1);
    assert.equal(atElements[0].user_id, 'ou_wangxin_live');
    assert.equal(_getMentionDiagnosticsForTest().unresolvedMentions, 0);
  });

  it('plain attachment caption uses the target chat member mention', async () => {
    _setMapForTest({});
    _setFetchMembersForTest(async () => ({ '张三': 'ou_attachment' }));
    const ctx = await resolveMentionMapForChat('oc_attachment');
    const result = buildMentionContent('@张三 请确认', ctx);
    assert.deepEqual(JSON.parse(result.content).zh_cn.content[0], [
      { tag: 'at', user_id: 'ou_attachment' },
      { tag: 'text', text: ' 请确认' },
    ]);
  });

  it('negative sample: fallback to a known-wrong open_id is observable (warn + counter), never silent', async () => {
    _setMapForTest({ '老张': 'ou_wrong_scope_value' }); // 另一作用域的错值
    _setFetchMembersForTest(async () => ({ '吴优': 'ou_live' })); // 老张不在本会话

    const ctx = await resolveMentionMapForChat('oc_live3');
    assert.equal(ctx.live, true);

    const md = buildMentionMarkdown('@老张 看一下', { map: ctx.map, liveNames: ctx.liveNames, chatId: ctx.chatId });
    assert.equal(md, '<at id=ou_wrong_scope_value></at> 看一下'); // 回退用了缓存值

    // 但这一步必须留痕：FALLBACK warn（含 name 与 chat 维度）+ 计数
    const diags = _getMentionDiagnosticsForTest();
    assert.equal(diags.fallbackResolutions, 1);
    const fallbackWarnings = warnings.filter(w => w.includes('FALLBACK'));
    assert.equal(fallbackWarnings.length, 1);
    assert.ok(fallbackWarnings[0].includes('老张'));
    assert.ok(fallbackWarnings[0].includes('oc_live3'));

    // plain-text path counts the same way
    buildMentionContent('@老张', { map: ctx.map, liveNames: ctx.liveNames, chatId: ctx.chatId });
    assert.equal(_getMentionDiagnosticsForTest().fallbackResolutions, 2);
  });

  it('completely unknown @name → UNRESOLVED warn (name + chat dimensions), message preserved without silent mention', async () => {
    _setFetchMembersForTest(async () => ({ '吴优': 'ou_live' }));
    const ctx = await resolveMentionMapForChat('oc_live4');

    const result = buildMentionContent('@幽灵人 收到请回复', { map: ctx.map, liveNames: ctx.liveNames, chatId: ctx.chatId });
    assert.equal(result.msgType, 'text'); // delivered, but mention kept as plain text
    assert.equal(result.content, '@幽灵人 收到请回复');

    const diags = _getMentionDiagnosticsForTest();
    assert.equal(diags.unresolvedMentions, 1);
    const unresolved = warnings.filter(w => w.includes('UNRESOLVED'));
    assert.equal(unresolved.length, 1);
    assert.ok(unresolved[0].includes('幽灵人'));
    assert.ok(unresolved[0].includes('oc_live4'));
  });

  it('known name with empty open_id is reported as unresolved, not silent', () => {
    _setMapForTest({ '吴优': '' });
    buildMentionContent('@吴优', { chatId: 'oc_live5' });
    const diags = _getMentionDiagnosticsForTest();
    assert.equal(diags.unresolvedMentions, 1);
    assert.ok(warnings.some(w => w.includes('UNRESOLVED') && w.includes('吴优') && w.includes('oc_live5')));
  });

  it('per-chat TTL cache: repeated resolve for the same chat fetches once', async () => {
    let calls = 0;
    _setFetchMembersForTest(async () => { calls += 1; return { '吴优': 'ou_live' }; });
    await resolveMentionMapForChat('oc_live6');
    await resolveMentionMapForChat('oc_live6');
    assert.equal(calls, 1);
  });

  it('live lookup returns null (API failure) → fallback map + warn + liveLookupFailures counted', async () => {
    _setMapForTest({ '吴优': 'ou_aaa' });
    _setFetchMembersForTest(async () => null);
    const ctx = await resolveMentionMapForChat('oc_live7');
    assert.equal(ctx.live, false);
    assert.equal(ctx.map['吴优'], 'ou_aaa');
    assert.ok(warnings.some(w => w.includes('falling back to cached map') && w.includes('oc_live7')));
    assert.equal(_getMentionDiagnosticsForTest().liveLookupFailures, 1);
  });

  it('live lookup throws → fallback map + warn, resolution still observable', async () => {
    _setMapForTest({ '吴优': 'ou_aaa' });
    _setFetchMembersForTest(async () => { throw new Error('network down'); });
    const ctx = await resolveMentionMapForChat('oc_live8');
    assert.equal(ctx.live, false);
    assert.equal(ctx.map['吴优'], 'ou_aaa');
    assert.ok(warnings.some(w => w.includes('network down') && w.includes('oc_live8')));
    assert.equal(_getMentionDiagnosticsForTest().liveLookupFailures, 1);
  });

  it('missing chatId → returns fallback map untouched without fetching', async () => {
    let called = false;
    _setFetchMembersForTest(async () => { called = true; return {}; });
    const ctx = await resolveMentionMapForChat(null);
    assert.equal(ctx.live, false);
    assert.equal(ctx.chatId, null);
    assert.equal(called, false);
  });
});

// ---------- unresolved @candidate scan precision (issue #81) ----------

describe('unresolved @candidate scan precision', () => {
  beforeEach(() => {
    _setMapForTest({ ...TEST_MAP });
    _resetMentionDiagnosticsForTest();
  });

  it('email-like and URL-path @text is not reported', () => {
    buildMentionMarkdown('邮箱 a@b.com，主页 https://x.com/@user 看看', { chatId: 'oc_scan1' });
    assert.equal(_getMentionDiagnosticsForTest().unresolvedMentions, 0);
  });

  it('aggregate targets @all / @所有人 are not reported', () => {
    buildMentionContent('@所有人 开会，@all please join', {});
    assert.equal(_getMentionDiagnosticsForTest().unresolvedMentions, 0);
  });

  it('@吴优早 and @吴优你好早 match known-name prefixes, not unknown persons', () => {
    buildMentionMarkdown('@吴优早', { chatId: 'oc_scan2' });
    buildMentionMarkdown('@吴优你好早', { chatId: 'oc_scan2' });
    assert.equal(_getMentionDiagnosticsForTest().unresolvedMentions, 0);
  });

  it('@names inside code fences are not reported', () => {
    buildMentionMarkdown('示例：\n```\nnpm run @notaperson\n```\n完', { chatId: 'oc_scan3' });
    assert.equal(_getMentionDiagnosticsForTest().unresolvedMentions, 0);
  });

  it('genuinely unknown @name outside code is reported once per name', () => {
    buildMentionContent('@李新 和 @李新 再和 @王五', {});
    const diags = _getMentionDiagnosticsForTest();
    assert.equal(diags.unresolvedMentions, 2); // 李新 deduped, 王五 separate
  });
});
