# AbsoraCloud — Improvement Plan

Repo: `Aadarshpandey-DEV/Absoracloud` (Node 20, ESM, Express API on Render, Cloudflare D1 + Upstash Redis, Kaggle runners, static HTML frontend on Vercel).

## Ground rules for the agent

1. Work **one phase at a time**. After each phase: run `npm test`, run `node --check` on every changed `.js` file, show a summary of changes, then stop and wait for my "continue".
2. Make the **smallest change** that satisfies each task. Do not refactor unrelated code, rename files, or reformat files you are not changing.
3. **Read a file fully before editing it.** Never guess column names, route paths or env var names; confirm them in the code.
4. Never commit secrets. Never print real secret values. Use env vars only.
5. Do **not** add new features outside this plan (no SSH, no persistent background jobs, no new services).
6. Keep API response shapes (`{ status, msg, ... }`) and existing route paths unchanged unless a task says otherwise. The frontend depends on them.
7. If a task is ambiguous or risky, stop and ask me instead of guessing.

## Architecture cheat-sheet

- Entry: `server.js` → `apps/api/src/index.js`. Routes in `apps/api/src/routes/`, services in `apps/api/src/services/`, middleware in `apps/api/src/middleware/`.
- Shared code: `packages/shared/` (`d1.js`, `redis.js`, `jwt.js`, `plans.js`, `constants.js`). A drifted copy exists in `apps/packages/shared/`.
- Frontend: `apps/web/*.html` plus `auth.js`. Identical copies of every page also exist at the repo root.
- Runner scripts (Python) are generated as template strings inside `apps/api/src/services/kaggle.js`.
- DB schema: `schema.sql`. Auto-migrations: `ensureSchemaMigrations()` in `packages/shared/d1.js`.

---

## Phase 0 — Fix the Render build (do first)

**Problem:** Render ran `yarn install && yarn build` and failed with `Command "build" not found`. A stub `yarn.lock` makes Render choose yarn.

Tasks:
- [x] Delete `yarn.lock` (the 88-byte stub). Keep `package-lock.json`.
- [x] Root `package.json`: ensure `scripts.build` exists (`echo 'Build OK'`), and add `"engines": { "node": ">=20 <25" }`.
- [x] Confirm `render.yaml` uses `buildCommand: npm install` and `startCommand: node server.js`, add `healthCheckPath: /health`, and set `NODE_VERSION=20`.
- [x] Delete `__pycache__/` and `node.cmd` from the repo (they are already or should be git-ignored; `.gitignore` already covers `__pycache__/` and `*.pyc`).

Done when: `npm install && npm run build && npm test` passes locally.

---

## Phase 1 — Security (highest priority)

### 1.1 Admin secret
File: `apps/api/src/middleware/admin_auth.js`, `apps/api/src/routes/admin.js`
- [x] Remove the hardcoded fallback string for `ADMIN_SECRET_KEY`. Read only `process.env.ADMIN_SECRET`.
- [x] If `ADMIN_SECRET` is missing, fail startup with a clear `FATAL:` message in `server.js` and `render_server/server.js`, matching the existing `JWT_SECRET` and `WORKER_SECRET` checks.
- [x] Stop accepting `WORKER_SECRET` as an admin key in `requireAdmin`. Admin and worker credentials must be separate.
- [x] Compare secrets with `crypto.timingSafeEqual` (handle length mismatch safely).
- [x] Add `ADMIN_SECRET` (`sync: false`) to both `render.yaml` files and `apps/api/.env.example`.

### 1.2 Storage access control
File: `apps/api/src/routes/storage.js`
- [x] `GET /storage/file/:id/:filename?` and `GET /storage/download/:id` currently need no auth and use sequential integer IDs. Change them so access requires either a valid JWT owned by the file's user, **or** a matching `share_token` query parameter.
- [x] Generate `share_token` (random, 32+ hex chars) on upload and store it in `cloud_files.share_token`. Return the tokenized URL to the owner.
- [x] Sanitize `filename` in `Content-Disposition` (strip quotes, CR/LF, path separators).
- [x] Verify the resolved `filePath` stays inside `STORAGE_DIR` (path traversal guard).

### 1.3 CORS
File: `apps/api/src/index.js`
- [x] Replace `origin: (origin, cb) => cb(null, true)` with an allowlist from an `ALLOWED_ORIGINS` env var (comma-separated), defaulting to the production frontend domain and `http://localhost:*` only when `NODE_ENV !== 'production'`.

