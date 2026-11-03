#!/usr/bin/env node
/**
 * C4 Communication Bridge Interface for zylos-feishu
 *
 * Usage:
 *   ./send.js <endpoint_id> "message text"
 *   ./send.js <endpoint_id> "[MEDIA:image]/path/to/image.png"
 *   ./send.js <endpoint_id> "[MEDIA:file]/path/to/document.pdf"
 *   ./send.js <endpoint_id> "[MEDIA:card]/path/to/card.json"
 *
 * Exit codes:
 *   0 - Success
 *   1 - Error
 */

import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });

import {
  getConfig,
  getResponseStreamMainTimeoutMs,
  getStreamProcessDisplay,
  DATA_DIR,
  getCredentials,
} from '../src/lib/config.js';
import { chooseReplyTarget } from '../src/lib/reply-target.js';
import { sendCard } from '../src/lib/card-send.js';
import { installConsoleRedaction, registerSecrets } from '../src/lib/redact.js';
import { shouldUseCard } from '../src/lib/card-decision.js';
import { createReplyReceipts } from '../src/lib/reply-receipts.js';
import { sendMarkdownCard, replyMarkdownCard } from '../src/lib/message.js';
import { convertAtMentionsForCard } from '../src/lib/at-mention.js';
import { sendToGroup, sendMessage, uploadImage, sendImage, uploadFile, sendFile, replyToMessage } from '../src/lib/message.js';
import { initMention, buildMentionContent, buildMentionMarkdown, resolveMentionMapForChat } from '../src/lib/mention.js';
import { getClient } from '../src/lib/client.js';
import { createConversationResponseStream } from '../src/lib/conversation-response-stream.js';
import {
  completedCardFailureAction,
  requestIdForC4Delivery,
} from '../src/lib/c4-delivery-policy.js';
import {
  parseTaskCommentReplyEndpoint,
} from '../src/lib/task-comment-production.js';
import { createTaskCommentReplyProduction } from '../src/lib/task-comment-reply-production.js';
import { isTaskCommentsEnabled } from '../src/lib/task-comment-runtime-policy.js';
import { isSilentResponse } from '../src/lib/silent-response.js';
import {
  openTypingDoneMarkerStore,
  settlementMessageIdFromEndpoint,
} from '../src/lib/typing-done-marker.js';

const TYPING_DIR = path.join(DATA_DIR, 'typing');
const typingDoneMarkers = openTypingDoneMarkerStore({ directory: TYPING_DIR });

const MAX_LENGTH = 2000;  // Feishu message max length

// Parse arguments
const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('Usage: send.js <endpoint_id> <message>');
  console.error('       send.js <endpoint_id> "[MEDIA:image]/path/to/image.png"');
  console.error('       send.js <endpoint_id> "[MEDIA:file]/path/to/file.pdf"');
  console.error('       send.js <endpoint_id> "[MEDIA:card]/path/to/card.json"');
  process.exit(1);
}

const rawEndpoint = args[0];
const message = args.slice(1).join(' ');
const taskCommentReplyEndpoint = parseTaskCommentReplyEndpoint(rawEndpoint);

/**
 * Parse structured endpoint string.
 * Format: chatId|type:group|root:rootId|parent:parentId|msg:messageId
 * Backward compatible: plain chatId without | works as before.
 */
const ENDPOINT_KEYS = new Set(['type', 'root', 'parent', 'msg', 'thread']);

function parseEndpoint(endpoint) {
  const parts = endpoint.split('|');
  const result = { chatId: parts[0] };
  for (const part of parts.slice(1)) {
    const colonIdx = part.indexOf(':');
    if (colonIdx > 0) {
      const key = part.substring(0, colonIdx);
      if (!ENDPOINT_KEYS.has(key)) continue;
      const value = part.substring(colonIdx + 1);
      result[key] = value;
    }
  }
  return result;
}

const parsedEndpoint = parseEndpoint(rawEndpoint);
const endpointId = parsedEndpoint.chatId;

if (isSilentResponse(message)) {
  settleAssistantReplyPresence();
  process.exit(0);
}

// Check if component is enabled
const config = getConfig();
installConsoleRedaction();
registerSecrets(process.env.FEISHU_APP_SECRET);
const receipts = createReplyReceipts({ enabled: config.c4?.replyReceipts, token: process.env.ZYLOS_REPLY_RECEIPT_TOKEN });
if (!config.enabled) {
  console.error('Error: feishu is disabled in config');
  process.exit(1);
}

