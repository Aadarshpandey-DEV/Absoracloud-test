// ── Audit Event Routes ──

import { Router } from 'express';
import { requireAuth, requireUserToken } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/async_handler.js';
import { queryD1 } from '../../../../packages/shared/d1.js';

export const auditRouter = Router();

auditRouter.get('/', requireAuth, requireUserToken, asyncHandler(async (req, res) => {
  const userId = req.user?.sub || req.user?.id;
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
  const events = await queryD1(
    'SELECT id, action, resource_type, resource_id, details, created_at FROM audit_events WHERE user_id = ? ORDER BY id DESC LIMIT ?',
    [userId, limit]
  );
  res.json({ status: 'success', events: events.map(event => ({ ...event, details: JSON.parse(event.details || '{}') })) });
}));
