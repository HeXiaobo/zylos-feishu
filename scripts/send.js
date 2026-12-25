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

import '../src/lib/load-env.js';
import fs from 'fs';
import path from 'path';

import { getConfig, DATA_DIR } from '../src/lib/config.js';
import { isReadOnlyGroup } from '../src/lib/watch-mentions.js';
import { chooseReplyTarget } from '../src/lib/reply-target.js';
import { shouldUseCard } from '../src/lib/card-mode.js';
import { buildPostTextParagraph, convertAtMentionsForCard } from '../src/lib/at-mention.js';
import { installConsoleRedaction, registerSecrets } from '../src/lib/redact.js';
import { readOutbound, withOpenAttachments } from '../src/lib/outbound-attachments.js';
import { buildMarkdownCard, sendToGroup, sendMessage, uploadImage, sendImage, uploadFile, sendFile, replyToMessage, sendMarkdownCard, replyMarkdownCard } from '../src/lib/message.js';
import { initMention, addAutoAt, buildMentionContent, buildMentionMarkdown, buildMentionPostMarkdown, resolveMentionMapForChat } from '../src/lib/mention.js';

// Same log redaction as the service (src/lib/redact.js).
installConsoleRedaction();

const TYPING_DIR = path.join(DATA_DIR, 'typing');

const MAX_LENGTH = 2000;  // Feishu message max length

let outbound;
try {
  outbound = readOutbound(process.argv.slice(2), () => fs.readFileSync(0, 'utf8'));
} catch (error) {
  console.error(`Error: ${error instanceof SyntaxError ? 'Invalid delivery packet JSON' : error.message}`);
  process.exit(1);
}
const { endpoint: rawEndpoint, text: message, attachments } = outbound;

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

if (!attachments.length && message.trim() === '[SKIP]') {
  markTypingDone(parsedEndpoint.msg);
  process.exit(0);
}

// Check if component is enabled
const config = getConfig();
if (parsedEndpoint.type === 'group' && isReadOnlyGroup(config, parsedEndpoint.chatId)) {
  console.error('Error: outbound delivery to a read-only group is blocked');
  process.exit(1);
}
if (!config.enabled) {
  console.error('Error: feishu is disabled in config');
  process.exit(1);
}

// Load the configured fallback map before resolving the target chat's members.
initMention();

async function applyAutoAt(text, mentionContext = null) {
  if (parsedEndpoint.type !== 'group' || !config.mention?.auto_at_names?.length) return text;
  try {
    mentionContext ||= await buildMentionContext();
    return addAutoAt(text, config.mention.auto_at_names, { ...mentionContext, chatType: parsedEndpoint.type });
  } catch (err) {
    console.warn(`[feishu] Automatic @ failed; sending original text: ${err.message}`);
    return text;
  }
}

async function buildMentionContext() {
  const { chatId, type } = parsedEndpoint;
  if (type === 'p2p' || !chatId) return {};
  try {
    const resolved = await resolveMentionMapForChat(chatId);
    return { map: resolved.map, liveNames: resolved.liveNames, chatId: resolved.chatId };
  } catch (err) {
    console.warn(`[feishu] Mention context resolution failed, using fallback map: ${err.message}`);
    return { chatId };
  }
}

// Parse media prefix
const mediaMatch = message.match(/^\[MEDIA:(\w+)\](.+)$/);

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

/**
 * Check if text contains markdown formatting worth rendering as a card.
 * Returns true for code blocks, headers, bold, lists, tables, etc.
 */