// Recognize card media before the generic media regex, including empty paths.
const CARD_MEDIA_PREFIX = '[MEDIA:card]';
const isCardMessage = message.startsWith(CARD_MEDIA_PREFIX);
const cardPath = isCardMessage ? message.slice(CARD_MEDIA_PREFIX.length) : '';
const mediaMatch = isCardMessage ? null : message.match(/^\[MEDIA:(\w+)\](.+)$/);

/**
 * Split long message into chunks (markdown-aware).
 * Ensures code blocks (```) are not split across chunks.
 */
function splitMessage(text, maxLength) {
  if (text.length <= maxLength) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      const finalChunk = remaining.trim();
      if (finalChunk.length > 0) {
        chunks.push(finalChunk);
      }
      break;
    }

    let breakAt = maxLength;

    // Check if we're inside a code block at the break point
    const segment = remaining.substring(0, breakAt);
    const fenceMatches = segment.match(/```/g);
    const insideCodeBlock = fenceMatches && fenceMatches.length % 2 !== 0;

    if (insideCodeBlock) {
      // Find the start of this unclosed code block and break before it
      const lastFenceStart = segment.lastIndexOf('```');
      // Look for a newline before the code fence to break cleanly
      const lineBeforeFence = remaining.lastIndexOf('\n', lastFenceStart - 1);
      if (lineBeforeFence > maxLength * 0.2) {
        breakAt = lineBeforeFence;
      } else {
        // Code block is too large; find its end and include the whole block
        const fenceEnd = remaining.indexOf('```', lastFenceStart + 3);
        if (fenceEnd !== -1) {
          const blockEnd = remaining.indexOf('\n', fenceEnd + 3);
          breakAt = blockEnd !== -1 ? blockEnd + 1 : fenceEnd + 3;
        }
        // If block end exceeds maxLength, fall back to hard break
        if (breakAt > maxLength) {
          breakAt = maxLength;
        }
      }
    } else {
      // Not inside code block: try to break at a clean boundary
      const chunk = remaining.substring(0, breakAt);

      // Prefer breaking at double newline (paragraph boundary)
      const lastParaBreak = chunk.lastIndexOf('\n\n');
      if (lastParaBreak > maxLength * 0.3) {
        breakAt = lastParaBreak + 1;
      } else {
        // Try to break at last newline
        const lastNewline = chunk.lastIndexOf('\n');
        if (lastNewline > maxLength * 0.3) {
          breakAt = lastNewline;
        } else {
          // Try to break at last space
          const lastSpace = chunk.lastIndexOf(' ');
          if (lastSpace > maxLength * 0.3) {
            breakAt = lastSpace;
          }
        }
      }
    }

    const nextChunk = remaining.substring(0, breakAt).trim();
    if (nextChunk.length > 0) {
      chunks.push(nextChunk);
    }
    remaining = remaining.substring(breakAt).trim();
  }

  return chunks;
}

const CARD_MAX_LENGTH = 4000;

// Inside a Feishu topic thread (endpoint has `thread:`), keep replies in the thread.
function threadOpts() {
  return { replyInThread: Boolean(parsedEndpoint.thread) };
}

/**
 * Send a single chunk as a markdown card, with routing logic.
 * Falls back to plain text on card failure.
 */
async function sendCardChunk(chunk, isFirstChunk) {
  const { chatId } = parsedEndpoint;
  // The card API speaks a different @-mention syntax than text messages do
  // (<at id=x></at> vs <at user_id="x">Name</at>). Callers write the text form —
  // it is the only one documented for c4-send and the one that works on the
  // text path — so convert here, or every mention in a markdown-bearing message
  // renders as literal text and notifies nobody. See src/lib/at-mention.js.
  const cardChunk = convertAtMentionsForCard(chunk);
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let result;

  if (replyTarget) {
    try {
      result = await replyMarkdownCard(replyTarget, cardChunk, threadOpts());
    } catch (err) {
      console.log('[feishu] Card reply threw, falling back:', err.message);
      result = { success: false };
    }
    if (!result.success) {
      result = await sendMarkdownCard(chatId, cardChunk);
    }
  } else {
    result = await sendMarkdownCard(chatId, cardChunk);
  }

  return result;
}


/**
 * Send text message with auto-chunking.
 * When useMarkdownCard is enabled, all ordinary assistant text uses the same
 * completed response card as the direct streaming conversation path.
 * Routing logic (unified for DM and group):
 *   - Topic/reply (root exists): ALL chunks reply to parent||root (stay in thread)
 *   - Group @mention (no root): first chunk replies to msg, rest use sendToGroup
 *   - DM (no root): sendMessage directly
 *   - Fallback: sendToGroup
 * Reply failures fall back to sendMessage (DM) or sendToGroup (group).
 */
