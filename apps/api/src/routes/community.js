// ── Community Routes ──
import { Router } from 'express';
import { requireAuth }   from '../middleware/auth.js';
import { asyncHandler }  from '../middleware/async_handler.js';
import { queryD1, executeD1, d1QueryOne } from '../../../../packages/shared/d1.js';

export const communityRouter = Router();

communityRouter.get('/tickets', requireAuth, asyncHandler(async (req, res) => {
  try {
    const tickets = req.user.role === 'admin'
      ? await queryD1('SELECT * FROM tickets ORDER BY created_at DESC LIMIT 50')
      : await queryD1('SELECT * FROM tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', [req.user.sub]);
    res.json({ status: 'success', tickets });
  } catch (err) {
    res.status(500).json({ status: 'error', msg: err.message });
  }
}));

communityRouter.post('/submit', requireAuth, asyncHandler(async (req, res) => {
  try {
    const { subject, message } = req.body || {};
    if (!subject || !message) return res.status(400).json({ status: 'error', msg: 'Subject and message required' });
    await executeD1(
      'INSERT INTO tickets (user_id, username, subject, message) VALUES (?, ?, ?, ?)',
      [req.user.sub, req.user.username, subject, message]
    );
    res.json({ status: 'success', msg: 'Ticket submitted' });
  } catch (err) {
    res.status(500).json({ status: 'error', msg: err.message });
  }
}));

communityRouter.post('/reply', requireAuth, asyncHandler(async (req, res) => {
  try {
    const { ticket_id, message } = req.body || {};
    if (!ticket_id || !message) return res.status(400).json({ status: 'error', msg: 'ticket_id and message required' });

    const ticket = await d1QueryOne('SELECT id, user_id FROM tickets WHERE id = ?', [ticket_id]);
    if (!ticket) return res.status(404).json({ status: 'error', msg: 'Ticket not found' });
    if (ticket.user_id !== req.user.sub && req.user.role !== 'admin') {
      return res.status(403).json({ status: 'error', msg: 'Access denied' });
    }

    await executeD1(
      'INSERT INTO ticket_replies (ticket_id, author, is_staff, message) VALUES (?, ?, ?, ?)',
      [ticket_id, req.user.username, req.user.role === 'admin' ? 1 : 0, message]
    );
    res.json({ status: 'success', msg: 'Reply posted' });
  } catch (err) {
    res.status(500).json({ status: 'error', msg: err.message });
  }
}));
