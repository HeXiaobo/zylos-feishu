import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildEndpoint } from '../src/lib/endpoint.js';
import { createRejectReply } from '../src/lib/c4.js';
import { isBotMentioned } from '../src/lib/bot-identity.js';
import * as watch from '../src/lib/watch-mentions.js';
import * as postAttachments from '../src/lib/post-attachments.js';

const INDEX_SOURCE = fs.readFileSync(fileURLToPath(new URL('../src/index.js', import.meta.url)), 'utf8');
const CHAT = 'oc_fake_handler_group';
const SENDER = { open_id: 'ou_fake_sender', user_id: 'u_fake_sender', union_id: 'un_fake_sender' };
const BOT = 'ou_fake_bot';
const WATCH = 'ou_fake_watch';

function sourceFunction(name) {
  const start = INDEX_SOURCE.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.notEqual(start, -1, `missing function ${name}`);
  const end = INDEX_SOURCE.indexOf('\n}\n', start);
  assert.notEqual(end, -1, `unterminated function ${name}`);
  return INDEX_SOURCE.slice(start, end + 3);
}

function createRuntime(config, { imageResults = [], fileResult = { success: false }, lookup } = {}) {
  const calls = [];
  const logs = [];
  let lookupCalls = 0;
  const record = kind => (...args) => {
    calls.push({ kind, args });
    return Promise.resolve({ success: true });
  };
  const env = {
    config: structuredClone(config),
    path,
    MEDIA_DIR: '/synthetic-feishu-media',
    DEFAULT_HISTORY_LIMIT: 10,
    console: {
      log: (...args) => logs.push(['log', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args])
    },
    botIdentity: { openId: BOT, appId: 'cli_fake_bot', ensureForMessage: async () => {} },
    isDuplicate: () => false,
    recordChatType: () => {},
    buildEndpoint,
    isBotMentioned,
    ...watch,
    ...postAttachments,
    crypto,
    logMessage: async (...args) => calls.push({ kind: 'history', args }),
    preloadGroupMembers: async () => {},
    getGroupContext: async () => [],
    resolveUserName: async () => 'Fake Sender',
    getHistoryKey: () => 'fake-history',
    getContextWithFallback: async () => [],
    pinRootMessage: value => value,
    fetchQuotedMessage: async () => null,
    resolveMergeForwardText: async () => 'fake merge-forward',
    addTypingIndicator: record('typing'),
    removeTypingIndicator: record('removeTyping'),
    replyToMessage: record('reply'),
    sendMessage: record('send'),
    sendThreadAwareMessage: record('threadSend'),
    downloadImage: async () => imageResults.length ? imageResults.shift() : { success: false },
    downloadFile: async () => fileResult,
    updateCursor: () => {},
    createCursorMarker: callback => callback,
    createRejectReply,
    setTimeout,
    clearTimeout,
    getChatInfo: async (...args) => {
      const call = lookupCalls++;
      calls.push({ kind: 'chatLookup', args });
      return lookup ? lookup(call) : { success: false };
    },
    sendToC4: (source, endpoint, content, reject, success, noReply = false) => {
      calls.push({ kind: 'c4', source, endpoint, content, noReply });
      success?.();
    },
    passiveGroupNameCache: new Map(),
    passiveGroupNameLookups: new Map()
  };
  vm.createContext(env);
  const functions = [
    'resolveGroupConfig', 'isGroupAllowed', 'isSmartGroup', 'isSenderAllowedInGroup',
    'getGroupHistoryLimit', 'getGroupName', 'resolvePassiveGroupName', 'resolveMentions',
    'escapeXml', 'formatMessage', 'buildSafeDownloadPath', 'extractPostText',
    'extractPostBodyText', 'appendPostMetadata', 'downloadPostAttachments',
    'extractMessageContent', 'isOwner', 'isDmAllowed', 'handleMessage'
  ];
  vm.runInContext(functions.map(sourceFunction).join('\n'), env);
  return { handle: env.handleMessage, calls, logs, env };
}

function mention(openId) {
  return { key: `@_${openId}`, name: `Fake ${openId}`, id: { open_id: openId } };
}

function message(id, { type = 'text', content = { text: 'fake original text' }, mentioned = [] } = {}) {
  return {
    sender: { sender_id: SENDER },
    message: {
      chat_id: CHAT,
      chat_type: 'group',
      message_id: id,
      message_type: type,
      content: JSON.stringify(content),
      mentions: mentioned.map(mention)
    }
  };
}

