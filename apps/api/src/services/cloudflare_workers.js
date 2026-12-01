// ── Cloudflare Workers Deployment Service ──
// Powers both: User Web Hosting and Serverless Functions.
// Deploys and manages Cloudflare Workers on behalf of AbsoraCloud users.

function getCfApi() {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) throw new Error('Missing CLOUDFLARE_ACCOUNT_ID in environment');
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
}

function cfHeaders(contentType = 'application/json') {
  const email = process.env.CLOUDFLARE_EMAIL;
  const key   = process.env.CLOUDFLARE_GLOBAL_API_KEY;
  const token = process.env.CLOUDFLARE_API_TOKEN;

  const headers = {};
  if (contentType) headers['Content-Type'] = contentType;

  if (email && key) {
    headers['X-Auth-Email'] = email;
    headers['X-Auth-Key']   = key;
  } else if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  } else {
    throw new Error('Missing Cloudflare credentials (CLOUDFLARE_API_TOKEN or CLOUDFLARE_EMAIL + CLOUDFLARE_GLOBAL_API_KEY)');
  }
  return headers;
}

let cachedSubdomain = null;

/**
 * Gets real workers.dev subdomain for the account.
 */
export async function getWorkersSubdomain() {
  const envSubdomain = process.env.CF_WORKERS_SUBDOMAIN;
  if (cachedSubdomain && cachedSubdomain !== 'absoracloud') return cachedSubdomain;
  if (envSubdomain && envSubdomain !== 'absoracloud') {
    cachedSubdomain = envSubdomain;
    return cachedSubdomain;
  }
  try {
    const res = await fetch(`${getCfApi()}/workers/subdomain`, {
      headers: cfHeaders('application/json'),
    });
    const text = await res.text();
    const data = JSON.parse(text);
    if (res.ok && data.success && data.result?.subdomain) {
      cachedSubdomain = data.result.subdomain;
      return cachedSubdomain;
    }
  } catch (e) {
    console.warn('Could not query workers.dev subdomain:', e.message);
  }
  if (envSubdomain) return envSubdomain;
  throw new Error('Could not resolve Cloudflare workers.dev subdomain. Set CF_WORKERS_SUBDOMAIN in environment.');
}

/**
 * Enables the workers.dev subdomain route for a script.
 */
export async function enableWorkerSubdomain(workerName) {
  try {
    const res = await fetch(`${getCfApi()}/workers/scripts/${encodeURIComponent(workerName)}/subdomain`, {
      method: 'POST',
      headers: cfHeaders('application/json'),
      body: JSON.stringify({ enabled: true }),
    });
    const data = await res.json().catch(() => ({}));
    return Boolean(res.ok && data.success);
  } catch (e) {
    console.warn(`Failed to enable subdomain route for ${workerName}:`, e.message);
    return false;
  }
}

/**
 * Detects whether a Worker script uses ES Module syntax vs Service Worker syntax.
 */
