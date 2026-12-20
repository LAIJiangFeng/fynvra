// Ed25519 签名：对 roles-index.json 原始字节签名，签名以 base64 单行保存。
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

export const SIGNING_KEY_ENV = 'FYNVRA_ROLE_INDEX_SIGNING_KEY';

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function signBytes(bytes, privatePem) {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`私钥类型是 ${key.asymmetricKeyType}，需要 Ed25519`);
  }
  return sign(null, bytes, key).toString('base64');
}

export function verifyBytes(bytes, sigText, publicPem) {
  const key = createPublicKey(publicPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('公钥不是 Ed25519');
  const text = String(sigText).replace(/\r?\n$/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return false;
  const sig = Buffer.from(text, 'base64');
  if (sig.length !== 64) return false;
  return verify(null, bytes, key, sig);
}
