// ── Project Ownership Helpers ──

import { d1QueryOne } from '../../../../packages/shared/d1.js';

export async function resolveOwnedProjectId(userId, candidate) {
  if (candidate === undefined || candidate === null || candidate === '') return null;
  const projectId = Number(candidate);
  if (!Number.isInteger(projectId) || projectId < 1) return { error: 'project_id must be a valid project ID' };
  const project = await d1QueryOne('SELECT id FROM projects WHERE id = ? AND owner_user_id = ?', [projectId, userId]);
  return project ? project.id : { error: 'Project not found' };
}

// A key can be global (project_id NULL) or locked to exactly one project.
// Session tokens remain able to work across all projects owned by the user.
export function apiKeyCanAccessProject(req, projectId) {
  const keyProjectId = req.apiKey?.projectId;
  return !keyProjectId || Number(keyProjectId) === Number(projectId);
}

export function denyOutsideApiKeyProject(req, res, projectId) {
  if (apiKeyCanAccessProject(req, projectId)) return false;
  res.status(403).json({ status: 'error', msg: 'This API key is restricted to a different project' });
  return true;
}
