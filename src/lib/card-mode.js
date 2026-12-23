/** Whether text should use an interactive card under message config. */
export function shouldUseCard(messageConfig, text, hasMarkdownContent) {
  if (!messageConfig?.useMarkdownCard) return false;
  return messageConfig?.cardMode === 'always' || hasMarkdownContent(text);
}
