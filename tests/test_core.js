// ── AbsoraCloud Automated CI Test Suite ──
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// Set dummy secrets for test environment if not present
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_key_1234567890abcdef';
process.env.WORKER_SECRET = process.env.WORKER_SECRET || 'test_worker_secret_key_abcdef123456';
process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test_admin_secret_key_abcdef123456';

console.log('🧪 Starting AbsoraCloud CI Test Suite...\n');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.message}`);
    failed++;
  }
}

// ── 1. Test Subscription Plans & Quotas ──
const { PLANS, getPlan, getPlanLimits } = await import('../packages/shared/plans.js');

await runTest('Plans definition has all required tiers', () => {
  assert.ok(PLANS.free, 'Free tier must exist');
  assert.ok(PLANS.basic, 'Basic tier must exist');
  assert.ok(PLANS.pro, 'Pro tier must exist');
  assert.ok(PLANS.enterprise, 'Enterprise tier must exist');
});

await runTest('Free plan forbids GPU while paid plans allow GPU', () => {
  assert.strictEqual(PLANS.free.gpu_allowed, false, 'Free plan must not allow GPU');
  assert.strictEqual(PLANS.basic.gpu_allowed, true, 'Basic plan must allow GPU');
  assert.strictEqual(PLANS.pro.gpu_allowed, true, 'Pro plan must allow GPU');
  assert.strictEqual(PLANS.enterprise.gpu_allowed, true, 'Enterprise plan must allow GPU');

  assert.strictEqual(PLANS.basic.gpu_hours, 1);
  assert.strictEqual(PLANS.pro.gpu_hours, 3);
  assert.strictEqual(PLANS.enterprise.gpu_hours, 5);
});

await runTest('getPlan returns fallback to free for unknown tier', () => {
  const p = getPlan('non_existent_tier');
  assert.strictEqual(p.name, 'Free');
});

await runTest('getPlanLimits resolves storage and compute quotas', () => {
  const vpsLimit = getPlanLimits('basic', 'vps');
  assert.strictEqual(vpsLimit.weekly_seconds, 10 * 3600);
  assert.strictEqual(vpsLimit.cpu, 1);
  assert.strictEqual(vpsLimit.slots, 2);

  const devboxLimit = getPlanLimits('pro', 'devbox');
  assert.strictEqual(devboxLimit.gpu_hours, 3);
  assert.strictEqual(devboxLimit.gpu_allowed, true);
  assert.strictEqual(devboxLimit.weekly_seconds, 180 * 60);

  const storageLimit = getPlanLimits('enterprise', 'storage');
  assert.strictEqual(storageLimit.storage_gb, 10);
});

// ── 2. Test D1 Helpers, Kaggle, Cloudflare Workers & Media CDN Utilities ──
const { parseUtcTimestamp } = await import('../packages/shared/d1.js');
const { buildKernelSlug, buildDevBoxScript, buildVPSScript } = await import('../apps/api/src/services/kaggle.js');
const { isModuleWorkerScript, normalizeGitHubRepoPath, buildWebsiteWorkerScript } = await import('../apps/api/src/services/cloudflare_workers.js');
const { normalizeBase64Content, cloudinaryResourceTypeForMime } = await import('../apps/api/src/services/media_cdn.js');

await runTest('parseUtcTimestamp parses SQLite UTC strings consistently without local-TZ drift', () => {
  const sqliteTs = parseUtcTimestamp('2026-12-01 12:30:00');
  const isoTs = parseUtcTimestamp('2026-12-01T12:30:00Z');
  assert.strictEqual(sqliteTs, isoTs);
  assert.ok(Number.isNaN(parseUtcTimestamp(null)));
});

await runTest('Kaggle kernel slug builder and script generator safely escape secrets', () => {
  assert.strictEqual(buildKernelSlug('vps', 'vps-runner-1234abcd'), 'absoracloud-vps-ner-1234abcd');
  assert.strictEqual(buildKernelSlug('devbox', 'devbox-runner-abcd5678'), 'absoracloud-devbox-ner-abcd5678');

  const prevSecret = process.env.WORKER_SECRET;
  process.env.WORKER_SECRET = 'sec"with\\quotes';
  const vpsScript = buildVPSScript('vps-runner-1234abcd', 'vps-1-1234abcd', 1, 'free', { term_pass: 'p"w' });
  const devboxScript = buildDevBoxScript('devbox-runner-abcd5678', 'devbox-1-abcd5678', 1, 'pro', { runtime: 'gpu' });
  process.env.WORKER_SECRET = prevSecret;

  assert.ok(vpsScript.includes('WORKER_SECRET   = "sec\\"with\\\\quotes"'), 'VPS script must JSON-escape WORKER_SECRET');
  assert.ok(devboxScript.includes('"io_log_file": jupyter_log'), 'DevBox script must wire io_log_file for log syncing');
  assert.ok(vpsScript.includes('start_new_session=True'), 'VPS script must isolate process groups for clean teardown');
});

await runTest('Cloudflare Workers helpers normalize GitHub URLs and detect ES Modules', () => {
  assert.strictEqual(normalizeGitHubRepoPath('https://github.com/user/repo.git/'), 'user/repo');
  assert.strictEqual(normalizeGitHubRepoPath('http://www.github.com/user/repo/'), 'user/repo');
  assert.strictEqual(isModuleWorkerScript('export default { fetch() {} }'), true);
  assert.strictEqual(isModuleWorkerScript('export async function onRequest() {}'), true);
  assert.strictEqual(isModuleWorkerScript('addEventListener("fetch", e => {})'), false);

  const script = buildWebsiteWorkerScript({ siteName: 'demo', repoUrl: 'https://github.com/user/repo/', userId: 1, plan: 'free' });
  assert.ok(script.includes('const repoPath = "user/repo";'));
});

await runTest('Media CDN helpers normalize data URIs and map Cloudinary resource types', () => {
  assert.strictEqual(normalizeBase64Content('data:image/png;base64, iVBOR\nw0KG '), 'iVBORw0KG');
  assert.strictEqual(cloudinaryResourceTypeForMime('image/png'), 'image');
  assert.strictEqual(cloudinaryResourceTypeForMime('video/mp4'), 'video');
  assert.strictEqual(cloudinaryResourceTypeForMime('audio/mpeg'), 'video');
  assert.strictEqual(cloudinaryResourceTypeForMime('application/pdf'), 'raw');
});

// ── 3. Test Database Schema Integrity ──
await runTest('schema.sql includes all required multi-tenant tables', () => {
  const schemaPath = path.join(rootDir, 'schema.sql');
  assert.ok(fs.existsSync(schemaPath), 'schema.sql must exist');
  const content = fs.readFileSync(schemaPath, 'utf-8');

  const requiredTables = [
    'users',
    'instances',
    'runners',
    'cloud_files',
    'bans',
    'tickets',
    'ticket_replies',
    'realtime_events',
    'session_logs',
  ];

  for (const table of requiredTables) {
    const regex = new RegExp(`CREATE TABLE (IF NOT EXISTS )?${table}`, 'i');
    assert.ok(regex.test(content), `Table '${table}' must be defined in schema.sql`);
  }
});

await runTest('schema.sql includes all required columns for users, cloud_files, and runners', () => {
  const schemaPath = path.join(rootDir, 'schema.sql');
  const content = fs.readFileSync(schemaPath, 'utf-8');

  assert.match(content, /password_hash\s+TEXT/i, 'users must have password_hash');
  assert.match(content, /password\s+TEXT/i, 'users must have password for legacy migration');
  assert.match(content, /locked_until\s+DATETIME/i, 'users must have locked_until');
  assert.match(content, /failed_login_count\s+INTEGER/i, 'users must have failed_login_count');

  assert.match(content, /stored_name\s+TEXT/i, 'cloud_files must have stored_name');
  assert.match(content, /file_size\s+INTEGER/i, 'cloud_files must have file_size');
  assert.match(content, /public_url\s+TEXT/i, 'cloud_files must have public_url');
  assert.match(content, /provider\s+TEXT/i, 'cloud_files must have provider');
  assert.match(content, /share_token\s+TEXT/i, 'cloud_files must have share_token');
});

await runTest('schema.sql defines project ownership', () => {
  const content = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf-8');
  assert.match(content, /CREATE TABLE IF NOT EXISTS projects/i);
  assert.match(content, /owner_user_id\s+INTEGER/i);
  assert.match(content, /UNIQUE\(owner_user_id, slug\)/i);
  assert.match(content, /project_id\s+INTEGER\s+DEFAULT NULL/i, 'instances must support optional project assignment');
});

await runTest('schema.sql stores API keys as hashes', () => {
  const content = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf-8');
  assert.match(content, /CREATE TABLE IF NOT EXISTS api_keys/i);
  assert.match(content, /key_hash\s+TEXT\s+NOT NULL\s+UNIQUE/i);
  assert.ok(!/raw_key\s+TEXT/i.test(content), 'raw API keys must never be persisted');
});

await runTest('schema.sql defines credential-safe audit events', () => {
  const content = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf-8');
  assert.match(content, /CREATE TABLE IF NOT EXISTS audit_events/i);
  assert.match(content, /user_id\s+INTEGER\s+NOT NULL/i);
  assert.match(content, /action\s+TEXT\s+NOT NULL/i);
});

// ── 4. Verify Monorepo Entrypoints & Route Files Exist ──
await runTest('All core service route files exist and stale apps/packages duplicate is removed', () => {
  const requiredRoutes = [
    'apps/api/src/routes/auth.js',
    'apps/api/src/routes/vps.js',
    'apps/api/src/routes/devbox.js',
    'apps/api/src/routes/storage.js',
    'apps/api/src/routes/serverless.js',
    'apps/api/src/routes/webhost.js',
    'apps/api/src/routes/plans.js',
    'apps/api/src/routes/admin.js',
    'apps/api/src/routes/worker.js',
    'apps/api/src/routes/community.js',
    'apps/api/src/routes/realtime.js',
    'apps/api/src/routes/projects.js',
    'apps/api/src/routes/api_keys.js',
    'apps/api/src/routes/audit.js'
  ];

  for (const r of requiredRoutes) {
    assert.ok(fs.existsSync(path.join(rootDir, r)), `Route file ${r} must exist`);
  }
  assert.ok(!fs.existsSync(path.join(rootDir, 'apps/packages/shared')), 'Drifted apps/packages/shared duplicate must not exist');
});

// ── 5. Test CORS Allowlist ──
const { isOriginAllowed } = await import('../apps/api/src/middleware/cors_guard.js');

await runTest('isOriginAllowed handles production vs non-production origins', () => {
  assert.strictEqual(isOriginAllowed(''), true);
  assert.strictEqual(isOriginAllowed(null), true);
  assert.strictEqual(isOriginAllowed('https://absoracloud.qzz.io', null, true), true);
  assert.strictEqual(isOriginAllowed('http://localhost:3000', null, true), false);
  assert.strictEqual(isOriginAllowed('http://localhost:3000', null, false), true);
  assert.strictEqual(isOriginAllowed('http://127.0.0.1:5173', null, false), true);
  assert.strictEqual(isOriginAllowed('https://evil-hacker.com', null, false), false);
  assert.strictEqual(isOriginAllowed('https://evil-hacker.com', null, true), false);
  assert.strictEqual(isOriginAllowed('https://custom.domain.com', 'https://custom.domain.com, https://other.com', true), true);
  assert.strictEqual(isOriginAllowed('https://not-allowed.com', 'https://custom.domain.com', true), false);
});

// ── 6. Test Quota Fail-Closed for Expensive Services ──
const { requireQuota } = await import('../apps/api/src/middleware/quota.js');

await runTest('requireQuota fails closed (503) for vps and devbox GPU on errors', async () => {
  let statusCode = null;
  let calledNext = false;

  const mockRes = () => {
    const res = {
      status(c) { statusCode = c; return res; },
      json() { return res; }
    };
    return res;
  };

  statusCode = null;
  calledNext = false;
  const vpsMiddleware = requireQuota('vps');
  await vpsMiddleware({ user: { sub: 'invalid_user', plan: 'free' }, body: {} }, mockRes(), () => { calledNext = true; });
  assert.strictEqual(calledNext, false, 'VPS quota check must NOT call next() on error');
  assert.strictEqual(statusCode, 503, 'VPS quota check must return 503 on error');

  statusCode = null;
  calledNext = false;
  const devboxMiddleware = requireQuota('devbox');
  await devboxMiddleware({ user: { sub: 'invalid_user', plan: 'pro' }, body: { runtime: 'gpu' } }, mockRes(), () => { calledNext = true; });
  assert.strictEqual(calledNext, false, 'DevBox GPU quota check must NOT call next() on error');
  assert.strictEqual(statusCode, 503, 'DevBox GPU quota check must return 503 on error');
});

// ── 7. Password Reset Helpers & Static Checks ──
const { generateCode, hashCode, verifyCode, validateUserPassword, validateAdminPassword } = await import('../apps/api/src/services/password_reset.js');

await runTest('password reset codes are six digits and verify only in their scope', () => {
  for (let i = 0; i < 200; i++) assert.match(generateCode(), /^\d{6}$/);
  const hash = hashCode('012345', 'user-1');
  assert.ok(verifyCode('012345', 'user-1', hash));
  assert.ok(!verifyCode('012346', 'user-1', hash));
  assert.ok(!verifyCode('12345', 'user-1', hash));
  assert.ok(!verifyCode('', 'user-1', hash));
});

await runTest('user and admin password policies are enforced', () => {
  assert.ok(validateUserPassword('123456'));
  assert.ok(!validateUserPassword('12345'));
  assert.ok(validateAdminPassword('StrongPassword1'));
  assert.ok(!validateAdminPassword('short1'));
  assert.ok(!validateAdminPassword('onlyletterslong'));
  assert.ok(!validateAdminPassword('absoracloud123'));
});

await runTest('web page links resolve to canonical apps/web files', () => {
  const webDir = path.join(rootDir, 'apps/web');
  for (const filename of fs.readdirSync(webDir).filter(name => name.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(webDir, filename), 'utf8');
    for (const match of html.matchAll(/href="([^"?#]+\.html)(?:[?#][^"]*)?"/g)) {
      assert.ok(fs.existsSync(path.join(webDir, match[1])), `${filename} links to missing ${match[1]}`);
    }
  }
  const config = JSON.parse(fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf8'));
  assert.strictEqual(config.outputDirectory, 'apps/web');
  assert.ok(!config.rewrites.some(rule => rule.source === '/(.*)'), 'Vercel must not rewrite all pages to index.html');
});

// ── 8. Optional Dependency-Backed Tests (when node_modules is installed) ──
let hasDeps = false;
try {
  await import('jsonwebtoken');
  await import('express');
  hasDeps = true;
} catch (_) {
  console.log('  ℹ️  Skipping Express/JWT runtime tests (node_modules not installed in this environment)');
}

if (hasDeps) {
  const { signToken, verifyToken } = await import('../packages/shared/jwt.js');
  const { timingSafeCompare } = await import('../apps/api/src/middleware/admin_auth.js');
  const { hashApiKey } = await import('../apps/api/src/routes/api_keys.js');
  const { storageRouter, mediaMimeFor, safeFilename } = await import('../apps/api/src/routes/storage.js');
  const { isChannelAllowedForUser } = await import('../apps/api/src/routes/realtime.js');
  const { globalLimiter, workerLimiter } = await import('../apps/api/src/middleware/abuse_guard.js');
  const { runDailyRetentionJob } = await import('../apps/api/src/services/watchdog.js');

  await runTest('JWT tokens sign, verify, and reject tampered tokens', () => {
    const token = signToken({ sub: 42, username: 'cloud_user', plan: 'pro', role: 'user' }, '1h');
    const decoded = verifyToken(token);
    assert.strictEqual(decoded.sub, 42);
    assert.strictEqual(verifyToken(token.slice(0, -5) + 'xxxxx'), null);
  });

  await runTest('timingSafeCompare and hashApiKey work accurately', () => {
    assert.strictEqual(timingSafeCompare('secret123', 'secret123'), true);
    assert.strictEqual(timingSafeCompare('secret123', 'wrong'), false);
    assert.match(hashApiKey('ac_live_test-key-material'), /^[a-f0-9]{64}$/);
  });

  await runTest('Storage Media CDN helpers validate media types and sanitize filenames', () => {
    assert.strictEqual(mediaMimeFor('photo.png'), 'image/png');
    assert.strictEqual(mediaMimeFor('clip.mp4'), 'video/mp4');
    assert.strictEqual(mediaMimeFor('shell.sh'), null);
    assert.strictEqual(safeFilename('../../evil "name".png'), 'evil__name_.png');
  });

  await runTest('Storage file route returns 404 for non-existent file', async () => {
    const layer = storageRouter.stack.find(l => l.route && l.route.path === '/file/:id/:filename?');
    const handler = layer.route.stack[0].handle;
    let statusCode = null;
    const mockRes = { status(c) { statusCode = c; return mockRes; }, send() { return mockRes; }, json() { return mockRes; } };
    await handler({ params: { id: '99999999' }, headers: {}, query: {} }, mockRes);
    assert.strictEqual(statusCode, 404);
  });

  await runTest('isChannelAllowedForUser enforces channel name prefix rules', () => {
    const normalUser = { id: 42, sub: 42, username: 'alice', role: 'user' };
    const adminUser = { id: 1, sub: 1, username: 'absoracloud', role: 'admin' };
    assert.strictEqual(isChannelAllowedForUser('user_42:notifications', normalUser), true);
    assert.strictEqual(isChannelAllowedForUser('user_99:notifications', normalUser), false);
    assert.strictEqual(isChannelAllowedForUser('global:broadcast', adminUser), true);
  });

  await runTest('Rate limiters and retention job are defined', () => {
    assert.ok(globalLimiter && workerLimiter);
    assert.strictEqual(typeof runDailyRetentionJob, 'function');
  });
}

console.log(`\n===========================================`);
console.log(`  Tests Passed: ${passed}`);
console.log(`  Tests Failed: ${failed}`);
console.log(`===========================================\n`);

if (failed > 0) {
  process.exit(1);
} else {
  console.log('🎉 All automated tests passed successfully!');
  process.exit(0);
}
