import fs from 'node:fs';
import path from 'node:path';

const limits = { image: 10 * 1024 ** 2, file: 30 * 1024 ** 2 };

export function readOutbound(args, readStdin) {
  if (args.length >= 2) return { endpoint: args[0], text: args.slice(1).join(' '), attachments: [] };
  if (args.length || process.stdin.isTTY) throw new Error('Usage: send.js <endpoint_id> <message> (or a v1 packet on stdin)');

  const packet = JSON.parse(readStdin());
  if (!packet || packet.version !== 1 || packet.channel !== 'feishu' ||
      typeof packet.endpoint_id !== 'string' || !packet.endpoint_id.split('|')[0] ||
      typeof packet.session_group !== 'string' || !packet.session_group ||
      typeof packet.content !== 'string' || !validId(packet.c4_id)) {
    throw new Error('Invalid Feishu delivery packet');
  }
  const { attachments = [] } = packet;
  if (Object.hasOwn(packet, 'attachments') && (!Array.isArray(attachments) ||
      attachments.length < 1 || attachments.length > 10 || !attachments.every(validAttachment))) {
    throw new Error('Invalid Feishu attachments (expected 1 to 10 files with absolute paths)');
  }
  return { endpoint: packet.endpoint_id, text: packet.content, attachments };
}

function validId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
}

function validAttachment(item) {
  return item && typeof item === 'object' && Object.keys(item).length === 3 &&
    Object.hasOwn(limits, item.kind) && typeof item.path === 'string' && path.isAbsolute(item.path) &&
    !/[\0\r\n]/.test(item.path) && typeof item.name === 'string' && item.name &&
    item.name !== '.' && item.name !== '..' && !/[/\0-\x1f\x7f]/.test(item.name);
}

export async function withOpenAttachments(attachments, send) {
  const opened = [];
  try {
    for (const [index, item] of attachments.entries()) {
      try {
        // Core provides an already resolved path. Keep the same open descriptor
        // for the upload so a later path change cannot redirect the read.
        const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
        const handle = await fs.promises.open(item.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        opened.push({ ...item, handle });
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error('expected a regular file');
        if (!stat.size) throw new Error('file is empty');
        if (stat.size > limits[item.kind]) {
          throw new Error(`file size must be between 1 and ${limits[item.kind]} bytes`);
        }
        opened.at(-1).size = stat.size;
      } catch (error) {
        throw new Error(`Attachment ${index + 1}: ${error.code || error.message}`);
      }
    }
    return await send(opened);
  } finally {
    await Promise.all(opened.map(({ handle }) => handle.close()));
  }
}
