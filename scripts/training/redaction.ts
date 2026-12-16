import { createHash } from 'node:crypto';

export function digest(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

const privateField = /^(?:authorization|proxy[-_]authorization|(?:set[-_])?cookie|pin|console[-_]?pin|password|passphrase|passwd|secret|(?:share|invite|access|recovery)[-_]?(?:key|code)|secret[-_]?key|api[-_]?key|client[-_]?secret|(?:access|session|refresh|id|auth|bearer)[-_]?token|token|session[-_]?id|(?:console|admin)[-_]?(?:token|password)|sessdata|bili_jct|dedeuserid|private[-_]?key|密钥|密码|口令|验证码|分享码|邀请码|访问令牌)$/i;
const credential = /((?:\b(?:authorization|proxy[-_]authorization|(?:console[-_ ]?)?pin|password|passwd|passphrase|secret|(?:share|invite|access|recovery)[-_ ]?(?:key|code)|api[-_ ]?key|client[-_ ]?secret|(?:access|session|refresh|id|auth|bearer)[-_ ]?token|token|sessdata|session[-_ ]?id|bili_jct|dedeuserid)\b|密钥|密码|口令|验证码|分享码|邀请码|访问令牌)[\\'"]*\s*(?:[:：=]|是|为)\s*[\\'"]*(?:Bearer\s+|Basic\s+)?)(?!\[redacted\])[^'"\\\s,;；，。&）)\]}<>]+/ig;
const header = /(\b(?:set-cookie|cookie|authorization|proxy-authorization)\b[\\'"]*\s*[:=：]\s*[\\'"]*)(?!\[redacted\])[^\\'"\r\n]+/ig;
const pin = /((?:(?:\b|控制台|管理端|登录|后台)(?:console[-_ ]?)?PIN(?:\s*码)?|控制台口令|验证码)[\\'"\s]*(?:[:：=是为]\s*)?[\\'"\s]*)\d{4,12}(?!\d)/ig;
const secretToken = /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{6,}\.[\w-]{4,}\.[\w-]{4,})/ig;
const basicAuth = /\b(https?|wss?):\/\/[^/\s@]+:[^/\s@]+@/ig;
const keyBlock = /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g;
const address = /\b(?:10\.\d{1,3}|127\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}\b(?::\d+)?|\[(?:::1|f[cd][0-9a-f:]+|fe80:[0-9a-f:]+)\](?::\d+)?/ig;
const personal = /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|(?<![a-f\d])[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![a-f\d])/ig;
// Long base64url-encoded JSON may include scope IDs or secrets. Cover a
// signature as part of the same reference, including in prose and escaped
// receipts. Never execute or expand an opaque token to find what it contains.
const opaque = /eyJ[A-Za-z0-9_-]{24,}={0,2}(?:\.[A-Za-z0-9_-]{8,})*/g;
const binaryField = /^(?:serialized\w{0,32}base64|(?:image|audio|payload|binary|file)[_-]?base64)$/i;
const binaryText = /((?:serialized\w{0,32}base64|(?:image|audio|payload|binary|file)[_-]?base64)[\\'"]*\s*[:=]\s*[\\'"]*)[A-Za-z0-9+/_=-]+/ig;
const mediaUrl = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/_=-]+/ig;
// A generated attachment, export or tool exception can include a local
// filename. Match the whole quoted path (spaces included), keeping escaped
// quote delimiters intact in embedded JSON. Don't consume web links or the
// surrounding instruction in ordinary unquoted prose.
const hostPathRoot = String.raw`(?:file:\/{2,4}(?:localhost\/)?)?(?:[a-z]:[\\/]+|\\{2,}[^\s\\/"']+\\+|\/(?:home|users|private|tmp|mnt|opt|root|srv|var\/(?:tmp|lib|log))\/)`;
const wholeHostPath = new RegExp(`^\\s*${hostPathRoot}[^"'<>\\r\\n]*$`, 'i');
const quotedHostPath = new RegExp(`(["'])${hostPathRoot}[^"'\\r\\n]*?(?=\\1)`, 'ig');
const bareHostPath = new RegExp(`(?<![\\w+./\\\\:-])${hostPathRoot}[^\\s"'<>，。；、,;)}\\]]*`, 'ig');
export const MASK = '[redacted]';

/** Redact JSON arguments as JSON, never by editing their serialized delimiters. */
export function redactor(values: readonly string[] = []) {
  const extra = Array.from(new Set(values)).sort((a, b) => b.length - a.length);
  if (extra.some(s => typeof s !== 'string' || s.length < 3 || MASK.includes(s))) throw Error('unsafe deny list');
  function text(s: string): string {
    if (wholeHostPath.test(s)) return MASK;
    for (const value of extra) if (s.includes(value)) s = s.replaceAll(value, MASK);
    return s.replace(keyBlock, MASK)
      .replace(basicAuth, '$1://' + MASK + '@')
      .replace(quotedHostPath, (m, quote: string) => quote + MASK + (m.match(/\\+$/)?.[0] ?? ''))
      .replace(bareHostPath, MASK)
      .replace(header, '$1' + MASK)
      .replace(/((?:控制台|后台|登录|管理端)(?:的)?(?:密码|密钥|口令|PIN(?:码)?)\s*(?:是|为|[:=：])\s*)[^\s,;；，。&）)\]}<>'"]+/ig, '$1' + MASK)
      .replace(/(\/(?:login|register|changepassword|l|reg)\s+)[^\r\n"'<>]+/ig, '$1' + MASK)
      .replace(credential, '$1' + MASK)
      // Codes can be repeated as bare destinations in tool arguments and
      // prefixed text receipts, outside the original JSON field.
      .replace(/(\b(?:shared|invite|share)[/:])([a-z0-9_-]{8,})(?![a-z0-9_-])/ig, '$1' + MASK)
      .replace(/((?:分享码|邀请码)\s+)[a-z0-9_-]{4,}/ig, '$1' + MASK)
      .replace(pin, '$1' + MASK)
      .replace(/\b(Bearer|Basic)\s+[a-z0-9+/_.=-]{8,}/ig, '$1 ' + MASK)
      .replace(secretToken, MASK)
      .replace(binaryText, '$1' + MASK)
      .replace(mediaUrl, MASK)
      .replace(opaque, s => '[anon-' + digest(s).slice(0, 12) + ']')
      .replace(address, MASK)
      .replace(personal, s => '[anon-' + digest(s.toLowerCase()).slice(0, 12) + ']');
  }
  function clean(value: unknown, schema = false): unknown {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(x => clean(x, schema));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [
      text(key), !schema && (privateField.test(key) || (binaryField.test(key) && typeof v==='string')) ? MASK : clean(v, schema),
    ]));
  }
  function payload(value: string): string {
    if (/^\s*[\[{]/.test(value)) {
      try {
        const parsed: unknown = JSON.parse(value);
        const safe = clean(parsed);
        if (JSON.stringify(safe) !== JSON.stringify(parsed)) return JSON.stringify(safe);
      } catch { /* Many receipts start with a bracketed caption, not JSON. */ }
    }
    return text(value);
  }
  function args(raw: string): string {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('bad arguments');
    const safe = clean(parsed);
    return JSON.stringify(safe) !== JSON.stringify(parsed) ? JSON.stringify(safe) : raw;
  }
  return { text, clean, payload, args };
}
export type Redactor = ReturnType<typeof redactor>;
