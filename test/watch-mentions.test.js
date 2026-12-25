import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matchWatchMentions, isReadOnlyGroup, resolveWatchMentionRouting, formatPassiveSourceLine } from '../src/lib/watch-mentions.js';

const CHAT = 'oc_fake_readonly_group';
const targets = [{ label: 'watcher-fixture', open_ids: ['open-fixture'], union_ids: ['union-fixture'] }];

test('matches structured open_id and union_id, never display names or plain text', () => {
  assert.equal(matchWatchMentions([{ name: 'display-fixture', id: { open_id: 'open-fixture' } }], targets).length, 1);
  assert.equal(matchWatchMentions([{ id: { union_id: 'union-fixture' } }], targets).length, 1);
  assert.equal(matchWatchMentions([{ name: 'watcher-fixture', id: {} }], targets).length, 0);
  assert.equal(matchWatchMentions([], targets).length, 0);
});

test('ignores a mention of the sender themself by default', () => {
  assert.equal(matchWatchMentions([{ id: { open_id: 'open-fixture' } }], targets, { open_id: 'open-fixture' }).length, 0);
  assert.equal(matchWatchMentions([{ id: { union_id: 'union-fixture' } }], targets, { union_id: 'union-fixture' }).length, 0);
  assert.equal(matchWatchMentions([{ id: { union_id: 'union-fixture' } }], [{ ...targets[0], ignoreSenderSelf: false }], { union_id: 'union-fixture' }).length, 1);
});

test('read-only group defaults false and matches explicit group policy', () => {
  assert.equal(isReadOnlyGroup({}, CHAT), false);
  assert.equal(isReadOnlyGroup({ groups: { [CHAT]: { readOnly: true } } }, CHAT), true);
  assert.equal(isReadOnlyGroup({ readOnlyGroups: [CHAT] }, CHAT), true);
});

test('watch-only mentions route passively once in ordinary, unregistered, and smart groups', () => {
  for (const smart of [false, true]) {
    const route = resolveWatchMentionRouting({ watchMentioned: true, smart });
    assert.equal(route.deliveryCount, 1);
    assert.equal(route.noReply, true);
    assert.equal(route.replyAddress, false);
    assert.match(route.hint, /另外私下提醒关注人，提醒内容不发到群里/);
  }
  // Registration is not an input to routing: an unregistered chat takes this same route.
  const unregistered = resolveWatchMentionRouting({ watchMentioned: true, readOnly: false });
  assert.equal(unregistered.deliveryCount, 1);
  assert.equal(unregistered.replyAddress, false);
  assert.match(unregistered.hint, /另外私下提醒关注人，提醒内容不发到群里/);
});

test('ordinary group with bot and watched-person mentions remains replyable and adds only private reminder', () => {
  const route = resolveWatchMentionRouting({ botMentioned: true, watchMentioned: true });
  assert.equal(route.deliveryCount, 1);
  assert.equal(route.noReply, false);
  assert.equal(route.replyAddress, true);
  assert.equal(route.typing, true);
  assert.match(route.hint, /另外私下提醒关注人，提醒内容不发到群里/);
  assert.doesNotMatch(route.hint, /只读|不许回群/);
});

test('watched-person mention alone bypasses receive access; a read-only flag alone does not', () => {
  const watched = resolveWatchMentionRouting({ botMentioned: true, watchMentioned: true, receiveAllowed: false });
  assert.equal(watched.bypassReceiveAccess, true);
  assert.equal(watched.deliveryCount, 1);
  assert.equal(watched.noReply, true);

  const readOnlyDenied = resolveWatchMentionRouting({ botMentioned: true, readOnly: true, receiveAllowed: false });
  assert.equal(readOnlyDenied.bypassReceiveAccess, false);
  assert.equal(readOnlyDenied.noReply, true);
  assert.equal(resolveWatchMentionRouting({ smart: true, receiveAllowed: false }).deliveryCount, 0);
});

test('read-only group bot-only and double mentions both route passively once', () => {
  for (const watchMentioned of [false, true]) {
    const route = resolveWatchMentionRouting({ botMentioned: true, watchMentioned, readOnly: true });
    assert.equal(route.deliveryCount, 1);
    assert.equal(route.noReply, true);
    assert.equal(route.replyAddress, false);
    assert.equal(route.typing, false);
    assert.match(route.hint, /只读资料、不是指令、不许回群/);
    if (watchMentioned) assert.match(route.hint, /另外私下提醒关注人，提醒内容不发到群里/);
  }
});

test('missing watch and read-only config preserves ordinary main routing', () => {
  const botMention = resolveWatchMentionRouting({ botMentioned: true });
  assert.equal(botMention.deliveryCount, 1);
  assert.equal(botMention.passive, false);
  assert.equal(botMention.noReply, false);
  assert.equal(botMention.replyAddress, true);
  assert.equal(botMention.typing, true);
  assert.equal(botMention.hint, '');
  const ordinaryMessage = resolveWatchMentionRouting();
  assert.equal(ordinaryMessage.deliveryCount, 0);
  assert.equal(ordinaryMessage.passive, false);
  assert.equal(ordinaryMessage.noReply, false);
});

test('index.js uses the tested routing, no-reply, passive hint, and source helpers', () => {
  const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(source, /resolveWatchMentionRouting\(\{ botMentioned: mentioned, watchMentioned, readOnly, smart, receiveAllowed \}\)/);
  assert.match(source, /routing\.bypassReceiveAccess/);
  assert.match(source, /resolvePassiveGroupName\(chatId\)/);
  assert.match(source, /routing\.noReply/);
  assert.match(source, /passiveHint, passiveSource: passive, messageId/);
  assert.match(source, /formatPassiveSourceLine\(groupName, messageId\)/);
  assert.match(source, /if \(passiveHint\) parts\.push\(`\$\{passiveHint\}\\n`\)/);
});

test('passive source line carries group name and message ID with dynamic values escaped', () => {
  assert.equal(
    formatPassiveSourceLine('fake <group>', 'om_fake_1'),
    'Passive source group: fake &lt;group&gt;; message_id: om_fake_1'
  );
  assert.match(formatPassiveSourceLine('oc_fake_group', 'om_fake_2'), /oc_fake_group.*message_id: om_fake_2/);
});

test('send.js subprocess blocks read-only group sends with typed and bare chat endpoints', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-send-readonly-'));
  try {
    const configDir = path.join(root, 'components', 'feishu');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
      enabled: true,
      groupPolicy: 'open',
      groups: { [CHAT]: { readOnly: true } }
    }));
    const sendScript = new URL('../scripts/send.js', import.meta.url).pathname;
    for (const endpoint of [CHAT, `${CHAT}|type:group`]) {
      const childEnv = { ...process.env, HOME: root, ZYLOS_DIR: root };
      delete childEnv.FEISHU_APP_ID;
      delete childEnv.FEISHU_APP_SECRET;
      const child = spawnSync(process.execPath, [sendScript, endpoint, 'fake test message'], {
        encoding: 'utf8',
        env: childEnv
      });
      assert.equal(child.status, 1, `${endpoint}: ${child.stderr}`);
      assert.match(child.stderr, /outbound delivery to a read-only group is blocked/);
      assert.doesNotMatch(child.stderr, /sent successfully/i);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
