import { createCipheriv, createDecipheriv, createHash, createHmac, randomInt, randomUUID } from 'node:crypto';

export const sha256 = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
export const checksum = (input: string) => createHmac('sha256', process.env.SABPAISA_SECRET_KEY ?? '').update(input).digest('hex');

export function clientTxnId() {
  // SabPaisa recommends a 10–18 digit client transaction identifier.
  return String(randomInt(10_000_000_000_000, 99_999_999_999_999));
}

export function encryptLegacySabPaisa(plainText: string) {
  const key = process.env.SABPAISA_AUTH_KEY ?? '';
  const iv = process.env.SABPAISA_AUTH_IV ?? '';
  if (Buffer.byteLength(key) !== 16 || Buffer.byteLength(iv) !== 16) throw new Error('Legacy SabPaisa AES-128 requires a 16-byte auth key and 16-byte IV.');
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]).toString('base64');
}

export function decryptLegacySabPaisa(cipherText: string) {
  const key = process.env.SABPAISA_AUTH_KEY ?? '';
  const iv = process.env.SABPAISA_AUTH_IV ?? '';
  if (Buffer.byteLength(key) !== 16 || Buffer.byteLength(iv) !== 16) throw new Error('Legacy SabPaisa AES-128 requires a 16-byte auth key and a 16-byte IV.');
  const decipher = createDecipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([decipher.update(Buffer.from(cipherText, 'base64')), decipher.final()]).toString('utf8');
}

export const opaqueId = () => randomUUID();
