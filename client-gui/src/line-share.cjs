'use strict';
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { defaults, validate } = require('./model.cjs');

const MARKER = '##HMFL##';
const KEY = Buffer.from('HnxMvFxLaK2fra8CJaZbNXw9xpLpmW72', 'utf8');
const VERSION = 1;
const AAD = Buffer.from('HMFL:line:1', 'utf8');
const MAX_TEXT = 512 * 1024, MAX_PLAIN = 256 * 1024;
const FIELDS = ['name', 'host', 'port', 'password', 'sni', 'trust', 'certificate', 'pin'];

function cleanLine(raw) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
    const line = Object.fromEntries(FIELDS.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]]));
    for (const key of FIELDS.filter(key => key !== 'port')) {
      if (line[key] !== undefined && typeof line[key] !== 'string') throw new Error();
    }
    if (line.certificate?.length >= 131072) throw new Error();
    const result = validate({ ...defaults(), lines: [{ ...line, id: '00000000-0000-4000-8000-000000000000' }] }).lines[0];
    return Object.fromEntries(FIELDS.filter(key => result[key] !== undefined).map(key => [key, result[key]]));
  } catch {
    throw new Error('线路参数无效，请检查名称、地址、端口、服务密码和 TLS 配置');
  }
}

function hasLineShare(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return false;
  const value = text.trim();
  return value.length >= MARKER.length * 2 && value.startsWith(MARKER) && value.endsWith(MARKER);
}

function encodeLine(raw) {
  const plain = Buffer.from(JSON.stringify({ type: 'hmflow-line', version: VERSION, line: cleanLine(raw) }), 'utf8');
  if (plain.length > MAX_PLAIN) throw new Error('线路内容过大，无法复制');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, nonce);
  cipher.setAAD(AAD);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  // 数据布局：版本 1 字节、nonce 12 字节、密文、GCM 标签 16 字节。
  const body = Buffer.concat([Buffer.from([VERSION]), nonce, encrypted, cipher.getAuthTag()]);
  return MARKER + body.toString('base64url') + MARKER;
}

function decodeLine(text) {
  if (!hasLineShare(text)) throw new Error('剪贴板中没有可导入的线路信息');
  const encoded = text.trim().slice(MARKER.length, -MARKER.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('线路分享内容格式无效');
  const body = Buffer.from(encoded, 'base64url');
  if (body.toString('base64url') !== encoded || body.length <= 29 || body.length > MAX_PLAIN + 29) throw new Error('线路分享内容格式无效');
  if (body[0] !== VERSION) throw new Error('不支持此线路分享版本');
  let payload;
  try {
    const decipher = createDecipheriv('aes-256-gcm', KEY, body.subarray(1, 13));
    decipher.setAAD(AAD); decipher.setAuthTag(body.subarray(-16));
    const plain = Buffer.concat([decipher.update(body.subarray(13, -16)), decipher.final()]);
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new Error('线路内容已损坏或无法解密');
  }
  if (!payload || payload.type !== 'hmflow-line' || payload.version !== VERSION) throw new Error('不支持此线路分享格式');
  return cleanLine(payload.line);
}

module.exports = { encodeLine, decodeLine, hasLineShare };
