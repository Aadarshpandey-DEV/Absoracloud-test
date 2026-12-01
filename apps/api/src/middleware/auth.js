// ── Auth Middleware ──
// Extracts and verifies JWT from Authorization header.
// Attaches live req.user = { sub, username, plan, role }

import { verifyToken } from '../../../../packages/shared/jwt.js';
import crypto from 'node:crypto';
import { d1QueryOne, executeD1, queryD1, parseUtcTimestamp } from '../../../../packages/shared/d1.js';
import { redisCmd } from '../../../../packages/shared/redis.js';

function apiKeyHash(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

function isLocked(lockedUntil) {
  if (!lockedUntil) return false;
  const ts = parseUtcTimestamp(lockedUntil);
  return Number.isFinite(ts) && ts > Date.now();
}

async function authenticateApiKey(rawKey) {
  const key = await d1QueryOne(
    `SELECT k.id AS key_id, k.project_id, k.scopes, u.id, u.username, u.plan, u.role, u.locked_until
       FROM api_keys k JOIN users u ON u.id = k.owner_user_id
      WHERE k.key_hash = ? AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR datetime(k.expires_at) > datetime('now'))`,
    [apiKeyHash(rawKey)]
  );
  if (!key) return null;
  if (isLocked(key.locked_until)) return { locked: true };
  await executeD1("UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?", [key.key_id]).catch(() => {});
  let scopes = [];
  try { scopes = JSON.parse(key.scopes || '[]'); } catch (_) {}
  return { user: { sub: key.id, id: key.id, username: key.username, plan: key.plan, role: key.role }, apiKey: { id: key.key_id, projectId: key.project_id, scopes } };
}

export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.replace(/^Bearer\s+/i, '').trim();

  if (!token) {
    return res.status(401).json({ status: 'error', msg: 'Not authenticated' });
  }

  if (token.startsWith('ac_live_')) {
    try {
      const result = await authenticateApiKey(token);
      if (!result) return res.status(401).json({ status: 'error', msg: 'Invalid, expired, or revoked API key' });
      if (result.locked) return res.status(403).json({ status: 'error', msg: 'Account is temporarily locked' });
      req.user = result.user;
      req.apiKey = result.apiKey;
    } catch (_) {
      return res.status(401).json({ status: 'error', msg: 'Invalid or expired API key' });
    }
  } else {
    const payload = verifyToken(token);
    if (!payload) return res.status(401).json({ status: 'error', msg: 'Invalid or expired token' });
    req.user = payload;
    req.user.id = payload.sub || payload.id;
  }

  // Check ban / live state from Redis cache or D1
  try {
    const userId = req.user.id;
    const passwordChangedAt = await redisCmd('GET', `pwchanged:${userId}`);
    if (!req.apiKey && passwordChangedAt && Number(req.user.iat || 0) < Number(passwordChangedAt)) {
      return res.status(401).json({ status: 'error', msg: 'Session expired, please sign in again' });
    }
    const isBanned = await redisCmd('GET', `ban:${userId}`);
    if (isBanned) {
      return res.status(403).json({ status: 'error', msg: 'Account has been suspended' });
    }

    // Refresh live plan/role from cache or D1
    const cachedPlan = await redisCmd('HGET', `user:${userId}:profile`, 'plan');
    const cachedRole = await redisCmd('HGET', `user:${userId}:profile`, 'role');
    if (cachedPlan) {
      req.user.plan = cachedPlan;
      if (cachedRole) req.user.role = cachedRole;
    } else {
      const userRows = await queryD1('SELECT plan, role, locked_until FROM users WHERE id = ?', [userId]).catch(() => []);
      if (userRows && userRows[0]) {
        const u = userRows[0];
        if (isLocked(u.locked_until)) {
          return res.status(403).json({ status: 'error', msg: 'Account is temporarily locked' });
        }
        if (u.plan) req.user.plan = u.plan;
        if (u.role) req.user.role = u.role;
        await redisCmd('HSET', `user:${userId}:profile`, 'plan', u.plan, 'role', u.role);
        await redisCmd('EXPIRE', `user:${userId}:profile`, '60'); // 1-minute live cache
      }
    }
  } catch (_) {}

  next();
}

export function requireUserToken(req, res, next) {
  if (req.apiKey) return res.status(403).json({ status: 'error', msg: 'This action requires a signed-in user session' });
  next();
}

export function requireScope(scope) {
  return (req, res, next) => {
    if (!req.apiKey || req.apiKey.scopes.includes(scope)) return next();
    return res.status(403).json({ status: 'error', msg: `API key lacks required scope: ${scope}` });
  };
}

export function optionalAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.replace(/^Bearer\s+/i, '').trim();
  if (token) {
    req.user = verifyToken(token);
    if (req.user) req.user.id = req.user.sub || req.user.id;
  }
  next();
}
