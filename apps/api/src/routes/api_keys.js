// ── API Key Management Routes ──
// Raw key material is returned once at creation and never stored.

import crypto from 'node:crypto';
import { Router } from 'express';
import { requireAuth, requireUserToken } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/async_handler.js';
import { d1QueryOne, executeD1, queryD1 } from '../../../../packages/shared/d1.js';
import { recordAudit } from '../services/audit_log.js';

export const apiKeysRouter = Router();

const ALLOWED_SCOPES = new Set(['projects:read', 'vps:read', 'vps:write', 'devbox:read', 'devbox:write', 'webhost:read', 'webhost:write', 'serverless:read', 'serverless:write', 'storage:read', 'storage:write', 'realtime:read', 'realtime:write']);

function userId(req) {
  return req.user?.sub || req.user?.id;
}

function keyHash(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

function keyInput(body = {}) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const projectId = body.project_id === null || body.project_id === undefined || body.project_id === '' ? null : Number(body.project_id);
  const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : [];
  const expiresInDays = body.expires_in_days === '' || body.expires_in_days === undefined || body.expires_in_days === null ? null : Number(body.expires_in_days);
  if (name.length < 2 || name.length > 80) return { error: 'API key name must be 2-80 characters' };
  if (projectId !== null && (!Number.isInteger(projectId) || projectId < 1)) return { error: 'project_id must be a valid project ID' };
  if (!scopes.length || scopes.some(scope => typeof scope !== 'string' || !ALLOWED_SCOPES.has(scope))) return { error: 'Select one or more valid API key scopes' };
  if (expiresInDays !== null && ![7, 30, 90, 365].includes(expiresInDays)) return { error: 'Choose a valid key expiration period' };
  return { name, projectId, scopes, expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * 86400000).toISOString() : null };
}

apiKeysRouter.get('/', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const keys = await queryD1(
    `SELECT k.id, k.name, k.key_prefix, k.project_id, k.scopes, k.last_used_at, k.expires_at, k.revoked_at, k.created_at,
            p.name AS project_name
       FROM api_keys k LEFT JOIN projects p ON p.id = k.project_id
      WHERE k.owner_user_id = ? ORDER BY k.created_at DESC`,
    [userId(req)]
  );
  res.json({ status: 'success', api_keys: keys.map(key => ({ ...key, scopes: JSON.parse(key.scopes || '[]') })) });
}));

apiKeysRouter.post('/', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const input = keyInput(req.body);
  if (input.error) return res.status(400).json({ status: 'error', msg: input.error });
  if (input.projectId !== null) {
    const project = await d1QueryOne('SELECT id FROM projects WHERE id = ? AND owner_user_id = ?', [input.projectId, userId(req)]);
    if (!project) return res.status(404).json({ status: 'error', msg: 'Project not found' });
  }
  const rawKey = `ac_live_${crypto.randomBytes(32).toString('base64url')}`;
  const prefix = rawKey.slice(0, 16);
  await executeD1(
    'INSERT INTO api_keys (owner_user_id, project_id, name, key_prefix, key_hash, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [userId(req), input.projectId, input.name, prefix, keyHash(rawKey), JSON.stringify(input.scopes), input.expiresAt]
  );
  const apiKey = await d1QueryOne('SELECT id, name, key_prefix, project_id, scopes, expires_at, created_at FROM api_keys WHERE owner_user_id = ? ORDER BY id DESC LIMIT 1', [userId(req)]);
  void recordAudit({ userId: userId(req), action: 'api_key.created', resourceType: 'api_key', resourceId: apiKey.id, details: { name: apiKey.name, project_id: apiKey.project_id, scopes: input.scopes } });
  res.status(201).json({ status: 'success', api_key: { ...apiKey, scopes: JSON.parse(apiKey.scopes), key: rawKey } });
}));

apiKeysRouter.delete('/:id', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const key = await d1QueryOne('SELECT id FROM api_keys WHERE id = ? AND owner_user_id = ? AND revoked_at IS NULL', [req.params.id, userId(req)]);
  if (!key) return res.status(404).json({ status: 'error', msg: 'API key not found' });
  await executeD1("UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_user_id = ?", [req.params.id, userId(req)]);
  void recordAudit({ userId: userId(req), action: 'api_key.revoked', resourceType: 'api_key', resourceId: req.params.id });
  res.json({ status: 'success', msg: 'API key revoked' });
}));

export function hashApiKey(rawKey) {
  return keyHash(rawKey);
}
