/**
 * Generic SMS/OTP code card handler (card.action.trigger, value.kind = "sms_code").
 *
 * The bot's own connection (WebSocket long connection or webhook) receives the
 * form submission. No central gateway, no app registration, no inbox service:
 * the code is written once to a local 0600 file named after the request id,
 * the card is updated in place, and the agent gets a short notice WITHOUT the code.
 * The sms-code skill claims the file atomically with `take --req <id>` and deletes it.
 *
 * Contract with the card sender (value carried by the submit button), all required:
 *   kind     "sms_code"
 *   req      [A-Za-z0-9_-]{6,64}          request id = file name
 *   exp      unix seconds                 reject after; stored in the code file
 *   allow    [open_id]                    only these operators may submit (the requester)
 * Optional: field (form field name, default "sms_code"; "otp_code" also read), purpose (≤ 40 chars).
 *
 * Lifecycle guarantees:
 *   - one submission per req for the whole request lifetime: a code-free marker
 *     <dir>/.seen/<req> is created first (exclusive) and kept until exp, so a
 *     replay after the code was taken is still rejected;
 *   - expired code files and markers are removed at start, every minute, and
 *     unclaimed code files are removed when the process exits.
 */
import fs from 'node:fs';
import path from 'node:path';

const REQ_RE = /^[A-Za-z0-9_-]{6,64}$/;
const CODE_RE = /^[A-Za-z0-9]{4,10}$/;
const MAX_TTL_S = 1800;

function doneCard(purpose) {
  return {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: '验证码已收到' }, template: 'green' },
    body: { elements: [{ tag: 'markdown', content: `${purpose ? `「${purpose}」` : ''}验证码已提交，谢谢。` }] },
  };
}

function toast(type, content) {
  return { toast: { type, content } };
}

function dropDirOf(getSettings, defaultDropDir) {
  return (getSettings() || {}).drop_dir || defaultDropDir;
}

/** Remove expired code files and markers. With `all: true`, remove every code file (process exit). */
export function sweepSmsCodeDir(dir, { now = Date.now(), all = false, fsImpl = fs } = {}) {
  let removed = 0;
  const nowS = now / 1000;
  const expOf = (file) => {
    try { return Number(JSON.parse(fsImpl.readFileSync(file, 'utf8')).exp) || 0; } catch { return 0; }
  };
  const tryRemove = (file) => {
    try { fsImpl.unlinkSync(file); removed += 1; } catch { /* already gone */ }
  };
  let names = [];
  try { names = fsImpl.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!name.endsWith('.json') && !name.includes('.json.claim-')) continue;
    const file = path.join(dir, name);
    if (all || nowS > expOf(file)) tryRemove(file);
  }
  const seenDir = path.join(dir, '.seen');
  let seen = [];
  try { seen = fsImpl.readdirSync(seenDir); } catch { return removed; }
  for (const name of seen) {
    const file = path.join(seenDir, name);
    if (nowS > expOf(file)) tryRemove(file);
  }
  return removed;
}

/** Start periodic cleanup; returns stop(). Removes unclaimed codes on exit. */
export function startSmsCodeSweeper({ getSettings = () => ({}), defaultDropDir, intervalMs = 60_000,
  processImpl = process, fsImpl = fs } = {}) {
  const dir = () => dropDirOf(getSettings, defaultDropDir);
  sweepSmsCodeDir(dir(), { fsImpl });
  const timer = setInterval(() => sweepSmsCodeDir(dir(), { fsImpl }), intervalMs);
  timer.unref?.();
  const onExit = () => sweepSmsCodeDir(dir(), { all: true, fsImpl });
  processImpl.on?.('exit', onExit);
  return () => {
    clearInterval(timer);
    processImpl.off?.('exit', onExit);
  };
}

export function createSmsCodeCardHandler({
  getSettings = () => ({}),
  defaultDropDir,
  notify = async () => {},
  now = () => Date.now(),
  fsImpl = fs,
  logger = console,
} = {}) {
  return async (event) => {
    const value = event?.action?.value;
    if (!value || typeof value !== 'object' || value.kind !== 'sms_code') return null;
    const settings = getSettings() || {};
    if (settings.enabled === false) return null;
    const req = String(value.req || '');
    if (!REQ_RE.test(req)) return toast('error', '这张卡片无效，请让机器人重新发一张');
    const exp = Number(value.exp);
    const nowS = now() / 1000;
    if (!Number.isFinite(exp) || exp > nowS + MAX_TTL_S + 60) return toast('error', '这张卡片无效，请让机器人重新发一张');
    if (nowS > exp) return toast('warning', '已过期，请让机器人重新发一张');
    const operator = event?.operator?.open_id || '';
    // The requester is bound into the card; a card without an allow list is refused.
    if (!Array.isArray(value.allow) || !value.allow.length || !value.allow.includes(operator)) {
      return toast('warning', '这张卡片需要指定的人来填');
    }
    const form = event?.action?.form_value || {};
    const field = typeof value.field === 'string' && value.field ? value.field : 'sms_code';
    const raw = form[field] ?? form.sms_code ?? form.otp_code;
    const code = String(raw ?? '').replace(/\s+/g, '');
    if (!CODE_RE.test(code)) return toast('error', '验证码格式不对，请检查后再提交');

    const dir = dropDirOf(getSettings, defaultDropDir);
    const purpose = typeof value.purpose === 'string' ? value.purpose.slice(0, 40) : '';
    const record = {
      req,
      code,
      exp,
      operator_open_id: operator,
      chat_id: event?.context?.open_chat_id || '',
      message_id: event?.context?.open_message_id || '',
      received_at: new Date(now()).toISOString(),
    };
    try {
      fsImpl.mkdirSync(path.join(dir, '.seen'), { recursive: true, mode: 0o700 });
      fsImpl.chmodSync?.(dir, 0o700);
      // Marker first: one submission per req for the whole request lifetime, even after the code is taken.
      fsImpl.writeFileSync(path.join(dir, '.seen', req), JSON.stringify({ exp }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error?.code === 'EEXIST') return toast('info', '已经提交过了，不用重复提交');
      logger.error?.(`[feishu] sms_code marker failed: ${error?.code || 'error'}`);
      return toast('error', '暂时没收下，请稍后再提交一次');
    }
    try {
      fsImpl.writeFileSync(path.join(dir, `${req}.json`), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      logger.error?.(`[feishu] sms_code write failed: ${error?.code || 'error'}`);
      try { fsImpl.unlinkSync(path.join(dir, '.seen', req)); } catch { /* keep going */ }
      return toast('error', '暂时没收下，请稍后再提交一次');
    }
    // Notify the agent without the code; never block the 3-second callback window.
    Promise.resolve()
      .then(() => notify({ req, purpose, chatId: record.chat_id, messageId: record.message_id }))
      .catch((error) => logger.error?.(`[feishu] sms_code notify failed: ${error?.message}`));
    return { ...toast('success', '已收到'), card: { type: 'raw', data: doneCard(purpose) } };
  };
}
