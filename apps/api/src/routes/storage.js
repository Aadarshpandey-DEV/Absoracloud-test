// Media-only storage route. Binaries are stored by Cloudinary or ImageKit,
// never on the Render filesystem.
import { Router } from 'express';
import path from 'path';
import crypto from 'crypto';
import { requireAuth, requireScope } from '../middleware/auth.js';
import { resolveOwnedProjectId, denyOutsideApiKeyProject } from '../services/project_access.js';
import { timingSafeCompare } from '../middleware/admin_auth.js';
import { verifyToken } from '../../../../packages/shared/jwt.js';
import { executeD1, queryD1 } from '../../../../packages/shared/d1.js';
import { redisCmd, redisParseHash } from '../../../../packages/shared/redis.js';
import { getPlan } from '../../../../packages/shared/plans.js';
import { deleteMediaFromCloudPool, uploadMediaToCloudPool, normalizeBase64Content } from '../services/media_cdn.js';

export const storageRouter = Router();

const MEDIA_TYPES = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
});

export function mediaMimeFor(filename) { return MEDIA_TYPES[path.extname(String(filename || '')).toLowerCase()] || null; }
export function safeFilename(filename) { return path.basename(String(filename || '')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180) || 'media'; }

async function getFile(id, userId = null) {
  try {
    const rows = await queryD1(`SELECT * FROM cloud_files WHERE id = ?${userId === null ? '' : ' AND user_id = ?'}`, userId === null ? [id] : [id, userId]);
    if (rows?.[0]) return rows[0];
  } catch (_) {}
  try {
    const record = redisParseHash(await redisCmd('HGETALL', `file:${id}`));
    if (record && record.id && (userId === null || String(record.user_id) === String(userId))) return record;
  } catch (_) {}
  return null;
}

function canAccessFile(req, record) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const payload = token ? verifyToken(token) : null;
  const isOwner = payload && String(payload.sub || payload.id) === String(record.user_id);
  const shareToken = req.query.share_token;
  return isOwner || Boolean(record.share_token && shareToken && timingSafeCompare(record.share_token, String(shareToken)));
}

storageRouter.get('/files', requireAuth, requireScope('storage:read'), async (req, res) => {
  const userId = req.user.id || req.user.sub;
  const projectId = req.apiKey?.projectId || null;
  try {
    let files;
    try {
      files = await queryD1(
        `SELECT id, filename, file_size, mime_type, public_url, provider, share_token, project_id, created_at FROM cloud_files WHERE user_id = ? AND (mime_type LIKE 'image/%' OR mime_type LIKE 'video/%') AND provider IN ('cloudinary', 'imagekit')${projectId ? ' AND project_id = ?' : ''} ORDER BY id DESC`,
        projectId ? [userId, projectId] : [userId],
      );
    } catch (_) {
      files = [];
      const ids = await redisCmd('SMEMBERS', `user:${userId}:file_ids`);
      for (const id of (Array.isArray(ids) ? ids : [])) {
        const record = redisParseHash(await redisCmd('HGETALL', `file:${id}`));
        if (
          record &&
          ['cloudinary', 'imagekit'].includes(record.provider) &&
          /^(image|video)\//.test(record.mime_type || '') &&
          (!projectId || String(record.project_id) === String(projectId))
        ) {
          files.push(record);
        }
      }
    }
    const usedBytes = files.reduce((total, file) => total + (Number(file.file_size) || 0), 0);
    const plan = getPlan(req.user.plan || 'free');
    const quotaBytes = (plan.storage_gb || 0.5) * 1024 ** 3;
    res.json({ status: 'success', total_files: files.length, used_bytes: usedBytes, quota_bytes: quotaBytes,
      total_storage_bytes: quotaBytes, reserved_logs_mb: 0, reserved_logs_bytes: 0,
      usable_gb: (plan.storage_gb || 0.5).toFixed(2), total_gb: plan.storage_gb || 0.5, plan: plan.name, files });
  } catch (_) {
    res.status(503).json({ status: 'error', msg: 'Storage metadata service temporarily unavailable.' });
  }
});

