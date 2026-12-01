import crypto from 'node:crypto';

function key() {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required for password reset codes');
  return process.env.JWT_SECRET;
}

export function generateCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function hashCode(code, scopeId) {
  return crypto.createHmac('sha256', key()).update(`${scopeId}:${code}`).digest('hex');
}

export function verifyCode(code, scopeId, expectedHash) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof expectedHash !== 'string') return false;
  const actual = Buffer.from(hashCode(code, scopeId), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function validateUserPassword(password) {
  return typeof password === 'string' && password.length >= 6;
}

export function validateAdminPassword(password) {
  return typeof password === 'string' && password.length >= 12 && /[a-z]/i.test(password) && /\d/.test(password) && !password.toLowerCase().includes('absoracloud');
}
