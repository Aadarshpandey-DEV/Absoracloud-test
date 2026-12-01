// ── Project Routes ──
// Projects are the ownership boundary for future services, API keys, and teams.

import { Router } from 'express';
import { requireAuth, requireUserToken } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/async_handler.js';
import { d1QueryOne, executeD1, queryD1 } from '../../../../packages/shared/d1.js';
import { recordAudit } from '../services/audit_log.js';

export const projectsRouter = Router();

function userId(req) {
  return req.user?.sub || req.user?.id;
}

function projectInput(body = {}) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (name.length < 2 || name.length > 80) return { error: 'Project name must be 2-80 characters' };
  if (slug && !/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) return { error: 'Project slug must be 2-63 lowercase letters, numbers, or hyphens' };
  if (description.length > 500) return { error: 'Project description must be at most 500 characters' };
  return { name, slug: slug || null, description };
}

projectsRouter.get('/', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const projects = await queryD1(
    `SELECT p.id, p.name, p.slug, p.description, p.created_at, p.updated_at,
            (SELECT COUNT(*) FROM instances i WHERE i.project_id = p.id) AS instance_count
       FROM projects p WHERE p.owner_user_id = ? ORDER BY p.updated_at DESC, p.id DESC`,
    [userId(req)]
  );
  res.json({ status: 'success', projects });
}));

projectsRouter.post('/', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const input = projectInput(req.body);
  if (input.error) return res.status(400).json({ status: 'error', msg: input.error });
  try {
    await executeD1('INSERT INTO projects (owner_user_id, name, slug, description) VALUES (?, ?, ?, ?)', [userId(req), input.name, input.slug, input.description]);
    const project = await d1QueryOne('SELECT id, name, slug, description, created_at, updated_at FROM projects WHERE owner_user_id = ? ORDER BY id DESC LIMIT 1', [userId(req)]);
    void recordAudit({ userId: userId(req), action: 'project.created', resourceType: 'project', resourceId: project.id, details: { name: project.name } });
    res.status(201).json({ status: 'success', project });
  } catch (error) {
    if (String(error.message || '').toLowerCase().includes('unique')) return res.status(409).json({ status: 'error', msg: 'You already have a project with that slug' });
    throw error;
  }
}));

projectsRouter.get('/:id', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const project = await d1QueryOne('SELECT id, name, slug, description, created_at, updated_at FROM projects WHERE id = ? AND owner_user_id = ?', [req.params.id, userId(req)]);
  if (!project) return res.status(404).json({ status: 'error', msg: 'Project not found' });
  res.json({ status: 'success', project });
}));

projectsRouter.patch('/:id', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const input = projectInput(req.body);
  if (input.error) return res.status(400).json({ status: 'error', msg: input.error });
  const existing = await d1QueryOne('SELECT id FROM projects WHERE id = ? AND owner_user_id = ?', [req.params.id, userId(req)]);
  if (!existing) return res.status(404).json({ status: 'error', msg: 'Project not found' });
  try {
    await executeD1("UPDATE projects SET name = ?, slug = ?, description = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_user_id = ?", [input.name, input.slug, input.description, req.params.id, userId(req)]);
  } catch (error) {
    if (String(error.message || '').toLowerCase().includes('unique')) return res.status(409).json({ status: 'error', msg: 'You already have a project with that slug' });
    throw error;
  }
  const project = await d1QueryOne('SELECT id, name, slug, description, created_at, updated_at FROM projects WHERE id = ? AND owner_user_id = ?', [req.params.id, userId(req)]);
  void recordAudit({ userId: userId(req), action: 'project.updated', resourceType: 'project', resourceId: project.id, details: { name: project.name } });
  res.json({ status: 'success', project });
}));

projectsRouter.delete('/:id', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const existing = await d1QueryOne('SELECT id FROM projects WHERE id = ? AND owner_user_id = ?', [req.params.id, userId(req)]);
  if (!existing) return res.status(404).json({ status: 'error', msg: 'Project not found' });
  await executeD1('UPDATE instances SET project_id = NULL WHERE project_id = ?', [req.params.id]);
  await executeD1('UPDATE api_keys SET project_id = NULL WHERE project_id = ?', [req.params.id]);
  await executeD1('UPDATE cloud_files SET project_id = NULL WHERE project_id = ?', [req.params.id]).catch(() => {});
  await executeD1('DELETE FROM projects WHERE id = ? AND owner_user_id = ?', [req.params.id, userId(req)]);
  void recordAudit({ userId: userId(req), action: 'project.deleted', resourceType: 'project', resourceId: req.params.id });
  res.json({ status: 'success', msg: 'Project deleted' });
}));
