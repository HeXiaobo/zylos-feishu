import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';


const digest = (value) => `sha1:${crypto.createHash('sha1').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16)}`;

export function hasBitableValueChange(data) {
  return (data?.action_list || []).some((action) => {
    const before = new Map((action?.before_value || []).map((field) => [field.field_id, digest(field.field_value)]));
    const after = new Map((action?.after_value || []).map((field) => [field.field_id, digest(field.field_value)]));
    const ids = new Set([...before.keys(), ...after.keys()]);
    return [...ids].some((id) => before.get(id) !== after.get(id));
  });
}

function safeFields(fields) {
  return Array.isArray(fields) ? fields.map((field) => ({ field_id: field?.field_id, field_value: digest(field?.field_value) })) : undefined;
}

function toEnvelope(data, eventType) {
  const header = {
    event_id: data.event_id,
    event_type: eventType,
    create_time: data.create_time == null ? undefined : String(data.create_time),
    token: '<verification_token_not_forwarded>',
    app_id: '<app_id_not_forwarded>',
    tenant_key: '<tenant_key_not_forwarded>'
  };
  const event = {};
  for (const key of ['file_type', 'file_token', 'table_id', 'sheet_id', 'revision', 'update_time']) {
    if (data[key] !== undefined) event[key] = data[key];
  }
  if (data.operator_id?.open_id) event.operator_id = { open_id: data.operator_id.open_id };
  if (Array.isArray(data.operator_id_list)) {
    event.operator_id_list = data.operator_id_list.filter((id) => id?.open_id).map((id) => ({ open_id: id.open_id }));
  }
  if (Array.isArray(data.action_list)) event.action_list = data.action_list.map((action) => ({
    record_id: action?.record_id,
    action: action?.action,
    before_value: safeFields(action?.before_value),
    after_value: safeFields(action?.after_value)
  }));
  for (const key of Object.keys(header)) if (header[key] === undefined) delete header[key];
  return { schema: '2.0', header, event };
}

function loopbackEndpoint(value) {
  const endpoint = new URL(value);
  if (endpoint.protocol !== 'http:' || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash
    || !['127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('invalid endpoint');
  }
  return endpoint;
}

export function createDriveEventHandler({ eventType, getSettings, fetchImpl = globalThis.fetch,
  readFileImpl = fs.readFileSync, logger = console }) {
  const seen = new Set();
  return async (data) => {
    const settings = getSettings();
    if (settings?.enabled !== true) return undefined;

    const eventId = data?.event_id;
    if (eventType !== 'drive.file.bitable_record_changed_v1'
      || typeof eventId !== 'string' || eventId.length === 0) return undefined;
    if (!hasBitableValueChange(data)) return { code: 0, msg: 'success' };
    const dedupeKey = `${eventType}:${eventId}`;
    if (seen.has(dedupeKey)) return { code: 0, msg: 'success' };

    try {
      const endpoint = loopbackEndpoint(settings.endpoint);
      if (endpoint.pathname !== '/v1/change-events'
        || typeof settings.bearer_key_file !== 'string'
        || !path.isAbsolute(settings.bearer_key_file)) throw new Error('invalid receiver config');
      const bearer = readFileImpl(settings.bearer_key_file, 'utf8').trim();
      if (!bearer || /[\r\n]/.test(bearer)) throw new Error('invalid receiver key');
      const timeoutMs = settings.timeout_ms ?? 2000;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2000) {
        throw new Error('invalid timeout');
      }
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        body: JSON.stringify(toEnvelope(data, eventType))
      });
      if (!response.ok) throw new Error('receiver rejected event');
      seen.add(dedupeKey);
      if (seen.size > 10000) seen.delete(seen.values().next().value);
      return { code: 0, msg: 'success' };
    } catch {
      logger.warn('[feishu] Drive event receiver failed; delivery outcome is unknown');
      throw new Error('drive event receiver unavailable');
    }
  };
}