function groupConfig(overrides = {}) {
  return {
    groupPolicy: 'allowlist',
    owner: { bound: true, open_id: 'ou_fake_owner', user_id: 'u_fake_owner' },
    groups: { [CHAT]: { name: 'Fake Group', mode: 'mention', ...overrides } },
    watchMentions: [{ open_ids: [WATCH], union_ids: ['un_fake_watch'] }]
  };
}

const coreCalls = runtime => runtime.calls.filter(call => call.kind === 'c4');
const groupWrites = runtime => runtime.calls.filter(call => ['reply', 'send', 'threadSend'].includes(call.kind));

test('read-only smart group preserves sender allowFrom when no watched person was mentioned', async () => {
  const runtime = createRuntime(groupConfig({ mode: 'smart', readOnly: true, allowFrom: ['ou_fake_authorized'] }));
  await runtime.handle(message('om_fake_acl_denied', { type: 'text', content: { text: 'fake unauthorized body' } }));
  assert.equal(coreCalls(runtime).length, 0);
  assert.equal(groupWrites(runtime).length, 0);
});

test('read-only smart group bypasses sender allowFrom only when a watched person was mentioned', async () => {
  const runtime = createRuntime(groupConfig({ mode: 'smart', readOnly: true, allowFrom: ['ou_fake_authorized'] }));
  await runtime.handle(message('om_fake_acl_watch', { mentioned: [WATCH], content: { text: '@_ou_fake_watch fake reminder' } }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, true);
  assert.equal(groupWrites(runtime).length, 0);
});

test('permitted ordinary group double mention keeps the normal group reply route', async () => {
  const runtime = createRuntime(groupConfig());
  await runtime.handle(message('om_fake_permitted_double', { mentioned: [BOT, WATCH], content: { text: '@_ou_fake_bot @_ou_fake_watch fake reminder' } }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, false);
  assert.match(coreCalls(runtime)[0].content, /另外私下提醒关注人，提醒内容不发到群里/);
  assert.doesNotMatch(coreCalls(runtime)[0].content, /Passive source group/);
  assert.equal(runtime.calls.filter(call => call.kind === 'typing').length, 1);
});

test('unregistered group double mention bypasses receive access passively and silently', async () => {
  const config = groupConfig();
  config.groups = {};
  const runtime = createRuntime(config);
  await runtime.handle(message('om_fake_unregistered_double', { mentioned: [BOT, WATCH], content: { text: '@_ou_fake_bot @_ou_fake_watch fake reminder' } }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, true);
  assert.match(coreCalls(runtime)[0].content, /另外私下提醒关注人，提醒内容不发到群里/);
  assert.equal(groupWrites(runtime).length, 0);
});

test('sender outside allowFrom with double mention is delivered passively and silently', async () => {
  const runtime = createRuntime(groupConfig({ allowFrom: ['ou_fake_authorized'] }));
  await runtime.handle(message('om_fake_sender_denied_double', { mentioned: [BOT, WATCH], content: { text: '@_ou_fake_bot @_ou_fake_watch fake reminder' } }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, true);
  assert.equal(groupWrites(runtime).length, 0);
});

test('group policy disabled with double mention is delivered passively and silently', async () => {
  const config = groupConfig();
  config.groupPolicy = 'disabled';
  const runtime = createRuntime(config);
  await runtime.handle(message('om_fake_disabled_double', { mentioned: [BOT, WATCH], content: { text: '@_ou_fake_bot @_ou_fake_watch fake reminder' } }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, true);
  assert.equal(groupWrites(runtime).length, 0);
});

test('passive watched image and file download failures still deliver text and source once without group writes', async t => {
  await t.test('image post keeps original text and names the failed attachment', async () => {
    const runtime = createRuntime(groupConfig(), { imageResults: [{ success: false }] });
    await runtime.handle(message('om_fake_image_failed', {
      type: 'post',
      mentioned: [WATCH],
      content: { content: [[{ tag: 'text', text: '@_ou_fake_watch preserve this fake reminder' }, { tag: 'img', image_key: 'img_fake_1' }]] }
    }));
    assert.equal(coreCalls(runtime).length, 1);
    assert.equal(coreCalls(runtime)[0].noReply, true);
    assert.match(coreCalls(runtime)[0].content, /preserve this fake reminder/);
    assert.match(coreCalls(runtime)[0].content, /附件没下到/);
    assert.match(coreCalls(runtime)[0].content, /Passive source group: Fake Group; message_id: om_fake_image_failed/);
    assert.equal(groupWrites(runtime).length, 0);
  });

  await t.test('file download failure keeps its name and rejects an unsafe path', async () => {
    const runtime = createRuntime(groupConfig());
    runtime.env.buildSafeDownloadPath = () => { throw new Error('Path traversal blocked'); };
    await runtime.handle(message('om_fake_file_failed', {
      type: 'file',
      mentioned: [WATCH],
      content: { file_key: 'file_fake_1', file_name: 'fake-reminder.txt' }
    }));
    assert.equal(coreCalls(runtime).length, 1);
    assert.equal(coreCalls(runtime)[0].noReply, true);
    assert.match(coreCalls(runtime)[0].content, /fake-reminder\.txt/);
    assert.match(coreCalls(runtime)[0].content, /附件没下到/);
    assert.match(coreCalls(runtime)[0].content, /message_id: om_fake_file_failed/);
    assert.equal(groupWrites(runtime).length, 0);
  });

  await t.test('partial image download failure reports the missing attachment and sends once', async () => {
    const runtime = createRuntime(groupConfig(), { imageResults: [{ success: true }, { success: false }] });
    await runtime.handle(message('om_fake_partial_images', {
      type: 'post',
      mentioned: [WATCH],
      content: { content: [[{ tag: 'text', text: 'fake partial image reminder' }, { tag: 'img', image_key: 'img_fake_1' }, { tag: 'img', image_key: 'img_fake_2' }]] }
    }));
    assert.equal(coreCalls(runtime).length, 1);
    assert.equal(coreCalls(runtime)[0].noReply, true);
    assert.match(coreCalls(runtime)[0].content, /fake partial image reminder/);
    assert.match(coreCalls(runtime)[0].content, /附件没下到/);
    assert.equal(groupWrites(runtime).length, 0);
  });
});

const filePost = { content: [[{ tag: 'text', text: 'fake post with file' }]], files: [{ file_key: 'file_fake_post', file_name: 'fake-plan.pdf' }] };

test('passive rich-text post with a file is downloaded and delivered without group writes', async t => {
  for (const [name, config, mentioned] of [
    ['watched person', groupConfig(), [WATCH]],
    ['read-only smart group', groupConfig({ mode: 'smart', readOnly: true }), []]
  ]) {
    await t.test(name, async () => {
      const runtime = createRuntime(config, { fileResult: { success: true } });
      runtime.env.isSenderAllowedInGroup = () => true;
      await runtime.handle(message('om_fake_post_file', { type: 'post', mentioned, content: filePost }));
      const [call, ...rest] = coreCalls(runtime);
      assert.equal(rest.length, 0);
      assert.equal(call.noReply, true);
      assert.match(call.content, /fake post with file/);
      assert.match(call.content, /\[file: fake-plan\.pdf, saved: /);
      assert.match(call.content, /Passive source group: Fake Group; message_id: om_fake_post_file/);
      assert.equal(groupWrites(runtime).length, 0);
    });
  }

  await t.test('failed download still delivers the text', async () => {
    const runtime = createRuntime(groupConfig());
    await runtime.handle(message('om_fake_post_file_failed', { type: 'post', mentioned: [WATCH], content: filePost }));
    assert.equal(coreCalls(runtime).length, 1);
    assert.equal(coreCalls(runtime)[0].noReply, true);
    assert.match(coreCalls(runtime)[0].content, /fake post with file[\s\S]*\[file download failed: fake-plan\.pdf\]/);
    assert.equal(groupWrites(runtime).length, 0);
  });
});

test('smart group post with a file and no mention keeps metadata only', async () => {
  const runtime = createRuntime(groupConfig({ mode: 'smart' }));
  await runtime.handle(message('om_fake_post_smart', { type: 'post', content: filePost }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, false);
  assert.match(coreCalls(runtime)[0].content, /file_key: file_fake_post, msg_id: om_fake_post_smart/);
});

test('same-group passive messages share a timed-out lookup and preserve arrival order', async () => {
  const config = groupConfig({ readOnly: true });
  delete config.groups[CHAT].name;
  const runtime = createRuntime(config, { lookup: () => new Promise(() => {}) });
  const first = runtime.handle(message('om_fake_order_1', { mentioned: [BOT] }));
  await new Promise(resolve => setTimeout(resolve, 15));
  const second = runtime.handle(message('om_fake_order_2', { mentioned: [BOT] }));
  await Promise.all([first, second]);
  assert.equal(runtime.calls.filter(call => call.kind === 'chatLookup').length, 1);
  assert.deepEqual(coreCalls(runtime).map(call => call.endpoint.match(/msg:([^|]+)/)?.[1]), ['om_fake_order_1', 'om_fake_order_2']);
  assert.ok(coreCalls(runtime).every(call => call.noReply));
});

test('successful group-name lookups are cached and failed lookups can retry', async t => {
  await t.test('cache a successful lookup for later messages', async () => {
    const config = groupConfig({ readOnly: true });
    delete config.groups[CHAT].name;
    const runtime = createRuntime(config, { lookup: async () => ({ success: true, chat: { name: 'Fake API Group' } }) });
    await runtime.handle(message('om_fake_name_cache_1', { mentioned: [BOT] }));
    await runtime.handle(message('om_fake_name_cache_2', { mentioned: [BOT] }));
    assert.equal(runtime.calls.filter(call => call.kind === 'chatLookup').length, 1);
    assert.ok(coreCalls(runtime).every(call => call.content.includes('Fake API Group')));
  });

  await t.test('do not cache failed lookups', async () => {
    const config = groupConfig({ readOnly: true });
    delete config.groups[CHAT].name;
    const runtime = createRuntime(config, { lookup: async () => ({ success: false }) });
    await runtime.handle(message('om_fake_name_fail_1', { mentioned: [BOT] }));
    await runtime.handle(message('om_fake_name_fail_2', { mentioned: [BOT] }));
    assert.equal(runtime.calls.filter(call => call.kind === 'chatLookup').length, 2);
    assert.ok(coreCalls(runtime).every(call => call.content.includes(CHAT)));
  });
});

test('without watchMentions or readOnly, ordinary group behavior matches the baseline contract', async () => {
  const config = groupConfig();
  config.watchMentions = [];
  config.groups[CHAT] = { name: 'Fake Group', mode: 'mention' };
  const runtime = createRuntime(config);
  await runtime.handle(message('om_fake_baseline_bot', { mentioned: [BOT] }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, false);
  assert.equal(runtime.calls.filter(call => call.kind === 'typing').length, 1);
  assert.doesNotMatch(coreCalls(runtime)[0].content, /Passive source group|另外私下提醒关注人/);

  const ordinary = createRuntime(config);
  await ordinary.handle(message('om_fake_baseline_plain'));
  assert.equal(coreCalls(ordinary).length, 0);
  assert.equal(groupWrites(ordinary).length, 0);
});

test('read-only access denial stays silent; authorized bot mention remains passive', async t => {
  await t.test('authorized sender can trigger a passive bot-only delivery', async () => {
    const runtime = createRuntime(groupConfig({ readOnly: true }));
    await runtime.handle(message('om_fake_readonly_allowed', { mentioned: [BOT] }));
    assert.equal(coreCalls(runtime).length, 1);
    assert.equal(coreCalls(runtime)[0].noReply, true);
    assert.equal(groupWrites(runtime).length, 0);
    assert.equal(runtime.calls.filter(call => call.kind === 'typing').length, 0);
  });
  await t.test('sender denied by allowFrom', async () => {
    const runtime = createRuntime(groupConfig({ readOnly: true, allowFrom: ['ou_fake_authorized'] }));
    await runtime.handle(message('om_fake_readonly_denied', { mentioned: [BOT] }));
    assert.equal(coreCalls(runtime).length, 0);
    assert.equal(groupWrites(runtime).length, 0);
  });
  await t.test('group policy disabled without watched mention', async () => {
    const config = groupConfig({ readOnly: true });
    config.groupPolicy = 'disabled';
    const runtime = createRuntime(config);
    await runtime.handle(message('om_fake_disabled_readonly', { mentioned: [BOT] }));
    assert.equal(coreCalls(runtime).length, 0);
    assert.equal(groupWrites(runtime).length, 0);
  });
});

test('non-passive partial image failure keeps the baseline body', async () => {
  const config = groupConfig();
  config.watchMentions = [];
  const runtime = createRuntime(config, { imageResults: [{ success: true }, { success: false }] });
  await runtime.handle(message('om_fake_nonpassive_partial', {
    type: 'post',
    mentioned: [BOT],
    content: { content: [[{ tag: 'img', image_key: 'img_fake_1' }, { tag: 'img', image_key: 'img_fake_2' }]] }
  }));
  assert.equal(coreCalls(runtime).length, 1);
  assert.equal(coreCalls(runtime)[0].noReply, false);
  assert.doesNotMatch(coreCalls(runtime)[0].content, /附件没下到/);
});
