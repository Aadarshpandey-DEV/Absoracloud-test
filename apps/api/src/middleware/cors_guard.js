// ── CORS Origin Guard ──
export function isOriginAllowed(origin, allowedOriginsOverride = null, isProd = process.env.NODE_ENV === 'production') {
  if (!origin) return true;

  const defaultOrigins = [
    'https://absoracloud.qzz.io',
    'https://absoracloud-test.onrender.com',
    'https://absoracloud-test-web.vercel.app'
  ];
  if (process.env.APP_DOMAIN) {
    const custom = process.env.APP_DOMAIN.startsWith('http')
      ? process.env.APP_DOMAIN
      : `https://${process.env.APP_DOMAIN}`;
    if (!defaultOrigins.includes(custom)) defaultOrigins.push(custom);
  }

  const configured = allowedOriginsOverride !== null
    ? allowedOriginsOverride
    : process.env.ALLOWED_ORIGINS;

  const allowedList = configured
    ? (Array.isArray(configured) ? configured : configured.split(',').map(s => s.trim()).filter(Boolean))
    : defaultOrigins;

  if (allowedList.includes(origin)) {
    return true;
  }

  if (!isProd) {
    if (/^https?:\/\/localhost(:\d+)?$/.test(origin) || /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) {
      return true;
    }
  }

  return false;
}