### 1.4 Passwords and login
File: `apps/api/src/routes/auth.js`
- [x] Remove the plaintext comparison `user.password === password`. If a legacy `password` column holds a bcrypt hash, accept it once, then write the hash to `password_hash` and clear the legacy column.
- [x] Stop writing the hash into both `password` and `password_hash` on register; write `password_hash` only.
- [x] Minimum password length 8.
- [x] Fix the lock check: `locked_until` is compared as epoch seconds in `auth.js` but as a date string in `middleware/auth.js`. Pick one (ISO datetime, as in `schema.sql`) and use it in both.
- [x] Increment `failed_login_count` on failed login and set `locked_until` after 5 failures for 15 minutes; reset on success.

### 1.5 Schema vs. code mismatch
Files: `schema.sql`, `packages/shared/d1.js`, `apps/api/src/routes/auth.js`, `storage.js`
- [x] Compare every column used in queries against `schema.sql`. Known mismatches: `users.password`, `cloud_files.file_size` (schema has `size_bytes`), `cloud_files.stored_name` (missing in schema).
- [x] Update `schema.sql` **and** `ensureSchemaMigrations()` (using `addColumnIfMissing`) so both a fresh DB and the existing production DB end up with the columns the code uses. Prefer changing the schema over rewriting queries.
- [x] Extend `tests/test_core.js` to assert the required columns exist in `schema.sql`.

Done when: no hardcoded secrets remain (`grep` for the old fallback string), unauthenticated access to another user's file returns 404/403, and tests pass.

---

## Phase 2 — Reliability

- [x] **Quota fail-closed for expensive services.** In `middleware/quota.js`, the `catch` calls `next()` (fail open). For `devbox` GPU and `vps`, return 503 on Redis errors instead; keep fail-open only where the cost is negligible.
- [x] **Keep `runners.active_count` consistent.** In `routes/vps.js` and `routes/devbox.js`, wrap the multi-step launch/stop sequences so a failure after incrementing `active_count` decrements it again (try/catch with rollback). The watchdog already repairs some cases; do not duplicate its logic.
- [x] **Retention job.** In `services/watchdog.js`, add a once-per-day cleanup: delete `realtime_events` older than 7 days, `ticket_replies`/`tickets` closed for over 90 days, and old dismissed/expired `instances` older than 30 days. Guard it with a Redis lock so only one process runs it.
- [x] **Rate limits.** `globalLimiter` exists in `abuse_guard.js` but is not applied in `index.js`. Apply it to `/api`, with higher limits for `/api/worker`.
- [x] **Realtime publish.** Review `routes/realtime.js`: `/publish` and `/broadcast` use `optionalAuth`. Require `requireAuth` for publishing, and restrict channel names to the user's own prefix.

---

## Phase 3 — Cleanup

- [ ] **De-duplicate shared code.** Keep `packages/shared/` as the single source. Delete `apps/packages/shared/` after diffing the two copies and merging any needed differences (`d1.js`, `plans.js`) into the kept one.
- [ ] **De-duplicate the frontend.** Keep `apps/web/` as the single source. Delete the root-level copies of the HTML files and `auth.js`. Update `index.js` static serving, `vercel.json` and the CI page check in `.github/workflows/ci.yml` accordingly.
- [ ] Remove the unused/stale files: `setup_vps.sh` (references a nonexistent `absoracloud-v2` directory) unless I say to keep it. Ask me first.
- [ ] Make domains consistent: pick one of `absoracloud.qzz.io` / `astrocore.qzz.io` for each purpose and fix `.env.example` (`GITHUB_OWNER` currently differs from the code). Ask me which is correct.

---

## Phase 4 — Tests

Extend `tests/test_core.js` (plain Node assert, no new framework) with:
- [ ] `checkQuota` / `consumeQuota` using a mocked `redisCmd`.
- [ ] Plan limits for every tier and service.
- [ ] Admin auth: no secret → 403; wrong secret → 403; correct secret → pass; `WORKER_SECRET` as admin key → 403.
- [ ] Storage path-traversal guard.
- [ ] CORS allowlist function.

Done when: `npm test` passes in CI (Node 20) and fails if any of the above regress.

---

## Phase 5 — Honest docs

- [ ] README: remove or soften claims the code does not implement ("0ms cold starts", "dedicated cgroups", "fair-share scheduling"). Describe what exists: per-session Linux users, `hidepid`, ulimits, weekly quotas.
- [ ] Document required env vars (matching `.env.example`) and the deploy steps for Render and Vercel.
- [ ] Add a short `SECURITY.md` describing how to report issues and which secrets must be rotated after the Phase 1 changes.

---

## After deploy (manual steps for me)

1. Rotate `JWT_SECRET`, `WORKER_SECRET` and set a new `ADMIN_SECRET` in Render. (Rotating `JWT_SECRET` logs everyone out.)
2. Rotate Cloudflare, Upstash and Kaggle keys if the repo was ever public with real values.
3. Check `/health`, log in, upload a file, open its share link while logged out.