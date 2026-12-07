import fs from 'node:fs';

export function decideGroupAutoallow({ enabled, operatorId, ownerIds, members, internalTenantKeys }) {
  if (enabled !== true) return { action: 'disabled', allow: false };
  const operators = Array.isArray(operatorId) ? operatorId : [operatorId];
  if (!Array.isArray(ownerIds) || !operators.some(id => id && ownerIds.includes(id))) {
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
  let queue = Promise.resolve();
  const append = record => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  };
  const latestEventRecord = eventId => {
    if (!eventId || !fs.existsSync(ledgerPath)) return null;
    const rows = fs.readFileSync(ledgerPath, 'utf8').split('\n');
    for (let i = rows.length - 1; i >= 0; i--) {
      try { const row = JSON.parse(rows[i]); if (row.event_id === eventId) return row; } catch {}
    }
    return null;
  };
  const process = async (event, eventId) => {
    const body = event?.event || event;
    const chatId = body?.chat_id;
    const operatorIds = [...new Set([body?.operator_id?.open_id, body?.operator_id?.user_id, body?.operator_open_id, body?.operator_user_id].filter(Boolean))];
    const operatorId = operatorIds[0] || null;
    let current = config();
    if (current.groupAutoallow?.enabled !== true) return { action: 'disabled' };
    if (!chatId) {
      append({ timestamp: now(), event_id: eventId || null, chat_id: null, operator_id: operatorId, result: 'missing_chat_id' });
      return { action: 'notify', reason: 'missing_chat_id' };
    }
    const previous = latestEventRecord(eventId);
    if (previous && !String(previous.result).endsWith('_failed') && !String(previous.result).endsWith('_pending')) return { action: 'duplicate' };
    let chat = null;
    let members = null;
    try {
      [chat, members] = await Promise.all([getChat(chatId), getMembers(chatId)]);
      if (!chat?.success || !members?.success) throw new Error('group_lookup_failed');
    } catch { chat = null; members = null; }
    current = config();
    if (current.groupAutoallow?.enabled !== true) return { action: 'disabled' };
    const decision = decideGroupAutoallow({
      enabled: true, operatorId: operatorIds,
      ownerIds: current.owner?.bound === true ? [current.owner?.open_id, current.owner?.user_id].filter(Boolean) : [],
      members: members?.members,
      internalTenantKeys: current.groupAutoallow?.internalTenantKeys,
    });
    const internalCount = members?.members?.filter(m => current.groupAutoallow.internalTenantKeys?.includes(m.tenantKey)).length ?? null;
    const record = {
      timestamp: now(), event_id: eventId || null, chat_id: chatId,
      operator_id: operatorId, result: decision.reason || decision.action,
      internal_count: internalCount,
      external_count: members?.members ? members.members.length - internalCount : null,
    };
    record.result = decision.allow ? 'allow_pending' : `${record.result}_pending`;
    // Write audit intent before changing access, so a ledger error cannot leave access open.
    append(record);
    if (decision.allow) {
      const next = { ...current, groups: { ...(current.groups || {}), [chatId]: { ...(current.groups?.[chatId] || {}), name: chat?.chat?.name || '', mode: 'mention', requireMention: true } } };
      if (!saveConfig(next)) {
        record.result = 'groups_write_failed_pending';
        append({ ...record, timestamp: now() });
      } else {
        current = next;
        record.result = 'allow_notification_pending';
      }
    }
    const ownerId = current.owner?.open_id || current.owner?.user_id;
    const reason = record.result;
    const result = await notifyOwner({
      chatId, groupName: chat?.chat?.name || '未知群', operatorId: operatorId || '未知',
      internalCount: record.internal_count, externalCount: record.external_count,
      approved: decision.allow && reason === 'allow_notification_pending',
      ownerId, ownerIdType: current.owner?.open_id ? 'open_id' : 'user_id',
    });
    if (!result?.success) {
      append({ ...record, timestamp: now(), result: `${reason.replace(/_pending$/, '')}_failed` });
      throw new Error('group_autoallow_owner_notification_failed');
    }
    const finalResult = reason === 'allow_notification_pending' ? 'allow' : reason.replace(/_pending$/, '');
    append({ ...record, timestamp: now(), result: finalResult });
    return decision.allow && finalResult === 'allow' ? { action: 'allow' } : { action: 'notify', reason: finalResult };
  };
  return function handle(event, eventId) {
    const run = queue.then(() => process(event, eventId));
    queue = run.catch(() => {});
    return run;
  };
}