function hasMarkdownContent(text) {
  // Code blocks (``` or indented)
  if (/```/.test(text)) return true;
  // Headers (# at start of line)
  if (/^#{1,6}\s/m.test(text)) return true;
  // Bold (**text**)
  if (/\*\*[^*]+\*\*/.test(text)) return true;
  // Bullet or numbered lists (- item or 1. item at start of line)
  if (/^[\s]*[-*]\s/m.test(text) || /^[\s]*\d+\.\s/m.test(text)) return true;
  // Tables (| col | col |)
  if (/\|.+\|/.test(text) && /^[\s]*\|[\s]*[-:]+/m.test(text)) return true;
  return false;
}

// Card max content length (Feishu card body limit ~28KB JSON; keep text under 4000 for safety)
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
  const cardChunk = convertAtMentionsForCard(buildMentionMarkdown(chunk, await buildMentionContext()));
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
 * When useMarkdownCard is enabled and text contains markdown, sends as interactive card.
 * Routing logic (unified for DM and group):
 *   - Topic/reply (root exists): ALL chunks reply to parent||root (stay in thread)
 *   - Group @mention (no root): first chunk replies to msg, rest use sendToGroup
 *   - DM (no root): sendMessage directly
 *   - Fallback: sendToGroup
 * Reply failures fall back to sendMessage (DM) or sendToGroup (group).
 */
async function sendText(endpoint, text) {
  text = await applyAutoAt(text);
  const useCard = shouldUseCard(config.message, text, hasMarkdownContent);
  const maxLen = useCard ? CARD_MAX_LENGTH : MAX_LENGTH;
  const chunks = splitMessage(text, maxLen);
  const { chatId, root, parent, msg, type } = parsedEndpoint;
  const isDM = type === 'p2p';
  const isGroup = type === 'group';

  for (let i = 0; i < chunks.length; i++) {
    let result;
    const isFirstChunk = i === 0;

    if (useCard) {
      result = await sendCardChunk(chunks[i], isFirstChunk);
      // Fall back to plain text if card sending fails
      if (!result.success) {
        console.log('[feishu] Card send failed, falling back to text:', result.message);
        // Re-split: card chunks (up to 4000) may exceed plain text limit (2000)
        const subChunks = splitMessage(chunks[i], MAX_LENGTH);
        for (let j = 0; j < subChunks.length; j++) {
          result = await sendPlainTextChunk(endpoint, subChunks[j], isFirstChunk && j === 0);
          if (!result.success) break;
        }
      }
    } else {
      result = await sendPlainTextChunk(endpoint, chunks[i], isFirstChunk);
    }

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

/**
 * Send a single chunk as plain text with routing logic.
 */
async function sendPlainTextChunk(endpoint, chunk, isFirstChunk) {
  const { chatId, type } = parsedEndpoint;
  const isDM = type === 'p2p';
  const mentionContext = await buildMentionContext();
  const mention = buildMentionContent(chunk, mentionContext);
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let result;

  if (replyTarget) {
    try {
      result = await replyToMessage(replyTarget, mention.content, mention.msgType, threadOpts());
    } catch (err) {
      console.log('[feishu] Reply threw, falling back:', err.message);
      result = { success: false };
    }
    if (!result.success) {
      console.log('[feishu] Reply failed, falling back:', result.message);
      result = isDM
        ? await sendMessage(chatId, chunk, 'chat_id', 'text')
        : await sendToGroup(endpoint, mention.content, mention.msgType);
    }
  } else if (isDM) {
    result = await sendMessage(chatId, mention.content, 'chat_id', mention.msgType);
  } else {
    result = await sendToGroup(endpoint, mention.content, mention.msgType);
  }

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
    let cardJson;
    try {
      cardJson = fs.readFileSync(trimmedPath, 'utf8');
    } catch (error) {
      throw new Error(`Cannot read card JSON file: ${error.code || error.message}`);
    }
    let card;
    try {
      card = JSON.parse(cardJson);
    } catch {
      throw new Error('Invalid card JSON file');
    }
    if (!card || typeof card !== 'object' || Array.isArray(card)) {
      throw new Error('Expected a Card 2.0 object');
    }
    if (card.schema !== '2.0' || !card.body || typeof card.body !== 'object' || Array.isArray(card.body) || !Array.isArray(card.body.elements)) {
      throw new Error('Expected Card 2.0 with body.elements array');
    }
    // Preserve the validated source bytes so every card property, including
    // header.template, reaches Feishu unchanged.
    if (replyTarget) {
      const targets = [replyTarget];
      if (parent && root && parent !== root) targets.push(root);
      for (const target of targets) {
        try {
          const result = await replyToMessage(target, cardJson, 'interactive', threadOpts());
          if (result.success) return;
          console.log('[feishu] Card reply failed, falling back:', result.message);
        } catch (err) {
          console.log('[feishu] Card reply threw, falling back:', err.message);
        }
      }
    }
    const sendResult = await sendMessage(chatId, cardJson, 'chat_id', 'interactive');
    if (!sendResult.success) throw new Error(`Failed to send card: ${sendResult.message}`);
  } else if (type === 'image') {
    const uploadResult = await uploadImage(trimmedPath);
    if (!uploadResult.success) {
      throw new Error(`Failed to upload image: ${uploadResult.message}`);
    }
    if (replyTarget) {
      try {
        const result = await replyToMessage(replyTarget, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
        if (result.success) return;
        console.log('[feishu] Image reply failed, falling back to sendImage:', result.message);
        if (parent && root && parent !== root) {
          const rootReply = await replyToMessage(root, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
          if (rootReply.success) return;
          console.log('[feishu] Image root reply fallback failed, falling back to sendImage:', rootReply.message);
        }
      } catch (err) {
        console.log('[feishu] Image reply threw, falling back:', err.message);
        if (parent && root && parent !== root) {
          try {
            const rootReply = await replyToMessage(root, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
            if (rootReply.success) return;
          } catch {}
        }
      }
    }
    const sendResult = await sendImage(chatId, uploadResult.imageKey);
    if (!sendResult.success) {
      throw new Error(`Failed to send image: ${sendResult.message}`);
    }
  } else if (type === 'file') {
    const uploadResult = await uploadFile(trimmedPath);
    if (!uploadResult.success) {
      throw new Error(`Failed to upload file: ${uploadResult.message}`);
    }
    if (replyTarget) {
      try {
        const result = await replyToMessage(replyTarget, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
        if (result.success) return;
        console.log('[feishu] File reply failed, falling back to sendFile:', result.message);
        if (parent && root && parent !== root) {
          const rootReply = await replyToMessage(root, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
          if (rootReply.success) return;
          console.log('[feishu] File root reply fallback failed, falling back to sendFile:', rootReply.message);
        }
      } catch (err) {
        console.log('[feishu] File reply threw, falling back:', err.message);
        if (parent && root && parent !== root) {
          try {
            const rootReply = await replyToMessage(root, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
            if (rootReply.success) return;
          } catch {}
        }
      }
    }
    const sendResult = await sendFile(chatId, uploadResult.fileKey);
    if (!sendResult.success) {
      throw new Error(`Failed to send file: ${sendResult.message}`);
    }
  } else {
    throw new Error(`Unsupported media type: ${type}`);
  }
}

async function sendAttachmentMessage(content, type, isFirstChunk) {
  const { chatId, root } = parsedEndpoint;
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let result;
  if (replyTarget) {
    result = await replyToMessage(replyTarget, content, type, threadOpts());
    if (result.success) return;
    if (root && root !== replyTarget) {
      result = await replyToMessage(root, content, type, threadOpts());
      if (result.success) return;
    }
  }
  result = await sendMessage(chatId, content, 'chat_id', type);
  if (!result.success) throw new Error(result.message);
}

async function sendAttachments(files) {
  const images = [];
  const fileMessages = [];
  for (const attachment of files) {
    if (attachment.kind === 'image') {
      const result = await uploadImage(attachment.path, 'message', attachment);
      if (!result.success) throw new Error(result.message);
      images.push({ tag: 'img', image_key: result.imageKey });
    } else {
      const result = await uploadFile(attachment.path, undefined, attachment);
      if (!result.success) throw new Error(result.message);
      fileMessages.push({ file_key: result.fileKey });
    }
  }

  const mentionContext = message.trim() ? await buildMentionContext() : {};
  const caption = message.trim() ? await applyAutoAt(message, mentionContext) : message;
  const useCard = shouldUseCard(config.message, caption, hasMarkdownContent);
  const chunks = caption.trim() ? splitMessage(caption, MAX_LENGTH) : [];
  let sent = 0;
  for (const [index, chunk] of chunks.entries()) {
    const plainMention = buildMentionContent(chunk, mentionContext);
    const plainContent = plainMention.msgType === 'post'
      ? JSON.parse(plainMention.content).zh_cn.content[0]
      : plainMention.content;
    if (images.length && index === chunks.length - 1) {
      const body = useCard
        ? [{ tag: 'md', text: buildMentionPostMarkdown(chunk, mentionContext) }]
        : plainMention.msgType === 'post'
          ? plainContent
          : buildPostTextParagraph(plainContent);
      const content = [body, ...images.map(image => [image])];
      await sendAttachmentMessage({ zh_cn: { content } }, 'post', sent++ === 0);
    } else if (useCard) {
      const isFirstChunk = sent++ === 0;
      const card = buildMarkdownCard(convertAtMentionsForCard(buildMentionMarkdown(chunk, mentionContext)));
      try {
        await sendAttachmentMessage(card, 'interactive', isFirstChunk);
      } catch (error) {
        console.log('[feishu] Card send failed, falling back to text:', error.message);
        await sendAttachmentMessage(plainMention.content, plainMention.msgType, isFirstChunk);
      }
    } else {
      await sendAttachmentMessage(plainMention.content, plainMention.msgType, sent++ === 0);
    }
  }
  if (!chunks.length && images.length) {
    const content = images.map(image => [image]);
    await sendAttachmentMessage({ zh_cn: { content } }, 'post', sent++ === 0);
  }
  for (const file of fileMessages) {
    await sendAttachmentMessage(file, 'file', sent++ === 0);
  }
}

/**
 * Write a typing-done marker file so index.js can remove the typing indicator.
 * The marker file name is the original trigger message ID.
 */
function markTypingDone(msgId) {
  if (!msgId) return;
  try {
    const safeMsgId = String(msgId).replace(/[^a-zA-Z0-9_-]/g, '_');
    fs.mkdirSync(TYPING_DIR, { recursive: true });
    const donePath = path.resolve(TYPING_DIR, `${safeMsgId}.done`);
    if (!donePath.startsWith(path.resolve(TYPING_DIR) + path.sep)) return;
    fs.writeFileSync(donePath, String(Date.now()));
  } catch {
    // Non-critical
  }
}

/**
 * Notify index.js to record the bot's outgoing message into in-memory history.
 */
async function recordOutgoing(text, names = []) {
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
  const mediaText = names.length ? names.map(name => `[sent attachment: ${name}]`).join('\n') : '';
  const safeText = mediaText
    ? [text.slice(0, Math.max(0, 3999 - mediaText.length)), mediaText].filter(Boolean).join('\n').slice(0, 4000)
    : String(text || '').slice(0, 4000);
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
    if (attachments.length) {
      await withOpenAttachments(attachments, sendAttachments);
      await recordOutgoing(message, attachments.map(({ name }) => name));
    } else if (mediaMatch) {
      const [, mediaType, mediaPath] = mediaMatch;
      await sendMedia(mediaType, mediaPath);
      await recordOutgoing(mediaType === 'card' ? '[sent card]' : mediaType === 'image' ? '[sent image]' : '[sent file]');
    } else {
      await sendText(endpointId, message);
      await recordOutgoing(message);
    }
    // Mark the trigger message as replied (for typing indicator removal)
    markTypingDone(parsedEndpoint.msg);
    console.log('Message sent successfully');
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

send();
