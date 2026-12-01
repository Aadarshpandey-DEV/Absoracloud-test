// ── Auth Routes ──
// POST /auth/login, /auth/register, /auth/logout, GET /auth/me

import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { queryD1, executeD1, d1QueryOne } from '../../../../packages/shared/d1.js';
import { signToken }                      from '../../../../packages/shared/jwt.js';
import { requireAuth }                    from '../middleware/auth.js';
import { authLimiter }                    from '../middleware/abuse_guard.js';
import { getPlan }                        from '../../../../packages/shared/plans.js';
import { redisCmd }                       from '../../../../packages/shared/redis.js';
import { sendEmail }                      from '../services/mailer.js';
import { generateCode, hashCode, verifyCode, validateUserPassword } from '../services/password_reset.js';
import { resetLimiter }                   from '../middleware/abuse_guard.js';

export const authRouter = Router();

// ── Register ──
authRouter.post('/register', authLimiter, async (req, res) => {
  try {
    let { username, email, password } = req.body;
    if (!username || !email || !password) {
      return res.status(400).json({ status: 'error', msg: 'All fields required' });
    }
    username = username.trim();
    email = email.trim().toLowerCase();
    if (!validateUserPassword(password)) {
      return res.status(400).json({ status: 'error', msg: 'Password must be at least 6 characters' });
    }
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      return res.status(400).json({ status: 'error', msg: 'Username: 3-20 chars, letters/numbers/underscores only' });
    }
    if (username.toLowerCase() === 'absoracloud') {
      return res.status(400).json({ status: 'error', msg: 'That username is reserved' });
    }
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.endsWith('@absoracloud.user')) {
      return res.status(400).json({ status: 'error', msg: 'A valid email address is required' });
    }

    // Check if exists
    const existing = await d1QueryOne(
      'SELECT id FROM users WHERE username = ? OR email = ?', [username, email]
    );
    if (existing) {
      return res.status(409).json({ status: 'error', msg: 'Username or email already registered' });
    }

    const hash = bcrypt.hashSync(password, 10);
    await executeD1(
      'INSERT INTO users (username, email, password_hash, password) VALUES (?, ?, ?, ?)',
      [username, email, hash, hash]
    );

    const user = await d1QueryOne('SELECT * FROM users WHERE username = ?', [username]);
    const token = signToken({
      sub: user.id, username: user.username, plan: user.plan, role: user.role,
    });

    res.json({ status: 'success', token, user: { id: user.id, username: user.username, plan: user.plan, role: user.role } });
  } catch (e) {
    console.error('Register error:', e);
    res.status(500).json({ status: 'error', msg: 'Registration failed' });
  }
});

// ── Login ──
authRouter.post('/login', authLimiter, async (req, res) => {
  try {
    const login = req.body.login || req.body.username || req.body.email;
    const password = req.body.password;
    if (!login || !password) {
      return res.status(400).json({ status: 'error', msg: 'Username/email and password required' });
    }

    const user = await d1QueryOne(
      'SELECT * FROM users WHERE username = ? OR email = ?', [login, login]
    );
    if (!user) {
      return res.status(401).json({ status: 'error', msg: 'Invalid credentials' });
    }

    // Check if locked using ISO datetime comparison
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return res.status(403).json({ status: 'error', msg: 'Account temporarily locked' });
    }

    const hashMatches = user.password_hash && bcrypt.compareSync(password, user.password_hash);
    const legacyMatches = !hashMatches && user.password && bcrypt.compareSync(password, user.password);

    if (!hashMatches && !legacyMatches) {
      // Failed login: increment counter and lock after 5 failures for 15 minutes
      const failedCount = (parseInt(user.failed_login_count, 10) || 0) + 1;
      if (failedCount >= 5) {
        const lockedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        await executeD1(
          'UPDATE users SET failed_login_count = ?, locked_until = ? WHERE id = ?',
          [failedCount, lockedUntil, user.id]
        ).catch(() => {});
      } else {
        await executeD1(
          'UPDATE users SET failed_login_count = ? WHERE id = ?',
          [failedCount, user.id]
        ).catch(() => {});
      }
      return res.status(401).json({ status: 'error', msg: 'Invalid credentials' });
    }

    // If authenticated via legacy password bcrypt hash, migrate to password_hash and clear password
    if (legacyMatches) {
      await executeD1(
        'UPDATE users SET password_hash = ?, password = NULL WHERE id = ?',
        [user.password, user.id]
      ).catch(() => {});
    }

    // Reset failed_login_count and locked_until on successful login
    if ((parseInt(user.failed_login_count, 10) || 0) > 0 || user.locked_until) {
      await executeD1(
        'UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = ?',
        [user.id]
      ).catch(() => {});
    }

    const token = signToken({
      sub: user.id, username: user.username, plan: user.plan, role: user.role,
    });

    res.json({ status: 'success', token, user: { id: user.id, username: user.username, plan: user.plan, role: user.role } });
  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ status: 'error', msg: 'Login failed' });
  }
});

