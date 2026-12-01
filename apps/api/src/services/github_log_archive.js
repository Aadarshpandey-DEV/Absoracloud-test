// Durable archive for runner logs.  The repository is private; this module only
// uses a server-side token and never returns it to a client.
import fs from 'fs';

const API_ROOT = 'https://api.github.com';
const ARCHIVE_ROOT = (process.env.RUN_LOG_ARCHIVE_PATH || '.absoracloud/run-logs')
  .replace(/^\/+|\/+$/g, '');
const pending = new Map();
let timer = null;

function config() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const owner = process.env.GITHUB_OWNER;
  const repo = process.env.GITHUB_REPO;
  return token && owner && repo ? { token, owner, repo } : null;
}

function archivePath(service, runId) {
  return `${ARCHIVE_ROOT}/${service}/${runId}.log`;
}

function headers(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'AbsoraCloud-log-archive'
  };
}

async function request(path, options = {}) {
  const cfg = config();
  if (!cfg) return null;
  const response = await fetch(`${API_ROOT}/repos/${cfg.owner}/${cfg.repo}/contents/${path}`, {
    ...options,
    headers: { ...headers(cfg.token), ...(options.headers || {}) }
  });
  return { response, cfg };
}

async function upload(service, runId, filePath) {
  const cfg = config();
  if (!cfg || !fs.existsSync(filePath)) return;
  const file = archivePath(service, runId);
  let sha;
  try {
    const current = await request(file);
    if (current?.response.ok) sha = (await current.response.json()).sha;
    else if (current && current.response.status !== 404) throw new Error(`GitHub read failed (${current.response.status})`);

    const content = fs.readFileSync(filePath).toString('base64');
    const result = await request(file, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `archive ${service} runner log ${runId}`,
        content,
        ...(sha ? { sha } : {})
      })
    });
    if (!result?.response?.ok) {
      throw new Error(`GitHub archive failed (${result?.response?.status || 'not configured'})`);
    }
  } catch (error) {
    console.error(`[RunLogger] GitHub archive failed for ${service}/${runId}:`, error.message);
  }
}

export function queueLogArchive(service, runId, filePath) {
  if (!config()) return;
  pending.set(`${service}:${runId}`, { service, runId, filePath });
  if (!timer) timer = setTimeout(flushLogArchiveQueue, 5000);
}

export async function flushLogArchiveQueue() {
  timer = null;
  const items = [...pending.values()];
  pending.clear();
  for (const item of items) await upload(item.service, item.runId, item.filePath);
}

// Deployment restarts normally send SIGTERM. Flush the short batching window so
// the last terminal output is archived before the ephemeral disk disappears.
process.once('SIGTERM', () => {
  flushLogArchiveQueue().catch(error => console.error('[RunLogger] GitHub archive shutdown flush failed:', error.message));
});

export async function restoreArchivedLog(service, runId) {
  try {
    const result = await request(archivePath(service, runId));
    if (!result?.response?.ok) return null;
    const data = await result.response.json();
    if (data.content && data.encoding === 'base64') {
      return Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8');
    }

    // GitHub omits inline content for larger files; retrieve the private raw URL
    // with the same token so archived terminal logs remain recoverable.
    if (!data.download_url) return null;
    const response = await fetch(data.download_url, { headers: headers(result.cfg.token) });
    return response.ok ? response.text() : null;
  } catch (error) {
    console.error(`[RunLogger] GitHub restore failed for ${service}/${runId}:`, error.message);
    return null;
  }
}
