const POST_ATTACHMENT_LIMIT = 10;

function hasKey(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function extractPostAttachments(content) {
  const images = [];
  const inlineFiles = [];
  const paragraphs = Array.isArray(content?.content) ? content.content : [];
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue;

    for (const element of paragraph) {
      if (element?.tag === 'img' && hasKey(element.image_key)) {
        images.push({ type: 'image', key: element.image_key, name: 'image.png' });
      } else if (element?.tag === 'file') {
        inlineFiles.push(element);
      }
    }
  }

  const files = Array.isArray(content?.files) ? content.files : [];
  const attachments = [...images];
  const seen = new Set();
  // Prefer the attachment pane's order and metadata for duplicate keys.
  for (const file of [...files, ...inlineFiles]) {
    if (!hasKey(file?.file_key) || seen.has(file.file_key)) continue;

    seen.add(file.file_key);
    attachments.push({
      type: file.is_folder === true ? 'folder' : 'file',
      key: file.file_key,
      name: typeof file.file_name === 'string' && file.file_name.trim() ? file.file_name : 'unknown',
    });
  }
  return attachments;
}

export function getMixedPostAttachments(content) {
  const attachments = extractPostAttachments(content);
  return attachments.some(item => item.type !== 'image') ? attachments : null;
}

export function applyAttachmentCap(items, limit = POST_ATTACHMENT_LIMIT) {
  return { kept: items.slice(0, limit), omitted: Math.max(0, items.length - limit) };
}

function describeFolder(item) {
  return `[folder: ${item.name} (folders cannot be downloaded. Ask the sender to send the files inside separately)]`;
}

function appendOverflow(lines, omitted) {
  if (omitted > 0) {
    const noun = omitted === 1 ? 'attachment' : 'attachments';
    lines.push(`[${omitted} more ${noun} not processed]`);
  }
}

export function describePostAttachments(items, messageId) {
  const { kept, omitted } = applyAttachmentCap(items);
  const lines = kept.map(item => {
    if (item.type === 'folder') return describeFolder(item);
    if (item.type === 'image') return `[image, image_key: ${item.key}, msg_id: ${messageId}]`;
    return `[file: ${item.name}, file_key: ${item.key}, msg_id: ${messageId}]`;
  });
  appendOverflow(lines, omitted);
  return lines;
}

export async function processPostAttachments({ messageId, items, download, buildPath, mode, onFailure }) {
  if (mode === 'smart') {
    return { lines: describePostAttachments(items, messageId), paths: [], failures: [] };
  }

  const { kept, omitted } = applyAttachmentCap(items);
  const lines = [];
  const paths = [];
  const failures = [];

  for (const [index, item] of kept.entries()) {
    if (item.type === 'folder') {
      lines.push(describeFolder(item));
      continue;
    }

    let reason;
    try {
      const localPath = buildPath(item.name, index + 1);
      const result = await download(messageId, item, localPath);
      if (result?.success) {
        paths.push(localPath);
        lines.push(item.type === 'image'
          ? `[image: saved: ${localPath}]`
          : `[file: ${item.name}, saved: ${localPath}]`);
        continue;
      }
      reason = result?.message || 'Download did not return a reason';
    } catch (error) {
      reason = error?.message ?? String(error);
    }
    onFailure?.(item, reason);
    failures.push(item);
    lines.push(`[${item.type} download failed: ${item.name}]`);
  }

  appendOverflow(lines, omitted);
  return { lines, paths, failures };
}