// ── Me (token validation & real live quotas) ──
authRouter.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await d1QueryOne('SELECT id, username, plan, role FROM users WHERE id = ?', [req.user.sub]);
    if (!user) return res.status(404).json({ status: 'error', msg: 'User not found' });

    const plan = getPlan(user.plan || 'free');
    const [vps, devbox, devboxGpu, serverless, webhost, storageRows] = await Promise.all([
      redisCmd('GET', `quota:${user.id}:vps`).catch(() => '0'),
      redisCmd('GET', `quota:${user.id}:devbox`).catch(() => '0'),
      redisCmd('GET', `quota:${user.id}:devbox_gpu`).catch(() => '0'),
      queryD1("SELECT COUNT(*) as cnt FROM instances WHERE user_id = ? AND service = 'serverless' AND status != 'dismissed'", [user.id]).catch(() => [{ cnt: 0 }]),
      queryD1("SELECT COUNT(*) as cnt FROM instances WHERE user_id = ? AND service = 'webhost' AND status != 'dismissed'", [user.id]).catch(() => [{ cnt: 0 }]),
      queryD1("SELECT COALESCE(SUM(file_size), 0) as total_bytes, COUNT(*) as cnt FROM cloud_files WHERE user_id = ? AND (mime_type LIKE 'image/%' OR mime_type LIKE 'video/%') AND provider IN ('cloudinary', 'imagekit')", [user.id]).catch(() => [{ total_bytes: 0, cnt: 0 }])
    ]);

    const vpsSec = parseInt(vps || '0', 10);
    const devboxSec = parseInt(devbox || '0', 10);
    const devboxGpuSec = parseInt(devboxGpu || '0', 10);
    const srvCount = serverless?.[0]?.cnt || 0;
    const webCount = webhost?.[0]?.cnt || 0;
    const storeBytes = storageRows?.[0]?.total_bytes || 0;
    const storeCount = storageRows?.[0]?.cnt || 0;

    const totalStorageBytes = plan.storage_gb * 1024 * 1024 * 1024;
    const usableStorageBytes = totalStorageBytes;

    const quotas = {
      plan: user.plan || 'free',
      plan_name: plan.name,
      vps: {
        used_seconds: vpsSec,
        max_seconds: plan.vps_hours_week * 3600,
        hours_used: (vpsSec / 3600).toFixed(1),
        hours_max: plan.vps_hours_week,
        percent: Math.min(100, Math.round((vpsSec / (plan.vps_hours_week * 3600)) * 100))
      },
      devbox: {
        gpu_allowed: !!plan.gpu_allowed,
        gpu_hours_max: plan.gpu_hours || 0,
        gpu_used_seconds: devboxGpuSec,
        gpu_max_seconds: (plan.devbox_gpu_min || 0) * 60,
        gpu_minutes_used: Math.round(devboxGpuSec / 60),
        gpu_minutes_max: plan.devbox_gpu_min || 0,
        percent: plan.devbox_gpu_min > 0 
          ? Math.min(100, Math.round((devboxGpuSec / (plan.devbox_gpu_min * 60)) * 100))
          : 0,
        used_seconds: devboxSec,
        cpu_minutes_max: plan.devbox_cpu_min || 60,
      },
      serverless: {
        used_count: srvCount,
        max_count: plan.serverless_functions,
        percent: Math.min(100, Math.round((srvCount / plan.serverless_functions) * 100))
      },
      webhost: {
        used_count: webCount,
        max_count: plan.webhost_sites,
        percent: Math.min(100, Math.round((webCount / plan.webhost_sites) * 100))
      },
      storage: {
        used_bytes: storeBytes,
        usable_bytes: usableStorageBytes,
        max_bytes: usableStorageBytes,
        total_disk_bytes: totalStorageBytes,
        reserved_logs_mb: 0,
        used_mb: (storeBytes / (1024 * 1024)).toFixed(2),
        usable_gb: plan.storage_gb.toFixed(2),
        max_gb: plan.storage_gb,
        file_count: storeCount,
        percent: Math.min(100, Math.round((storeBytes / Math.max(1, usableStorageBytes)) * 100))
      }
    };

    let maintenance = null;
    let announcement = null;
    try {
      const [maintRaw, annRaw] = await Promise.all([
        redisCmd('GET', 'platform:maintenance').catch(() => null),
        redisCmd('GET', 'platform:announcement').catch(() => null)
      ]);
      if (maintRaw) {
        const parsed = JSON.parse(maintRaw);
        if (parsed?.enabled) maintenance = parsed;
      }
      if (annRaw) {
        announcement = JSON.parse(annRaw);
      }
    } catch (_) {}

    res.json({ status: 'success', user, quotas, maintenance, announcement });
  } catch (e) {
    res.status(500).json({ status: 'error', msg: 'Failed to fetch user' });
  }
});