async function sendText(endpoint, text) {
  const useCard = shouldUseCard(config.message, text);
  const { chatId, type } = parsedEndpoint;
  const isDM = type === 'p2p';

  if (useCard) {
    const requestId = requestIdForC4Delivery(process.env);
    if (!requestId) {
      console.warn('[feishu] Unified card skipped: Core did not provide a stable C4 delivery identity');
      const cardChunks = splitMessage(text, CARD_MAX_LENGTH);
      for (let i = 0; i < cardChunks.length; i++) {
        let result = await sendCardChunk(cardChunks[i], i === 0);
        if (!result.success) {
          const plainChunks = splitMessage(cardChunks[i], MAX_LENGTH);
          for (let j = 0; j < plainChunks.length; j++) {
            result = await sendPlainTextChunk(endpoint, plainChunks[j], i === 0 && j === 0);
            if (!result.success) throw new Error(result.message);
            receipts.collect(result);
          }
        } else receipts.collect(result);
      }
      return;
    } else {
      const replyToMessageId = chooseReplyTarget(parsedEndpoint, { isFirstChunk: true, quoteDirectMessage: true }) || null;
      const cardText = convertAtMentionsForCard(buildMentionMarkdown(text, await buildMentionContext()));
      try {
        const responseStream = createConversationResponseStream({
          client: getClient(),
          processDisplay: getStreamProcessDisplay(config),
          mainTimeoutMs: getResponseStreamMainTimeoutMs(config),
          preferPlainPlaceholder: config.message?.useMarkdownCard === false,
        });
        await responseStream.sendCompleted({
          requestId,
          target: {
            chatId,
            chatType: isDM ? 'p2p' : 'group',
            replyToMessageId,
          },
          output: cardText,
        });
        return;
      } catch (error) {
        if (completedCardFailureAction(error) !== 'fallback_text') throw error;
        console.log('[feishu] Completed card send failed, falling back to text:', error.message);
      }
    }
  }

  const chunks = splitMessage(text, MAX_LENGTH);

  for (let i = 0; i < chunks.length; i++) {
    const isFirstChunk = i === 0;
    const result = await sendPlainTextChunk(endpoint, chunks[i], isFirstChunk);

    if (!result.success) {
      throw new Error(result.message);
    }
    // Small delay between chunks
    if (i < chunks.length - 1) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  if (chunks.length > 1) {
    console.log(`Sent ${chunks.length} chunks`);
  }
}

// Initialize mention system (loads cache + override_map, starts periodic sync)
initMention();

/**
 * Build the mention resolution context for THIS outgoing message (issue #81).
 *
 * open_id is context-scoped: for group sends we resolve names against the
 * target chat's live member list (real-time fetch, short TTL cache) instead
 * of trusting the global override_map. DMs keep the legacy map — there is no
 * group member context to resolve against.
 */
async function buildMentionContext() {
  const { chatId, type } = parsedEndpoint;
  if (type === 'p2p' || !chatId) return {};
  try {
    const resolved = await resolveMentionMapForChat(chatId);
    return { map: resolved.map, liveNames: resolved.liveNames, chatId: resolved.chatId };
  } catch (err) {
    console.warn('[feishu] Mention context resolution failed, using fallback map:', err.message);
    return { chatId };
  }
}

/**
 * Send a single chunk as plain text with routing logic.
 */
async function sendPlainTextChunk(endpoint, chunk, isFirstChunk) {
  const { chatId, type } = parsedEndpoint;
  const isDM = type === 'p2p';
  // Quote the triggering DM message inline; never inherit its old thread.
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  // Resolve configured @names before choosing the transport. Plain text stays
  // `text`; resolved mentions use Feishu's rich-text `post` representation.
  // Group sends resolve against the target chat's live member list (issue #81).
  const { msgType, content } = buildMentionContent(chunk, await buildMentionContext());
  let result;

  if (replyTarget) {
    try {
      result = await replyToMessage(replyTarget, content, msgType, threadOpts());
    } catch (err) {
      console.log('[feishu] Reply threw, falling back:', err.message);
      result = { success: false };
    }
    if (!result.success) {
      console.log('[feishu] Reply failed, falling back:', result.message);
      result = isDM
        ? await sendMessage(chatId, content, 'chat_id', msgType)
        : await sendToGroup(endpoint, content, msgType);
    }
  } else if (isDM) {
    result = await sendMessage(chatId, content, 'chat_id', msgType);
  } else {
    result = await sendToGroup(endpoint, content, msgType);
  }

  receipts.collect(result);
  return result;
}

/**
 * Send media (image, file, or a Card 2.0 JSON file).
 * Thread-aware: in topic threads, reply to parent||root to stay in topic.
 */
async function sendMedia(type, filePath) {
  const trimmedPath = filePath.trim();
  const { chatId, root, parent } = parsedEndpoint;
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint);

  if (type === 'card') {
    const cardJson = fs.readFileSync(trimmedPath, 'utf8');
    let card;
    try {
      card = JSON.parse(cardJson);
    } catch {
      throw new Error('Invalid card JSON file');
    }
    if (!card || typeof card !== 'object' || Array.isArray(card) ||
        card.schema !== '2.0' || !Array.isArray(card.body?.elements)) {
      throw new Error('Expected a Feishu Card 2.0 JSON file');
    }
    const content = JSON.stringify(card);
    if (replyTarget) {
      const targets = [replyTarget];
      if (parent && root && parent !== root) targets.push(root);
      for (const target of targets) {
        try {
          const result = await replyToMessage(target, content, 'interactive');
          if (result.success) return;
          console.log('[feishu] Card reply failed, falling back:', result.message);
        } catch (err) {
          console.log('[feishu] Card reply threw, falling back:', err.message);
        }
      }
    }
    const sendResult = await sendMessage(chatId, content, 'chat_id', 'interactive');
    if (!sendResult.success) {
      throw new Error(`Failed to send card: ${sendResult.message}`);
    }
  } else if (type === 'image') {
    const uploadResult = await uploadImage(trimmedPath);
    if (!uploadResult.success) {
      throw new Error(`Failed to upload image: ${uploadResult.message}`);
    }
    if (replyTarget) {
      try {
        const result = await replyToMessage(replyTarget, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
        if (result.success) { receipts.collect(result); return; }
        console.log('[feishu] Image reply failed, falling back to sendImage:', result.message);
        if (parent && root && parent !== root) {
          const rootReply = await replyToMessage(root, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
          if (rootReply.success) { receipts.collect(rootReply); return; }
          console.log('[feishu] Image root reply fallback failed, falling back to sendImage:', rootReply.message);
        }
      } catch (err) {
        console.log('[feishu] Image reply threw, falling back:', err.message);
        if (parent && root && parent !== root) {
          try {
            const rootReply = await replyToMessage(root, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
            if (rootReply.success) { receipts.collect(rootReply); return; }
          } catch {}
        }
      }
    }
    const sendResult = await sendImage(chatId, uploadResult.imageKey);
    if (!sendResult.success) {
      throw new Error(`Failed to send image: ${sendResult.message}`);
    }
    receipts.collect(sendResult);
  } else if (type === 'file') {
    const uploadResult = await uploadFile(trimmedPath);
    if (!uploadResult.success) {
      throw new Error(`Failed to upload file: ${uploadResult.message}`);
    }
    if (replyTarget) {
      try {
        const result = await replyToMessage(replyTarget, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
        if (result.success) { receipts.collect(result); return; }
        console.log('[feishu] File reply failed, falling back to sendFile:', result.message);
        if (parent && root && parent !== root) {
          const rootReply = await replyToMessage(root, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
          if (rootReply.success) { receipts.collect(rootReply); return; }
          console.log('[feishu] File root reply fallback failed, falling back to sendFile:', rootReply.message);
        }
      } catch (err) {
        console.log('[feishu] File reply threw, falling back:', err.message);
        if (parent && root && parent !== root) {
          try {
            const rootReply = await replyToMessage(root, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
            if (rootReply.success) { receipts.collect(rootReply); return; }
          } catch {}
        }
      }
    }
    const sendResult = await sendFile(chatId, uploadResult.fileKey);
    if (!sendResult.success) {
      throw new Error(`Failed to send file: ${sendResult.message}`);
    }
    receipts.collect(sendResult);
  } else {
    throw new Error(`Unsupported media type: ${type}`);
  }
}

/**
 * Write a typing-done marker file so index.js can remove the typing indicator.
 * The marker file name is the original trigger message ID.
 */
function markTypingDone(msgId) {
  const messageId = settlementMessageIdFromEndpoint(rawEndpoint);
  if (!messageId) return false;
  if (msgId !== messageId) {
    throw new Error('terminal delivery route has no exact source message identity');
  }
  typingDoneMarkers.mark(messageId);
  return true;
}

function settleAssistantReplyPresence() {
  if (taskCommentReplyEndpoint) return false;
  markTypingDone(parsedEndpoint.msg);
  return true;
}

/**
 * Notify index.js to record the bot's outgoing message into in-memory history.
 */
async function recordOutgoing(text) {
  let internalSecret = process.env.FEISHU_INTERNAL_SECRET;
  if (!internalSecret) {
    // Fallback: read token from file (written by index.js at startup)
    try {
      internalSecret = fs.readFileSync(path.join(DATA_DIR, '.internal-token'), 'utf8').trim();
    } catch {}
  }
  registerSecrets(internalSecret);
  if (!internalSecret) {
    console.warn('[feishu] Warning: FEISHU_INTERNAL_SECRET not set — record-outgoing will be rejected (403)');
    return;
  }
  const port = config.webhook_port || 3458;
  const safeText = String(text || '').slice(0, 4000);
  const body = JSON.stringify({
    chatId: parsedEndpoint.chatId,
    threadId: parsedEndpoint.thread || null,
    text: safeText
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    await fetch(`http://127.0.0.1:${port}/internal/record-outgoing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': internalSecret,
      },
      body,
      signal: controller.signal
    });
  } catch { /* non-critical */ }
  finally {
    clearTimeout(timer);
  }
}

async function send() {
  try {
    if (taskCommentReplyEndpoint) {
      if (!isTaskCommentsEnabled(process.env)) {
        throw new Error('Task comment replies are disabled');
      }
      if (mediaMatch || isCardMessage) throw new Error('Task comment replies currently support text only');
      const [
        { getClient },
        { openTaskCommentStore },
        { loadTaskCommentReplyCoreDependencies },
      ] = await Promise.all([
        import('../src/lib/client.js'),
        import('../src/lib/task-comment-store.js'),
        import('../src/lib/task-comment-core-dependencies.js'),
      ]);
      const appId = getCredentials().app_id;
      if (!appId) throw new Error('FEISHU_APP_ID is required for Task comment replies');
      const scopedTaskCommentReplyEndpoint = parseTaskCommentReplyEndpoint(rawEndpoint, { appId });
      const { openCore, createCoordinator } = await loadTaskCommentReplyCoreDependencies({
        env: process.env,
      });
      const core = openCore();
      let store;
      try {
        store = openTaskCommentStore({ dbPath: path.join(DATA_DIR, 'task-comments.db') });
        const outbound = createTaskCommentReplyProduction({
          appId,
          core,
          store,
          client: getClient(),
          createCoordinator,
        });
        await outbound.reply({
          ...scopedTaskCommentReplyEndpoint,
          content: message,
        });
      } finally {
        try {
          store?.close();
        } finally {
          core.close();
        }
      }
    } else {
      const assistantRequestId = process.env.C4_ASSISTANT_REQUEST_ID || null;
      let streamed = false;
      if (assistantRequestId && !mediaMatch && !isCardMessage) {
        try {
          const responseStream = createConversationResponseStream({
            client: getClient(),
            processDisplay: getStreamProcessDisplay(config),
            mainTimeoutMs: getResponseStreamMainTimeoutMs(config),
            preferPlainPlaceholder: config.message?.useMarkdownCard === false,
          });
          const result = await responseStream.completeWithFullAnswer({
            requestId: assistantRequestId,
            output: message,
          });
          streamed = result.handled === true;
        } catch (error) {
          // The durable stream owns this assistant request. The two-card
          // terminal delivers the answer as new message(s) keyed by a stable
          // per-part Feishu uuid, so retries of this same request are
          // deduplicated by Feishu; re-throwing keeps that single path.
          throw error;
        }
      }

      if (streamed) {
        await recordOutgoing(message);
      } else if (isCardMessage) {
        const result = await sendCard({ ...parsedEndpoint, cardPath }, { replyToMessage, sendMessage });
        console.log(`[feishu] card sent message_id=${result.messageId || 'unknown'} via=${result.via}`);
        receipts.collect(result);
        await recordOutgoing(`[sent card] ${result.summary}`);
      } else if (mediaMatch) {
        const [, mediaType, mediaPath] = mediaMatch;
        await sendMedia(mediaType, mediaPath);
        await recordOutgoing(mediaType === 'card' ? '[sent card]' : mediaType === 'image' ? '[sent image]' : '[sent file]');
      } else {
        await sendText(endpointId, message);
        await recordOutgoing(message);
      }
    }
    // Task comments have no inbound message reaction lifecycle. Ordinary
    // assistant replies must durably settle their exact trigger message.
    settleAssistantReplyPresence();
    receipts.emit();
    console.log('Message sent successfully');
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

send();
