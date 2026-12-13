/**
 * Generic SMS/OTP code card handler (card.action.trigger, value.kind = "sms_code").
 *
 * The bot's own connection (WebSocket long connection or webhook) receives the
 * form submission. No central gateway, no app registration, no inbox service:
 * the code is written once to a local 0600 file named after the request id,
 * the card is updated in place, and the agent gets a short notice WITHOUT the code.
 * The sms-code skill reads the file with `take --req <id>` and deletes it.
 *
 * Contract with the card sender (value carried by the submit button):
 *   kind     "sms_code"                      required
 *   req      [A-Za-z0-9_-]{6,64}             required, request id = file name
 *   field    form field name, default "sms_code" (also accepts "otp_code")
 *   purpose  short label shown on the card  optional, ≤ 40 chars
 *   exp      unix seconds; reject after     optional
 *   allow    [open_id, ...]; only they may submit   optional (default: anyone who can see the card)
 */
import fs from 'node:fs';
import path from 'node:path';

const REQ_RE = /^[A-Za-z0-9_-]{6,64}$/;
const CODE_RE = /^[A-Za-z0-9]{4,10}$/;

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
    if (Number.isFinite(value.exp) && now() / 1000 > value.exp) {
      return toast('warning', '已过期，请让机器人重新发一张');
    }
    const operator = event?.operator?.open_id || '';
    if (Array.isArray(value.allow) && value.allow.length && !value.allow.includes(operator)) {
      return toast('warning', '这张卡片需要指定的人来填');
    }
    const form = event?.action?.form_value || {};
    const field = typeof value.field === 'string' && value.field ? value.field : 'sms_code';
    const raw = form[field] ?? form.sms_code ?? form.otp_code;
    const code = String(raw ?? '').replace(/\s+/g, '');
    if (!CODE_RE.test(code)) return toast('error', '验证码格式不对，请检查后再提交');

    const dir = settings.drop_dir || defaultDropDir;
    const purpose = typeof value.purpose === 'string' ? value.purpose.slice(0, 40) : '';
    const record = {
      req,
      code,
      operator_open_id: operator,
      chat_id: event?.context?.open_chat_id || '',
      message_id: event?.context?.open_message_id || '',
      received_at: new Date(now()).toISOString(),
    };
    try {
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fsImpl.writeFileSync(path.join(dir, `${req}.json`), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error?.code === 'EEXIST') return toast('info', '已经提交过了，不用重复提交');
      logger.error?.(`[feishu] sms_code write failed: ${error?.code || error?.message}`);
      return toast('error', '暂时没收下，请稍后再提交一次');
    }
    // Notify the agent without the code; never block the 3-second callback window.
    Promise.resolve()
      .then(() => notify({ req, purpose, chatId: record.chat_id, messageId: record.message_id }))
      .catch((error) => logger.error?.(`[feishu] sms_code notify failed: ${error?.message}`));
    return { ...toast('success', '已收到'), card: { type: 'raw', data: doneCard(purpose) } };
  };
}
