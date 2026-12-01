// ── Audit Logging ──
// Best-effort event recording. Never include passwords, tokens, or raw API keys.

import { executeD1 } from '../../../../packages/shared/d1.js';

export async function recordAudit({ userId, action, resourceType, resourceId = null, details = {} }) {
  try {
    await executeD1(
      'INSERT INTO audit_events (user_id, action, resource_type, resource_id, details) VALUES (?, ?, ?, ?, ?)',
      [userId, action, resourceType, resourceId, JSON.stringify(details)]
    );
  } catch (error) {
    console.error('Audit log write failed:', error.message || error);
  }
}
