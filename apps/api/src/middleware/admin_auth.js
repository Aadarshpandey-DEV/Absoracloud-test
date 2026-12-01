// ── Admin Auth Middleware ──
import crypto from 'crypto';
import { verifyToken } from '../../../../packages/shared/jwt.js';
import { redisCmd } from '../../../../packages/shared/redis.js';

export const ADMIN_USERNAME = 'absoracloud';

export function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (token) {
    const payload = verifyToken(token);
    if (
      payload &&
      payload.role === 'admin' &&
      payload.is_admin_plane === true &&
      payload.username === ADMIN_USERNAME
    ) {
      try {
        const changedAt = await redisCmd('GET', 'pwchanged:admin');
        if (changedAt && Number(payload.iat || 0) < Number(changedAt)) {
          return res.status(401).json({ status: 'error', msg: 'Session expired, please sign in again' });
        }
      } catch (_) { /* Redis failure intentionally fails open. */ }
      req.user = payload;
      return next();
    }
  }
  return res.status(403).json({ status: 'error', msg: 'Access Denied: Admin Plane requires a valid admin token.' });
}
