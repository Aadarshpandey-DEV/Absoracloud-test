// ── Rate Limiting / Abuse Guard ──
import rateLimit from 'express-rate-limit';

export const globalLimiter = rateLimit({
  windowMs: 60 * 1000,     // 1 minute
  max: 60,                 // 60 requests per minute per IP
  message: { status: 'error', msg: 'Too many requests. Slow down.' },
});

export const workerLimiter = rateLimit({
  windowMs: 60 * 1000,     // 1 minute
  max: 300,                // 300 requests per minute for worker nodes
  message: { status: 'error', msg: 'Worker rate limit exceeded.' },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15,                   // 15 login/register attempts
  message: { status: 'error', msg: 'Too many auth attempts. Try again later.' },
});

export const resetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 5,
  message: { status: 'error', msg: 'Too many password reset requests. Try again later.' },
});

export const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 5,
  message: { status: 'error', msg: 'Too many admin login attempts. Try again later.' },
});

export const adminResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 3,
  message: { status: 'error', msg: 'Too many password reset requests. Try again later.' },
});

export const launchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: { status: 'error', msg: 'Too many launch requests. Wait a moment.' },
});
