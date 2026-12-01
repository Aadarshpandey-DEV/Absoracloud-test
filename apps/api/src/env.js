// ── Centralized .env Loader (imported first so ESM hoisting loads env before services) ──
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const repoRoot   = path.resolve(__dirname, '../../..');

export function loadEnvFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const content = fs.readFileSync(filePath, 'utf-8');
    for (const rawLine of content.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('export ')) line = line.slice(7).trim();
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      if (!key) continue;
      let val = line.slice(idx + 1).trim();
      const isQuoted =
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2);
      if (isQuoted) {
        val = val.slice(1, -1);
      } else {
        const hashIdx = val.indexOf(' #');
        if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
      }
      if (process.env[key] === undefined || process.env[key] === '') {
        process.env[key] = val;
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

const candidates = [
  path.resolve(process.cwd(), '.env.V3'),
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '.evn'),
  path.join(repoRoot, '.env.V3'),
  path.join(repoRoot, '.env'),
  path.join(repoRoot, '.evn'),
  path.join(repoRoot, 'apps/api/.env'),
  path.join(repoRoot, 'render_server/.env'),
];

for (const candidate of candidates) {
  loadEnvFile(candidate);
}

// Map env aliases for backward compatibility
if (!process.env.D1_DB_ID && process.env.D1_DB_1_ID) {
  process.env.D1_DB_ID = process.env.D1_DB_1_ID;
}
if (!process.env.UPSTASH_REDIS_URL && process.env.UPSTASH_REDIS_A_URL) {
  process.env.UPSTASH_REDIS_URL   = process.env.UPSTASH_REDIS_A_URL;
  process.env.UPSTASH_REDIS_TOKEN = process.env.UPSTASH_REDIS_A_TOKEN;
}
if (!process.env.GITHUB_OWNER) process.env.GITHUB_OWNER = 'Aadarshpandey-DEV';
if (!process.env.GITHUB_REPO)  process.env.GITHUB_REPO  = 'Absoracloud';
