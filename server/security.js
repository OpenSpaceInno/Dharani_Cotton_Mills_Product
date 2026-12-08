import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let cachedSecrets = null;

function resolveSecretFilePath() {
  if (process.env.SECRETS_FILE_PATH) {
    return process.env.SECRETS_FILE_PATH;
  }
  const homeDir = process.env.APPDATA || os.homedir() || __dirname;
  return path.join(homeDir, '.dharani_weighbridge', 'app-secrets.json');
}

/**
 * Loads or generates per-installation cryptographic secrets for HMAC tokens and AES-256-GCM DB encryption.
 */
export function getServerSecrets() {
  if (cachedSecrets) return cachedSecrets;

  let authSecret = process.env.AUTH_SECRET || '';
  let dbEncKey = process.env.DB_ENCRYPTION_KEY || '';

  if (!authSecret || !dbEncKey) {
    const secretFile = resolveSecretFilePath();
    try {
      if (fs.existsSync(secretFile)) {
        const stored = JSON.parse(fs.readFileSync(secretFile, 'utf8'));
        if (!authSecret && stored.authSecret) authSecret = stored.authSecret;
        if (!dbEncKey && stored.dbEncKey) dbEncKey = stored.dbEncKey;
      }
    } catch {
      // Regenerate below if unreadable
    }

    let updated = false;
    if (!authSecret) {
      authSecret = crypto.randomBytes(48).toString('hex');
      updated = true;
    }
    if (!dbEncKey) {
      dbEncKey = crypto.randomBytes(32).toString('hex');
      updated = true;
    }

    if (updated) {
      try {
        fs.mkdirSync(path.dirname(secretFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          secretFile,
          JSON.stringify({ authSecret, dbEncKey, createdAt: new Date().toISOString() }, null, 2),
          { encoding: 'utf8', mode: 0o600 }
        );
      } catch {
        // Fallback cleanly in memory if filesystem is read-only
      }
    }
  }

  cachedSecrets = { authSecret, dbEncKey };
  return cachedSecrets;
}

export function isPasswordHashed(storedValue) {
  return typeof storedValue === 'string' && storedValue.startsWith('scrypt$');
}

/**
 * Hash a user password using Node.js native scrypt with a 16-byte random salt.
 */
export function hashPassword(plainPassword) {
  const pwd = String(plainPassword || '');
  if (!pwd) {
    throw new Error('Password cannot be empty');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pwd, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

/**
 * Verify a user password in constant time against a scrypt hash (or legacy un-migrated hash).
 */
export function verifyPassword(plainPassword, storedValue) {
  const pwd = String(plainPassword || '');
  const stored = String(storedValue || '');
  if (!pwd || !stored) return false;

  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hashHex] = parts;
    try {
      const derived = crypto.scryptSync(pwd, salt, 64, { N: 16384, r: 8, p: 1 });
      const storedBuf = Buffer.from(hashHex, 'hex');
      if (derived.length !== storedBuf.length) return false;
      return crypto.timingSafeEqual(derived, storedBuf);
    } catch {
      return false;
    }
  }

  // Constant-time comparison for legacy plaintext rows only until startup migration completes
  const a = Buffer.from(pwd, 'utf8');
  const b = Buffer.from(stored, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getAesKey() {
  const { dbEncKey } = getServerSecrets();
  return crypto.createHash('sha256').update(dbEncKey, 'utf8').digest();
}

export function isEncryptedSecret(value) {
  return typeof value === 'string' && value.startsWith('enc:v1:');
}

export function isMaskedPlaceholder(value) {
  return value === '••••••••' || value === '********';
}

/**
 * Encrypt sensitive DB credentials (FTP, RTSP, integration passwords) with AES-256-GCM.
 */
export function encryptSecret(plainText) {
  const str = String(plainText || '');
  if (!str) return '';
  if (isEncryptedSecret(str)) return str;

  const key = getAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt AES-256-GCM encrypted secrets safely; returns plain strings untouched for backward compatibility.
 */
export function decryptSecret(storedValue) {
  const str = String(storedValue || '');
  if (!str) return '';
  if (!isEncryptedSecret(str)) return str;

  const parts = str.split(':');
  if (parts.length !== 5) return '';
  const [, , ivHex, tagHex, dataHex] = parts;

  try {
    const key = getAesKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

export function maskSecret(value) {
  return value ? '••••••••' : '';
}

/**
 * Safely mask the password inside an RTSP URL even when the password contains '@'
 * (e.g. rtsp://admin:Password@123@192.168.10.202:554/... -> rtsp://admin:••••••••@192.168.10.202:554/...).
 */
export function maskRtspUrl(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str || !/^rtsp:\/\//i.test(str)) return str;
  const lastAt = str.lastIndexOf('@');
  if (lastAt === -1) return str;
  const authPart = str.slice(7, lastAt);
  const hostAndPath = str.slice(lastAt + 1);
  const colonIdx = authPart.indexOf(':');
  if (colonIdx === -1) return str;
  const user = authPart.slice(0, colonIdx);
  return `rtsp://${user}:••••••••@${hostAndPath}`;
}

export function extractRtspHostIp(rawUrl) {
  const str = String(rawUrl || '').trim();
  const lastAt = str.lastIndexOf('@');
  if (lastAt !== -1) {
    const afterAt = str.slice(lastAt + 1);
    const match = afterAt.match(/^([^:/?]+)(?::\d+)?/);
    if (match?.[1]) return match[1];
  }
  const bareMatch = str.match(/^rtsp:\/\/([^:/?]+)(?::\d+)?/i);
  return bareMatch?.[1] || '';
}

export function makeAuditId(prefix = 'aud') {
  return `${prefix}-${crypto.randomUUID()}`;
}

/**
 * Create an HMAC-SHA256 signed session token.
 */
export function signSessionToken(payload) {
  const { authSecret } = getServerSecrets();
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', authSecret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/**
 * Verify HMAC-SHA256 signed session token and expiration.
 */
export function verifySignedSessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;

  try {
    const { authSecret } = getServerSecrets();
    const expectedSig = crypto.createHmac('sha256', authSecret).update(body).digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp && Date.now() > Number(payload.exp)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function timingSafeCompare(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (!strA || !strB) return false;
  const bufA = Buffer.from(strA, 'utf8');
  const bufB = Buffer.from(strB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

