# AbsoraCloud Feature Roadmap

This is the product and implementation roadmap. Features are ordered so that shared platform capabilities arrive before service-specific work and every browser feature can later be exposed through the public API and CLI.

## Guiding rules

- Build a capability once as an API, then use it from the web UI and CLI.
- Keep one response and error format across every service.
- Make all long-running work asynchronous and observable through jobs, events, and logs.
- Prioritize reliable core workflows over a large number of unfinished pages.

## Phase 0 — Reliability and platform foundation

- [x] User and admin password recovery.
- [ ] `/api/v1` route namespace while retaining compatibility aliases during migration.
- [~] Projects: project CRUD API is implemented; service and API-key ownership migration is next.
- [ ] Organization/workspace model with owner, admin, developer, and viewer roles.
- [~] API keys: secure creation, scoped listing, revocation API, and dashboard page are implemented; endpoint authentication, expiry, and rotation are next.
- [ ] Standard resource lifecycle: `queued`, `building`, `deploying`, `active`, `stopped`, `failed`, `deleted`.
- [ ] Job table and live event stream for every asynchronous operation.
- [~] Audit log: project and API-key lifecycle events are recorded and readable; add auth, deploy, quota, and admin events as those flows are upgraded.
- [ ] Usage metering and per-plan limits shared across all services.
- [ ] Central notification service: dashboard, email, and Telegram delivery.
- [ ] Health checks, structured logs, error tracking, dashboards, alerts, and backup/restore drills.

## Phase 1 — VPS as the reference service

- [ ] Create, list, inspect, start, stop, restart, and delete an instance.
- [ ] Instance configuration: region, CPU, RAM, disk, image, ports, SSH key, and environment variables.
- [ ] Browser terminal, file manager, command history, and secure SSH credentials.
- [ ] CPU/RAM/disk/network charts, uptime checks, live logs, and alert thresholds.
- [ ] Snapshots, restore points, scheduled backups, clone, and one-click rollback.
- [ ] Public API endpoints and matching CLI commands.

## Phase 2 — DevBox and GPU workloads

- [ ] CPU/GPU runtime choice, image/version selection, notebook URL, and idle timeout controls.
- [ ] GPU pool queue, fair scheduling, user-visible queue position, and estimated start time.
- [ ] Persistent workspace storage, snapshots, and notebook templates.
- [ ] Runtime usage charts, live logs, and stop/restart controls.

## Phase 3 — Web Hosting and Serverless

- [ ] GitHub repository connection, branch selection, build command, output directory, and deployment history.
- [ ] Streaming build logs, deploy status, errors with actionable hints, previous-version rollback.
- [ ] Environment variables and secrets per project/environment.
- [ ] Custom domains, automatic TLS, redirects, DNS setup instructions, and domain verification.
- [ ] Serverless function versions, routes, invocations, errors, latency, and request logs.
- [ ] Starter templates: static site, Node API, Python API, WordPress, Discord bot, Jupyter, and game server.

## Phase 4 — Storage and realtime

- [ ] Folder browser, resumable upload, previews, MIME-safe downloads, and CDN analytics.
- [ ] Versioned files, lifecycle rules, retention, restore, and expiring signed share links.
- [ ] Project-scoped storage permissions and collaborator access.
- [ ] Realtime channel API keys, presence, message/connection metrics, limits, and logs.

## Phase 5 — Team and customer experience

- [ ] Team invitations, role-based project access, activity feed, and organization-level usage.
- [ ] Support tickets, incident communication, and public service status page.
- [ ] Billing-ready usage reports, quota warnings, invoices, and upgrade paths.
- [ ] Guided onboarding and copyable deploy examples.

## Public API contract

Every resource follows the same pattern where applicable:

```text
POST   /api/v1/{resource}
GET    /api/v1/{resource}
GET    /api/v1/{resource}/:id
PATCH  /api/v1/{resource}/:id
DELETE /api/v1/{resource}/:id
GET    /api/v1/{resource}/:id/logs
GET    /api/v1/{resource}/:id/events
```

Actions are explicit:

```text
POST /api/v1/vps/:id/start
POST /api/v1/vps/:id/stop
POST /api/v1/vps/:id/restart
POST /api/v1/vps/:id/snapshot
```

## CLI roadmap

The CLI is a thin authenticated client for the public API; it must not duplicate business logic.

```bash
absora login
absora projects list
absora vps create --project demo
absora vps logs <id> --follow
absora deploy --project demo
absora storage upload ./release.zip
```

## Immediate next implementation

Build the Projects data model and project-scoped API keys first. Then use the upgraded VPS service as the complete reference implementation for web UI, API, CLI, jobs, logs, metrics, and audit records.
