// ── Plans Routes ──
import { Router } from 'express';
import { requireAuth, optionalAuth } from '../middleware/auth.js';
import { PLANS }     from '../../../../packages/shared/plans.js';
import { redisCmd }  from '../../../../packages/shared/redis.js';
import { queryD1 }   from '../../../../packages/shared/d1.js';

export const plansRouter = Router();

plansRouter.get('/', optionalAuth, (req, res) => {
  res.json({ status: 'success', plans: PLANS });
});

plansRouter.get('/usage', requireAuth, async (req, res) => {
  try {
    const uid = req.user.sub || req.user.id;
    const [vps, gpu, serverlessRows] = await Promise.all([
      redisCmd('GET', `quota:${uid}:vps`).catch(() => '0'),
      redisCmd('GET', `quota:${uid}:devbox`).catch(() => '0'),
      queryD1("SELECT COUNT(*) as cnt FROM instances WHERE user_id = ? AND service = 'serverless' AND status != 'dismissed'", [uid]).catch(() => [{ cnt: 0 }]),
    ]);
    res.json({
      status: 'success',
      usage: {
        vps: parseInt(vps || '0', 10),
        devbox: parseInt(gpu || '0', 10),
        serverless: Number(serverlessRows?.[0]?.cnt || 0),
      },
    });
  } catch (e) {
    res.status(500).json({ status: 'error', msg: 'Failed to fetch usage' });
  }
});

plansRouter.get('/quotas', requireAuth, async (req, res) => {
  try {
    const uid = req.user.sub || req.user.id;
    const planKey = req.user.plan || 'free';
    const plan = PLANS[planKey] || PLANS.free;
    const [vps, devbox, devboxGpu, serverlessRows] = await Promise.all([
      redisCmd('GET', `quota:${uid}:vps`).catch(() => '0'),
      redisCmd('GET', `quota:${uid}:devbox`).catch(() => '0'),
      redisCmd('GET', `quota:${uid}:devbox_gpu`).catch(() => '0'),
      queryD1("SELECT COUNT(*) as cnt FROM instances WHERE user_id = ? AND service = 'serverless' AND status != 'dismissed'", [uid]).catch(() => [{ cnt: 0 }]),
    ]);
    const totalStorageBytes = plan.storage_gb * 1024 * 1024 * 1024;
    const usableStorageBytes = totalStorageBytes;

    res.json({
      status: 'success',
      plan: planKey,
      plan_details: plan,
      usage: {
        vps_seconds: parseInt(vps || '0', 10),
        vps_max_seconds: plan.vps_hours_week * 3600,
        devbox_seconds: parseInt(devbox || '0', 10),
        devbox_gpu_seconds: parseInt(devboxGpu || '0', 10),
        devbox_gpu_max_seconds: (plan.devbox_gpu_min || 0) * 60,
        gpu_allowed: !!plan.gpu_allowed,
        gpu_hours_max: plan.gpu_hours || 0,
        serverless_count: Number(serverlessRows?.[0]?.cnt || 0),
        serverless_max: plan.serverless_functions,
        storage_usable_bytes: usableStorageBytes,
        storage_total_bytes: totalStorageBytes,
        reserved_logs_mb: 0,
      },
    });
  } catch (e) {
    res.status(500).json({ status: 'error', msg: 'Failed to fetch quotas' });
  }
});