export function isModuleWorkerScript(scriptText) {
  return /\bexport\s+(?:default|const|let|var|function|async\s+function|class|\{)/.test(String(scriptText || ''));
}

/**
 * Normalizes a GitHub repository URL into "owner/repo".
 */
export function normalizeGitHubRepoPath(repoUrl) {
  return String(repoUrl || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
}

/**
 * Uploads a Worker script supporting both ES Module and Service Worker formats.
 */
async function uploadWorkerScript(workerName, scriptText) {
  const encodedName = encodeURIComponent(workerName);
  const isModule = isModuleWorkerScript(scriptText);

  if (isModule) {
    const formData = new FormData();
    const metadata = {
      main_module: 'worker.js',
      compatibility_date: '2024-09-23',
    };
    formData.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata');
    formData.append('worker.js', new Blob([scriptText], { type: 'application/javascript+module' }), 'worker.js');

    const headers = cfHeaders(null);
    const res = await fetch(`${getCfApi()}/workers/scripts/${encodedName}`, {
      method: 'PUT',
      headers,
      body: formData,
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`CF Worker module deploy failed (${res.status}): ${err}`);
    }
    return await res.json();
  } else {
    const headers = cfHeaders('application/javascript');
    const res = await fetch(`${getCfApi()}/workers/scripts/${encodedName}`, {
      method: 'PUT',
      headers,
      body: scriptText,
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`CF Worker deploy failed (${res.status}): ${err}`);
    }
    return await res.json();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// WEB HOSTING — Deploy a static or Node.js site as a Cloudflare Worker
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Creates or updates a Cloudflare Worker script for web hosting.
 */
export async function deployWebsite({ siteName, repoUrl, sessionKey, userId, plan }) {
  const workerName = `absohost-${siteName}`;
  const script = buildWebsiteWorkerScript({ siteName, repoUrl, userId, plan });

  const data = await uploadWorkerScript(workerName, script);

  // Enable the workers.dev subdomain route
  await enableWorkerSubdomain(workerName);

  const subdomain = await getWorkersSubdomain();
  const publicUrl = `https://${workerName}.${subdomain}.workers.dev`;

  return { workerName, publicUrl, data };
}

/**
 * Deletes a deployed website Worker.
 */
export async function removeWebsite(siteName) {
  if (!siteName) return;
  const workerName = `absohost-${siteName}`;
  const res = await fetch(`${getCfApi()}/workers/scripts/${encodeURIComponent(workerName)}`, {
    method: 'DELETE',
    headers: cfHeaders(),
  });
  if (!res.ok && res.status !== 404) {
    const err = await res.text().catch(() => '');
    throw new Error(`CF Worker delete failed (${res.status}): ${err}`);
  }
}

/**
 * Generates the Cloudflare Worker script for static/basic site hosting.
 */
export function buildWebsiteWorkerScript({ siteName, repoUrl, userId, plan }) {
  const safeRepoPath = normalizeGitHubRepoPath(repoUrl);
  return `
// AbsoraCloud Web Hosting Worker — ${String(siteName).replace(/[\r\n]/g, '')}
// Deployed for user ${String(userId).replace(/[\r\n]/g, '')} on plan: ${String(plan).replace(/[\r\n]/g, '')}

addEventListener('fetch', event => {
  event.respondWith(handleRequest(event.request));
});

async function handleRequest(request) {
  const url = new URL(request.url);
  const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
  const repoPath = ${JSON.stringify(safeRepoPath)};
  const branches = ['main', 'master'];

  for (const branch of branches) {
    try {
      const rawUrl = 'https://raw.githubusercontent.com/' + repoPath + '/' + branch + pathname;
      const upstream = await fetch(rawUrl);
      if (upstream.ok) {
        const contentType = guessContentType(pathname);
        return new Response(upstream.body, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=60',
            'X-Powered-By': 'AbsoraCloud Web Hosting',
          },
        });
      }
    } catch (_) {}
  }

  // SPA fallback
  for (const branch of branches) {
    try {
      const rawIndex = 'https://raw.githubusercontent.com/' + repoPath + '/' + branch + '/index.html';
      const index = await fetch(rawIndex);
      if (index.ok) {
        return new Response(index.body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    } catch (_) {}
  }

  return new Response('404 — Site not found or branch not found', { status: 404 });
}

function guessContentType(path) {
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.css'))  return 'text/css';
  if (path.endsWith('.js'))   return 'application/javascript';
  if (path.endsWith('.json')) return 'application/json';
  if (path.endsWith('.png'))  return 'image/png';
  if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.svg'))  return 'image/svg+xml';
  if (path.endsWith('.ico'))  return 'image/x-icon';
  if (path.endsWith('.woff2')) return 'font/woff2';
  return 'text/plain';
}
`.trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// SERVERLESS FUNCTIONS — Deploy user code as a Cloudflare Worker
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Deploys a user-written function as a Cloudflare Worker.
 */
export async function deployFunction({ funcName, code, userId, plan, sessionKey }) {
  const workerName = `abso-fn-${userId}-${funcName}`;
  const wrappedCode = wrapUserFunctionCode(code, { funcName, userId, plan });

  await uploadWorkerScript(workerName, wrappedCode);

  // Enable the workers.dev subdomain route
  await enableWorkerSubdomain(workerName);

  const subdomain = await getWorkersSubdomain();
  const publicUrl = `https://${workerName}.${subdomain}.workers.dev`;

  return { workerName, publicUrl };
}

/**
 * Deletes a user serverless function Worker.
 */
export async function deleteFunction(userId, funcName) {
  if (!funcName) return;
  const workerName = `abso-fn-${userId}-${funcName}`;
  const res = await fetch(`${getCfApi()}/workers/scripts/${encodeURIComponent(workerName)}`, {
    method: 'DELETE',
    headers: cfHeaders(),
  });
  if (!res.ok && res.status !== 404) {
    const err = await res.text().catch(() => '');
    throw new Error(`CF Worker function delete failed (${res.status}): ${err}`);
  }
}

/**
 * Lists all workers deployed for a user (by prefix).
 */
export async function listUserFunctions(userId) {
  const res = await fetch(`${getCfApi()}/workers/scripts`, {
    headers: cfHeaders(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) return [];
  const prefix = `abso-fn-${userId}-`;
  return (data.result || [])
    .filter(w => w.id.startsWith(prefix))
    .map(w => ({
      name: w.id.replace(prefix, ''),
      worker_name: w.id,
      created_on: w.created_on,
      modified_on: w.modified_on,
    }));
}

/**
 * Gets metadata/settings for a worker function (GET /scripts/:name returns raw JS, not JSON).
 */
export async function getFunctionStatus(userId, funcName) {
  const workerName = `abso-fn-${userId}-${funcName}`;
  const res = await fetch(`${getCfApi()}/workers/scripts/${encodeURIComponent(workerName)}/settings`, {
    headers: cfHeaders(),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.success ? data.result : data;
}

/**
 * Wraps user code with safety boilerplate and plan metadata.
 */
function wrapUserFunctionCode(userCode, { funcName, userId, plan }) {
  return `
// AbsoraCloud Serverless Function — ${String(funcName).replace(/[\r\n]/g, '')}
// User: ${String(userId).replace(/[\r\n]/g, '')} | Plan: ${String(plan).replace(/[\r\n]/g, '')}
// ⚠️  Sandboxed: Cloudflare Workers runtime

${userCode}
`.trim();
}
