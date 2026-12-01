# Infrastructure Upgrade Plan

## Goal

Move AbsoraCloud from one small free API machine to a horizontally scalable, stateless Go API service behind Cloudflare, while preserving reliable writes and safe, low-latency reads.

## Important platform constraints

### Render Free cannot provide the target topology

Render Free web services are limited to one instance, can spin down after 15 minutes without inbound traffic, can restart at any time, and do not support horizontal scaling. Three or four API machines require paid Render compute (or another provider) and should be treated as production infrastructure. [Render Free limitations](https://render.com/docs/free) and [Render scaling](https://render.com/docs/scaling).

### Current temporary topology: separate Render accounts

Using separate Google/Render accounts can create several independent Free web services, but they are separate deployments, not instances of one horizontally scaled service. Treat this only as a temporary experiment—not durable production capacity. Each service can still cold-start, restart, or be unavailable independently, and deployments, secrets, logs, billing, and access control must be managed separately.

If this topology is used temporarily, all API nodes must share the same production `JWT_SECRET`, D1/Redis credentials, CORS configuration, and API release version. Never store state on an individual server. Run monitor-bot polling, watchdogs, retention work, and other singleton jobs on exactly one designated worker service; do not let every API node perform them. Redis distributed locks are a safety net, not a replacement for explicit ownership.

### D1 does not support user-managed leaders and replicas

Do not create two writable D1 “leaders.” D1 has one managed primary for a database; all writes are sent there. With D1 read replication enabled, Cloudflare automatically creates and manages read replicas. The application cannot choose their count or promote one to a second write leader. [Cloudflare D1 read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/).

The existing four D1 database IDs must be audited before this migration. Multiple IDs are separate databases/shards, not replicas. Splitting one logical dataset across them without a shard key and routing plan risks conflicting user records and broken transactions.

### D1 read replication needs Worker bindings

D1 replicas are used through the D1 Sessions API, which is available through a Cloudflare Worker binding—not the current D1 HTTP REST client. Existing REST calls continue to use the primary. The read path should therefore move behind a Cloudflare Worker before expecting D1 replica scaling. [D1 Sessions API](https://developers.cloudflare.com/d1/worker-api/d1-database/).

## Target architecture

```text
Browser / CLI
    |
Cloudflare DNS, WAF, rate limits, cache, load balancing
    |
Cloudflare Worker API gateway
    |-- Auth, API-key verification, request IDs, routing
    |-- D1 primary writes and D1 session-consistent reads
    |-- Upstash Redis: cache, rate limits, short-lived jobs/locks
    |
Go API services (3–4 paid Render instances, stateless)
    |-- VPS, DevBox, Web Hosting, Serverless, Storage, Realtime services
    |-- Background workers separated from HTTP APIs
    |
External runners / Cloudflare services / object storage
```

For the temporary multi-account setup, Cloudflare can have each service's public `onrender.com` URL as a separate origin only after health checks, failover behavior, origin security, and Load Balancing pricing are verified. Do not expose the origin URLs as the public API domain, and do not assume a free Cloudflare proxy performs active origin health-based balancing.

## Design decisions

1. **One writer for each logical D1 database.** All writes go to D1's managed primary. Use transactions/batches where needed.
2. **Read replicas are managed by Cloudflare.** Enable D1 read replication only after the Worker + Sessions API migration, and pass D1 bookmarks to preserve read-your-own-writes behavior.
3. **Go API machines are stateless.** Do not store sessions, rate-limit counters, uploads, locks, logs, or job state on local disks. Use Redis, D1, and object storage.
4. **Do not hand-build round-robin logic.** Use Render's multiple-instance service load balancing once on a paid plan, or use Cloudflare Load Balancing only after validating its cost and health-check configuration. Cloudflare Load Balancing is a paid add-on. [Cloudflare billing](https://developers.cloudflare.com/billing/understand/how-billing-works/).
5. **Separate HTTP work from background work.** Watchdogs, bot polling, queues, cleanup, and provisioning should become independent workers guarded by distributed Redis locks.
6. **Keep the Node API alive during migration.** Introduce Go endpoints behind versioned routes and move service-by-service; do not rewrite everything in one release.

## Migration phases

### Phase A — Measure and stabilize current Node service

- [ ] Add request IDs, structured JSON logs, latency/error metrics, and health/readiness endpoints.
- [ ] Inventory every D1 database ID, table owner, schema, and read/write call.
- [ ] Remove local-disk dependencies; place persistent artifacts in object storage/D1.
- [ ] Classify every endpoint as read, write, long-running job, or streaming connection.
- [ ] Document expected traffic, memory, CPU, D1 rows read/written, Redis operations, and cost limits.

### Phase B — Create Go foundation

- [ ] Create a Go module and service layout: `cmd/api`, `cmd/worker`, `internal/auth`, `internal/projects`, `internal/platform`, `internal/services`.
- [ ] Add configuration validation, structured logging, graceful shutdown, correlation IDs, Prometheus/OpenTelemetry-compatible metrics, and health endpoints.
- [ ] Implement JWT verification compatible with existing tokens, API-key middleware, CORS, request limits, and the current JSON response contract.
- [ ] Use a shared Go HTTP client with strict timeouts/retries for D1, Redis, Brevo, Telegram, and Cloudflare APIs.
- [ ] Build contract tests ensuring Node and Go routes return compatible responses during migration.

### Phase C — Put Cloudflare in front of the data plane

- [ ] Add a Cloudflare Worker gateway for `/api/v1`.
- [ ] Move D1 access to Worker bindings.
- [ ] Enable D1 read replication only after staging validates session bookmarks and sequential consistency.
- [ ] Route writes and read-after-write flows with `first-primary`; route independent reads with a session/bookmark strategy.
- [ ] Return a safe D1 bookmark to the client or retain it server-side per request flow where needed.

### Phase D — Horizontal API scaling

- [ ] Upgrade the Render API service to a paid compute plan.
- [ ] Deploy two Go API instances first; load test and observe error/latency rates.
- [ ] Scale to three or four instances only when measured CPU/memory/queue metrics justify it.
- [ ] Ensure every instance has identical environment variables and immutable deployments.
- [ ] Use Redis distributed locks for singleton jobs; never assume only one instance runs a scheduled task.
- [ ] Configure health checks, rolling deploys, alerts, and rollback runbooks.

### Phase E — Service-by-service migration

1. Authentication, projects, API keys, rate limits, and audit records.
2. Read-only user/project dashboard APIs.
3. VPS lifecycle and job orchestration.
4. DevBox/GPU queues.
5. Web Hosting and Serverless deployment pipeline.
6. Storage and realtime workloads.
7. CLI and public developer documentation after each API surface is stable.

## Database plan

| Need | Correct approach |
|---|---|
| More write capacity | Optimize write queries and use the D1 managed primary; do not create two leaders. |
| More read throughput / lower global latency | Enable D1 managed read replication through Worker Sessions API. |
| Multiple logical data domains | Separate databases only with clear ownership and no cross-database transaction requirement. |
| Durable large files | Object storage, never a Render disk or D1 table blob. |
| Cache, limits, locks, short jobs | Upstash Redis with TTL and failure behavior defined per operation. |
| Analytics/reporting | Event pipeline or dedicated analytics store; do not burden transactional D1 reads. |

## Production readiness gates

Do not scale out until all are true:

- [ ] Load test passes at the expected concurrent user count.
- [ ] No API endpoint depends on process memory or local disk for correctness.
- [ ] Distributed locks prevent duplicated watchdog/cleanup/provisioning jobs.
- [ ] D1 schema migrations are versioned and tested against a staging database.
- [ ] Backups/export and restore are documented and tested.
- [ ] Dashboards and alerts cover availability, latency, errors, D1/Redis failures, queue depth, and cost.
- [ ] Rollback is tested for API, Worker, schema, and service deployment.
- [ ] Secrets are stored only in provider secret stores and regularly rotated.

## First concrete task

Audit the current four D1 IDs and classify every API query as a primary write, strongly consistent read, or replica-safe read. That audit determines whether the databases should be consolidated, retained as separate logical databases, or accessed through a Worker with managed D1 replication.