// ── Logout (client-side token discard, optional server-side) ──
authRouter.post('/logout', (req, res) => {
  res.json({ status: 'success', msg: 'Logged out' });
});

const forgotMessage = 'If an account with that email exists, a code has been sent.';

async function sendUserReset(login) {
  try {
    if (typeof login !== 'string' || !login.trim()) return;
    const value = login.trim();
    const user = await d1QueryOne('SELECT id, email FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)', [value, value]);
    if (!user || !user.email || user.email.toLowerCase().endsWith('@absoracloud.user')) return;
    if (await redisCmd('GET', `pwreset:cd:user:${user.id}`)) return;
    const code = generateCode();
    await redisCmd('SET', `pwreset:user:${user.id}`, JSON.stringify({ codeHash: hashCode(code, user.id), attempts: 0 }), 'EX', '600');
    await redisCmd('SET', `pwreset:cd:user:${user.id}`, '1', 'EX', '60');
    await sendEmail({ to: user.email, subject: 'AbsoraCloud password reset code', text: `Your password reset code is ${code}. It expires in 10 minutes.`, html: `<p>Your password reset code is <strong>${code}</strong>. It expires in 10 minutes.</p>` });
  } catch (error) { console.error('Password reset request failed:', error.message || error); }
}

authRouter.post('/forgot-password', resetLimiter, (req, res) => {
  res.json({ status: 'success', msg: forgotMessage });
  void sendUserReset(req.body?.login);
});

authRouter.post('/reset-password', resetLimiter, async (req, res) => {
  const invalid = () => res.status(400).json({ status: 'error', msg: 'Invalid or expired code' });
  try {
    const { login, code, new_password: newPassword } = req.body || {};
    if (!validateUserPassword(newPassword) || typeof login !== 'string') return invalid();
    const value = login.trim();
    const user = await d1QueryOne('SELECT id, email FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)', [value, value]);
    if (!user) return invalid();
    const stored = await redisCmd('GET', `pwreset:user:${user.id}`);
    if (!stored) return invalid();
    const record = JSON.parse(stored);
    if (!verifyCode(code, user.id, record.codeHash)) {
      const attempts = Number(record.attempts || 0) + 1;
      if (attempts >= 5) await redisCmd('DEL', `pwreset:user:${user.id}`);
      else await redisCmd('SET', `pwreset:user:${user.id}`, JSON.stringify({ ...record, attempts }), 'KEEPTTL');
      return invalid();
    }
    const hash = bcrypt.hashSync(newPassword, 10);
    await executeD1('UPDATE users SET password_hash = ?, password = ?, failed_login_count = 0, locked_until = NULL WHERE id = ?', [hash, hash, user.id]);
    await Promise.allSettled([redisCmd('DEL', `pwreset:user:${user.id}`), redisCmd('DEL', `user:${user.id}:profile`), redisCmd('SET', `pwchanged:${user.id}`, String(Math.floor(Date.now() / 1000)), 'EX', '90000')]);
    res.json({ status: 'success', msg: 'Password updated, please sign in' });
    void sendEmail({ to: user.email, subject: 'Your AbsoraCloud password was changed', text: 'Your password was changed. If this was not you, contact support immediately.', html: '<p>Your password was changed. If this was not you, contact support immediately.</p>' }).catch(error => console.error('Password change email failed:', error.message || error));
  } catch (error) { console.error('Password reset failed:', error.message || error); return invalid(); }
});
