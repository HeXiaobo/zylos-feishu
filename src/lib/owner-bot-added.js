/** Keep the application identity from the standard webhook envelope with the event body. */
export function normalizeOwnerBotAddedWebhookEvent(envelope) {
  return { ...(envelope?.event || {}), app_id: envelope?.header?.app_id };
}

/** Apply the owner-invited bot event without mutating config before persistence. */
export function handleOwnerBotAdded({ data, config, enabled, expectedAppId, isOwner, saveConfig, onConfig }) {
  if (!enabled) return false;
  const chatId = data?.chat_id;
  if (!chatId || !expectedAppId || String(data.app_id || '') !== String(expectedAppId)) return false;
  const operator = data.operator_id || {};
  if ((!operator.user_id && !operator.open_id) || !isOwner(operator.user_id, operator.open_id)) return false;
  const groups = config.groups || {};
  if (groups[chatId]) return false;
  const next = {
    ...config,
    groups: {
      ...groups,
      [chatId]: {
        name: 'Owner-invited group',
        mode: 'mention',
        requireMention: true,
        allowFrom: [],
        added_at: new Date().toISOString()
      }
    }
  };
  if (!saveConfig(next)) return false;
  onConfig(next);
  return true;
}
