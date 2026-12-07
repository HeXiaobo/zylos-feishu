import fs from 'node:fs';

export function decideGroupAutoallow({ enabled, operatorId, ownerIds, members, internalTenantKeys }) {
  if (enabled !== true) return { action: 'disabled', allow: false };
  if (!operatorId || !Array.isArray(ownerIds) || !ownerIds.includes(operatorId)) {
    return { action: 'notify', allow: false, reason: 'non_owner_or_unknown_operator' };
  }
  if (!Array.isArray(members) || members.length === 0 || !Array.isArray(internalTenantKeys)
      || members.some(member => !member?.tenantKey || !internalTenantKeys.includes(member.tenantKey))) {
    return { action: 'notify', allow: false, reason: 'tenant_membership_unknown_or_external' };
  }
  return { action: 'allow', allow: true, reason: 'owner_and_all_internal' };
}

export function createGroupAutoallowHandler({ config, dataDir, getChat, getMembers, saveConfig, notifyOwner, now = () => new Date().toISOString() }) {
  const ledgerPath = `${dataDir}/group-autoallow.jsonl`;
  return async function handle(event, eventId) {
    const body = event?.event || event;
    const chatId = body?.chat_id;
    const operatorId = body?.operator_id?.open_id || body?.operator_id?.user_id || body?.operator_open_id || body?.operator_user_id;
    const configValue = config();
    if (configValue.groupAutoallow?.enabled !== true) return { action: 'disabled' };
    if (!chatId) return { action: 'notify', reason: 'missing_chat_id' };
    if (eventId && fs.existsSync(ledgerPath)) {
      const seen = fs.readFileSync(ledgerPath, 'utf8').split('\n').some(line => {
        try { return JSON.parse(line).event_id === eventId; } catch { return false; }
      });
      if (seen) return { action: 'duplicate' };
    }
    let chat = null;
    let members = null;
    try {
      [chat, members] = await Promise.all([getChat(chatId), getMembers(chatId)]);
      if (!chat?.success || !members?.success) throw new Error('group_lookup_failed');
    } catch { chat = null; members = null; }
    const decision = decideGroupAutoallow({
      enabled: true,
      operatorId,
      ownerIds: configValue.owner?.bound === true
        ? [configValue.owner?.open_id, configValue.owner?.user_id].filter(Boolean)
        : [],
      members: members?.members,
      internalTenantKeys: configValue.groupAutoallow?.internalTenantKeys,
    });
    const record = {
      timestamp: now(), event_id: eventId || null, chat_id: chatId,
      operator_id: operatorId || null, result: decision.reason || decision.action,
      internal_count: members?.members?.filter(m => configValue.groupAutoallow.internalTenantKeys?.includes(m.tenantKey)).length ?? null,
      external_count: members?.members ? members.members.length - members.members.filter(m => configValue.groupAutoallow.internalTenantKeys?.includes(m.tenantKey)).length : null,
    };
    if (decision.allow) {
      const current = configValue;
      const next = { ...current, groups: { ...(current.groups || {}), [chatId]: { ...(current.groups?.[chatId] || {}), name: chat?.chat?.name || '', mode: 'mention', requireMention: true } } };
      if (!saveConfig(next)) record.result = 'groups_write_failed';
    }
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    if (!decision.allow || record.result === 'groups_write_failed') {
      await notifyOwner({ chatId, groupName: chat?.chat?.name || '未知群', operatorId: operatorId || '未知', internalCount: record.internal_count, externalCount: record.external_count });
      return { action: 'notify', reason: record.result };
    }
    return { action: 'allow' };
  };
}