storageRouter.post('/upload', requireAuth, requireScope('storage:write'), async (req, res) => {
  const userId = req.user.id || req.user.sub;
  const { filename, content_base64, project_id: projectIdInput } = req.body || {};
  if (!filename || !content_base64) return res.status(400).json({ status: 'error', msg: 'filename and content_base64 are required' });

  const originalName = safeFilename(filename);
  const mimeType = mediaMimeFor(originalName);
  if (!mimeType) return res.status(415).json({ status: 'error', msg: 'Only image and video files are supported (PNG, JPG, GIF, WebP, AVIF, MP4, WebM, MOV).' });

  const cleanBase64 = normalizeBase64Content(content_base64);
  if (!cleanBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
    return res.status(400).json({ status: 'error', msg: 'Invalid base64 upload content.' });
  }

  const projectId = await resolveOwnedProjectId(userId, projectIdInput);
  if (projectId?.error) return res.status(404).json({ status: 'error', msg: projectId.error });
  if (denyOutsideApiKeyProject(req, res, projectId)) return;

  const size = Buffer.byteLength(cleanBase64, 'base64');
  if (!size) return res.status(400).json({ status: 'error', msg: 'The selected file is empty.' });
  const plan = getPlan(req.user.plan || 'free');
  const quotaBytes = (plan.storage_gb || 0.5) * 1024 ** 3;

  try {
    let existing;
    try { existing = await queryD1("SELECT file_size FROM cloud_files WHERE user_id = ? AND (mime_type LIKE 'image/%' OR mime_type LIKE 'video/%') AND provider IN ('cloudinary', 'imagekit')", [userId]); }
    catch (_) {
      const tracked = await redisCmd('GET', `storage:bytes:${userId}`);
      if (tracked === null) return res.status(503).json({ status: 'error', msg: 'Storage quota service temporarily unavailable. Please retry.' });
      existing = [{ file_size: tracked }];
    }
    const used = existing.reduce((total, row) => total + (Number(row.file_size) || 0), 0);
    if (used + size > quotaBytes) return res.status(403).json({ status: 'error', msg: `Storage quota exceeded for the ${plan.name} plan.` });

    // Upload first. There is deliberately no Render-disk fallback.
    const remote = await uploadMediaToCloudPool(cleanBase64, originalName, mimeType);
    if (!remote?.url || !remote?.assetId) return res.status(503).json({ status: 'error', msg: 'Media CDN is unavailable. Nothing was saved; please retry.' });

    const shareToken = crypto.randomBytes(32).toString('hex');
    let id;
    try {
      const result = await executeD1(
        `INSERT INTO cloud_files (user_id, project_id, filename, stored_name, file_size, mime_type, public_url, provider, storage_type, share_token, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cdn', ?, datetime('now'))`,
        [userId, projectId, originalName, remote.assetId, remote.size || size, mimeType, remote.url, remote.provider, shareToken],
      );
      id = result?.last_row_id;
      if (!id) throw new Error('D1 did not return an inserted file ID');
    } catch (_) {
      id = Date.now();
      try {
        await redisCmd('SADD', `user:${userId}:file_ids`, String(id));
        await redisCmd('HSET', `file:${id}`, 'id', String(id), 'user_id', String(userId), 'project_id', String(projectId || ''),
          'filename', originalName, 'stored_name', remote.assetId, 'file_size', String(remote.size || size), 'mime_type', mimeType,
          'public_url', remote.url, 'provider', remote.provider, 'share_token', shareToken, 'created_at', new Date().toISOString());
      } catch (_) {
        await deleteMediaFromCloudPool(remote.provider, remote.assetId, mimeType).catch(() => {});
        throw new Error('Storage metadata could not be saved. The CDN upload was rolled back.');
      }
    }
    await redisCmd('INCRBY', `storage:bytes:${userId}`, String(remote.size || size)).catch(() => {});
    res.json({ status: 'success', msg: 'Media uploaded to CDN successfully', file: { id, filename: originalName,
      file_size: remote.size || size, mime_type: mimeType, public_url: remote.url, share_token: shareToken,
      provider: remote.provider, created_at: new Date().toISOString() } });
  } catch (error) {
    console.error('[Storage] CDN upload failed:', error.message);
    res.status(500).json({ status: 'error', msg: error.message || 'Media upload failed.' });
  }
});

// The API only authorizes then redirects; it never reads a binary from Render disk.
storageRouter.get('/file/:id/:filename?', async (req, res) => {
  const record = await getFile(req.params.id);
  if (!record || !['cloudinary', 'imagekit'].includes(record.provider) || !record.public_url || !/^https:\/\//.test(record.public_url)) return res.status(404).send('Media not found');
  if (!canAccessFile(req, record)) return res.status(403).json({ status: 'error', msg: 'Access denied: valid auth token or share_token required' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.redirect(302, record.public_url);
});

storageRouter.get('/download/:id', async (req, res) => {
  const record = await getFile(req.params.id);
  if (!record || !['cloudinary', 'imagekit'].includes(record.provider) || !record.public_url || !/^https:\/\//.test(record.public_url)) return res.status(404).send('Media not found');
  if (!canAccessFile(req, record)) return res.status(403).json({ status: 'error', msg: 'Access denied: valid auth token or share_token required' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.redirect(302, record.public_url);
});

storageRouter.delete('/file/:id', requireAuth, requireScope('storage:write'), async (req, res) => {
  const userId = req.user.id || req.user.sub;
  try {
    const record = await getFile(req.params.id, userId);
    if (!record) return res.status(404).json({ status: 'error', msg: 'File not found or permission denied' });
    if (denyOutsideApiKeyProject(req, res, record.project_id)) return;
    if (record.provider && record.stored_name && ['cloudinary', 'imagekit'].includes(record.provider)) {
      await deleteMediaFromCloudPool(record.provider, record.stored_name, record.mime_type);
    }
    await executeD1('DELETE FROM cloud_files WHERE id = ? AND user_id = ?', [req.params.id, userId]).catch(() => {});
    const newBytes = await redisCmd('DECRBY', `storage:bytes:${userId}`, String(Number(record.file_size) || 0)).catch(() => 0);
    if (Number(newBytes) < 0) {
      await redisCmd('SET', `storage:bytes:${userId}`, '0').catch(() => {});
    }
    await redisCmd('SREM', `user:${userId}:file_ids`, String(req.params.id)).catch(() => {});
    await redisCmd('DEL', `file:${req.params.id}`).catch(() => {});
    res.json({ status: 'success', msg: 'Media deleted from CDN successfully' });
  } catch (error) {
    console.error('[Storage] CDN delete failed:', error.message);
    res.status(502).json({ status: 'error', msg: 'Could not remove media from its CDN. Please retry.' });
  }
});
