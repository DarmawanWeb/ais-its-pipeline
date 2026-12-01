# ais-its-pipeline

AIS ingestion and processing of **AIS Maritime Intelligence** v2 (docs/PLATFORM_SPEC.md §13.2):
one repository, one image, **two processes** — the stateless **ingestor** (port 3003) that receives
AIS reports from upstream socket.io servers, pushers and REST and normalizes them into `AIS_RAW`,
and the **processor** (port 3004) that turns them into recorded positions (schema `ais`), keeps the
latest state per vessel and serves the AIS query API. NestJS 12 + Fastify on the platform kit
[`@darmawanweb/ais-its-nest`](https://github.com/DarmawanWeb/ais-its-contracts/tree/main/packages/nest),
PostgreSQL 17 + TimescaleDB + PostGIS, NATS JetStream, Valkey. The normative spec is
`docs/PLATFORM_SPEC.md` of the central repository
([`ais-its-platform`](https://github.com/DarmawanWeb/ais-its-platform)).

**AIS data only**: no safety or surveillance logic. The pipeline Early Warning System moved to the
safety service (§13.7), illegal transhipment and the navstatus anomaly to surveillance (§13.8),
voyage segments and CII to emission (§13.5); they all consume `ais.position.recorded.v1`.

## Responsibilities

| Process                                           | Does                                                                                                                                                                                                                                                                                                                                                                                      | Owns                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **ais-ingestor** (`dist/apps/ingestor/main.js`)   | socket.io client of the upstream server `primary` (all of Indonesia; event `messageFromServer`, reconnect with backoff), socket.io endpoint for pushers (`ais:data`, API key, per-connection rate limit), `POST /api/v2/ingest/ais`, validation and normalization of legacy and flat reports, publication of `ais.raw.received.v1` (deduplicated by `Nats-Msg-Id`), feed status and rates | nothing persistent (stateless, no database); produces to the stream `AIS_RAW`      |
| **ais-processor** (`dist/apps/processor/main.js`) | durable consumer `ais-processor` on `AIS_RAW`: duplicate-movement filter, out-of-order handling, coast distance, predicted navstatus; batched writes of `ais.positions` and `ais.vessel_latest`; `ais.position.recorded.v1` with `previous`; FLEET projection for vessel names; the AIS query API                                                                                         | PostgreSQL schema `ais`, Valkey keys `ais:last:<mmsi>`; produces to `AIS_POSITION` |

## Architecture

```mermaid
flowchart LR
  P["primary upstream (socket.io)"] -->|messageFromServer| UF
  PU["pushers (API key ais:ingest)"] -->|"ais:data /api/v2/ingest/socket"| PG
  PU -->|"POST /api/v2/ingest/ais"| IC
  subgraph ingestor["ais-ingestor :3003 (stateless)"]
    UF["UpstreamFeedsService"] --> N["normalizeAisMessage()"]
    PG["PusherGateway (token bucket)"] --> N
    IC["IngestController"] --> N
  end
  N -->|"ais.raw.received.v1 (Nats-Msg-Id mmsi:time:source)"| RAW[("AIS_RAW")]
  RAW -->|"durable ais-processor (exclusive)"| PP
  subgraph processor["ais-processor :3004 (schema ais)"]
    PP["PositionPipelineService: dedup, out-of-order, coast distance, navstatus"] --> BW["PositionWriter (500 rows / 1 s)"]
    OR["OutboxRelay (kit, per vessel)"]
    FP["FleetProjection"]
    TS["TrafficSampler (every minute)"]
    API["Query API /api/v2/ais/*"]
  end
  PP <-->|"ais:last:mmsi + LRU (revalidated, monotonic save)"| VK[("Valkey")]
  BW -->|"one transaction: lock vessel_latest, positions, vessel_latest, outbox"| DB[("PostgreSQL ais.positions, vessel_latest, outbox, positions_1m, traffic_minutes")]
  TS -->|"traffic_minutes (first replica wins)"| DB
  DB -->|"pending outbox rows"| OR
  OR -->|"ais.position.recorded.v1 + previous"| POS[("AIS_POSITION")]
  FLEET[("FLEET")] -->|"durable ais-processor-fleet"| FP --> DB
  API --> DB
  POS --> C["emission, safety, surveillance, notification"]
```

Each process follows the kit's lifecycle rule: connect, migrate and ensure streams (`onModuleInit`)
→ start upstream feeds, consumers and the outbox relay (`onApplicationBootstrap`) → the port opens.
On `SIGTERM` readiness answers `503`; the ingestor closes its upstream feeds and pushers; the
processor stops pulling `ais-processor`, lets in-flight reports finish (their batches are still
written) and **releases its pin** so a standby takes over at once (the kit's consumer stop), drains
the write buffer, stops the traffic sampler and stops the outbox relay after its current pass
(events still pending are published by the other replicas, which all relay); then NATS drains and
the pool closes.

| Path                               | What                                                                                                                                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/apps/ingestor/`               | `main.ts` (telemetry → `server.ts`), `ingestor.module.ts`, `config.ts`, `ingest/`, `pusher/`, `upstream/`, `status/`                                                                                                                      |
| `src/apps/processor/`              | `main.ts`, `processor.module.ts`, `config.ts`, `bootstrap.ts` (CORS), `pipeline/` (consumer → service → writer, repositories), `positions/`, `stats/` (incl. the traffic sampler), `fleet/`, `coastline/`, `methodology/`, `db/schema.ts` |
| `src/shared/domain/`               | pure functions with `@method` TSDoc and golden tests: `normalize.ts`, `movement.ts`, `navstatus.ts`, `coastline.ts`, `simplify.ts`, `event-id.ts`                                                                                         |
| `src/shared/service.ts`            | identity of the repository and of both processes (names, ports, schema, version from `package.json`)                                                                                                                                      |
| `src/openapi.ts`, `src/migrate.ts` | `pnpm openapi` (both documents, no infrastructure) and `pnpm migrate`                                                                                                                                                                     |
| `migrations/`                      | forward-only SQL of the schema `ais`                                                                                                                                                                                                      |
| `data/coastline.geojson`           | coast geometry (legacy `data/indonesia.json`, `scripts/convert-coastline.mjs`)                                                                                                                                                            |
| `scripts/legacy-goldens.mjs`       | regenerates the golden values by running the original legacy functions                                                                                                                                                                    |
| `test/`                            | integration tests `*.int.test.ts` (testcontainers), `test/support/` (shared containers, app factories)                                                                                                                                    |

### Processing rules (processor)

For every raw report, in arrival order per vessel (one handler per message, `concurrency` 1024,
per-vessel FIFO in `VesselTracker`):

1. **State**: the vessel's latest position comes from the in-memory LRU (`AIS_STATE_CACHE_SIZE`),
   **revalidated** against Valkey before use (one `HGET` of the hash's `ms` field: a newer position
   there means another replica recorded the vessel, so the cache is dropped), else the Valkey hash
   `ais:last:<mmsi>`, else `ais.vessel_latest` (cold Valkey). The LRU is emptied whenever this
   instance becomes the active processor (the kit's `onConsumerActivated` hook runs before the first
   report of the new pin), so a failover or failback never decides on states another replica
   superseded; the revalidation stays as a defence for writes outside a pin change (the previous
   instance's last batches right after a takeover). A failed load retries the message rather than
   processing it without history; after a failed write the vessel's next report waits until that
   entry's pending writes settled, then reloads.
2. **Classification** against the **latest** position (`classifyMovement`): no state → recorded;
   newer and moved ≥ `AIS_DEDUP_MIN_DISTANCE_M` (legacy haversine, R = 3438 nm) → recorded; newer
   and moved less → skipped (`stationary`); same position time and position → duplicate (waits for
   the original's commit); same time, other position → `conflict` (dropped, the primary key keeps
   the first); **older** than the latest → `out_of_order`: stored in `ais.positions` for the track,
   but it never replaces the latest state, never gets an event and never becomes a `previous`.
3. **Enrichment** of recorded reports: `coastDistanceM` (exact turf 7.2.0 parity over the coast
   geometry loaded once and indexed with flatbush) and `predictedNavstatus` (legacy
   `calculatePredictedNavStatus(current, previous = latest position, coastDistanceM)`; a first
   report is its own previous, as legacy "CASE 1").
4. **Write** (`PositionsWriteRepository`): rows are group-committed by `PositionWriter`
   (≤ `PROCESSOR_BATCH_SIZE` rows per transaction, a row waits ≤ `PROCESSOR_FLUSH_MS`). ONE
   transaction per batch: the batch's `vessel_latest` rows are locked (`FOR UPDATE`, in MMSI order;
   an advisory lock for vessels without a row) and are **authoritative** over memory and Valkey —
   `resolveBatch` re-resolves every candidate against them (a candidate not newer than the stored
   latest position is demoted to an out-of-order row; `previous` and the predicted navstatus are
   computed against the stored latest position). Then `INSERT … ON CONFLICT (mmsi, time) DO NOTHING`
   into `positions`, the `vessel_latest` upsert (`WHERE vessel_latest.time < EXCLUDED.time`) and, in
   the same transaction, the **`ais.position.recorded.v1` event of every recorded position in the
   transactional outbox** (kit `enqueueEvent`, envelope id = deterministic UUID v7 of `(mmsi, time)`).
   Rows and events commit or roll back together (deadlocks and serialization failures retried).
5. **Valkey**: `ais:last:<mmsi>` is saved by a Lua script that writes only a newer position
   (monotonic: a late or repeated save never moves a vessel back).
6. **Ack** once the batch committed; any failure naks the message (backoff, DLQ after 10
   deliveries). The kit's `OutboxRelay` (per-key mode, migration `0004`) publishes the outbox to
   `AIS_POSITION` from **every replica**: a pass claims up to `OUTBOX_BATCH_SIZE` (500) due rows
   (`FOR UPDATE SKIP LOCKED`) and publishes up to `OUTBOX_PUBLISH_CONCURRENCY` (64) vessels at once,
   each vessel's events in commit order (`seq`, entity key = MMSI; envelope id = `Nats-Msg-Id`); it
   is woken after every batch with recorded positions (idle poll `OUTBOX_POLL_INTERVAL_MS`, 200 ms).
   A refused publish backs off **that vessel only** (`OUTBOX_RETRY_BASE_MS` … `OUTBOX_RETRY_MAX_MS`,
   1–30 s, equal jitter) while the other vessels keep flowing; published rows are deleted after
   `OUTBOX_RETENTION_MINUTES` (10). So a committed position can never lose its event (a refused
   publish, a crash after the commit or a cold Valkey only delay it), and every step is idempotent:
   redeliveries and a full replay of `AIS_RAW` into a fresh consumer change nothing
   (integration-tested).

The consumer is `exclusive` (NATS ≥ 2.11 pinned client, pin TTL **30 s** = the kit's default,
constant `PROCESSOR_PINNED_TTL_MS` in `raw-report.consumer.ts`): one processor replica is active,
others stand by. The kit pulls every TTL / 3 (10 s) and heartbeats while idle, so an idle single
instance keeps its pin (kit 0.2 pulled with an expiry equal to the TTL and unpinned it, which is why
0.1.0 ran with 90 s). A graceful stop releases the pin (the kit's `stop()`), so the standby continues
within a second; a **crashed** active replica is replaced when its pin lapses: up to 30 s without
processing. Kit 0.3.1 bounds the other failure: an active replica **cut off from NATS** (a held
link, no FIN/RST) gives its pin up after `pinContactTimeoutMs(PROCESSOR_PINNED_TTL_MS)` = 15 s
without server contact (log `No contact with the NATS server for … ms (bound 15000 ms): another
instance may be pinned now; deactivating and subscribing afresh as a standby`, reason
`contact_lost`), before the server pins the standby after the TTL, so two replicas never process
at once; a replica that did not run for that long (`SIGSTOP`, a blocked event loop) deactivates
with `paused`, returns what it buffered and asks the server whether it still holds the pin before
it processes again (the activation hook drops the cached vessel states first). The startup line of
the consumer names the bound (`pin given up after 15000 ms without server contact`). The new active instance drops its in-memory vessel states before its first report
(`RawReportConsumer.onConsumerActivated`). The query API, the outbox relay and the traffic sampler
run on every replica.

## Data model (schema `ais`)

| Object                   | Kind                                                                                                                                                                                        | Columns / content                                                                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `positions`              | hypertable on `time` (1-day chunks), PK `(mmsi, time)`; compressed after **3 days** (`segmentby mmsi`, `orderby time DESC`), retention **180 days**                                         | `time, mmsi, source, geom geography(Point,4326), sog, cog, hdg, navstatus, pred_navstatus, coast_dist_m` — every recorded report, out-of-order ones included                                                                                                                                            |
| `vessel_latest`          | table, PK `mmsi`; GiST on `geom::geometry`, index on `time DESC`                                                                                                                            | latest position per vessel (`time, source, lat, lon, geom, sog, cog, hdg, navstatus, pred_navstatus, coast_dist_m, updated_at`); never replaced by an older report                                                                                                                                      |
| `vessel_refs`            | table, PK `mmsi`, unique `vessel_id` (FLEET projection)                                                                                                                                     | `mmsi → vessel_id, name, type_code, updated_at` (snapshot `updatedAt`; older snapshots ignored)                                                                                                                                                                                                         |
| `positions_1m`           | continuous aggregate (real-time, `materialized_only = false`); refreshed every minute over the last 2 days; compressed after 7 days; retention **5 years**                                  | per vessel and minute: last `geom, sog, cog, hdg, navstatus, pred_navstatus, source`, `sog_avg`, `sog_max`, `samples`, `last_time`                                                                                                                                                                      |
| `outbox`                 | table (kit 0.2 `outboxTableSql()`, migration `0003`; upgraded by `0004` with kit 0.3 `outboxUpgradeSql()`: `seq` identity, `next_attempt_at`), partial indexes on pending and retrying rows | `ais.position.recorded.v1` events committed with their rows (`id` = envelope id, `seq` = commit order, `type`, `entity_key` = MMSI, `data`, `attempts`, `next_attempt_at`, `last_error`, `published_at`, `failed_at`); published rows deleted after `OUTBOX_RETENTION_MINUTES` (10)                     |
| `traffic_minutes`        | hypertable on `minute` (7-day chunks), PK `(minute, source)`, retention **1 year** (migration `0005`)                                                                                       | per minute and feed: `messages` (positions recorded with a position time in the minute), `active_vessels` (latest position from this feed at most 10 minutes before the minute's end), `sampled_at`; written by the `TrafficSampler` of every replica (first row wins), read by `GET /ais/stats/series` |
| `schema_migrations`      | kit migrator                                                                                                                                                                                | applied migrations with checksums                                                                                                                                                                                                                                                                       |
| Valkey `ais:last:<mmsi>` | hash, TTL `AIS_STATE_TTL_DAYS`                                                                                                                                                              | `mmsi, time, ms` (epoch ms, compared by the monotonic save), `source, lat, lon, sog, cog, hdg, navstatus, pred, coast` of the last committed position                                                                                                                                                   |

Drizzle definitions: `src/apps/processor/db/schema.ts` (mirror of `migrations/*.sql`).

## API

Routes live under `/api/v2`; errors are RFC 9457 problem details. The gateway routes
`/api/v2/ingest` (including the socket.io path) to the ingestor and `/api/v2/ais` to the processor.

| Process   | Method    | Path                                                                                                                                                                                                                                                                                                                                                        | Permission                                                                                                    |
| --------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| ingestor  | `POST`    | `/api/v2/ingest/ais` — one message or an array (≤ 1000), legacy or normalized → `202 { accepted, rejected, errors[] }`                                                                                                                                                                                                                                      | 🔑 API key scope `ais:ingest`; users: `super_admin` only (manual tests), others `403 PLATFORM_ADMIN_REQUIRED` |
| ingestor  | socket.io | path `/api/v2/ingest/socket`, event `ais:data` (legacy format, single or array ≤ 1000, ack `{ accepted, rejected, errors, error? }`)                                                                                                                                                                                                                        | 🔑 handshake `auth: { apiKey }` with scope `ais:ingest`                                                       |
| ingestor  | `GET`     | `/api/v2/ingest/status` — upstream states, reconnects, pushers, rates per feed                                                                                                                                                                                                                                                                              | `super_admin` (`@RequirePlatformAdmin()`: others `403 PLATFORM_ADMIN_REQUIRED`)                               |
| processor | `GET`     | `/api/v2/ais/latest?bbox=minLon,minLat,maxLon,maxLat&since=&limit=&mmsi=` → `VesselLatestDto[]` (default since 24 h ago, limit 10 000 ≤ 50 000, newest first; header `X-Truncated: true` when more vessels matched); `mmsi=a,b,c` (≤ 100 MMSIs) = **batch lookup** of those vessels whatever their age (no default `since`), vessels never recorded omitted | `ais:read`; 🔑 `ais:read`                                                                                     |
| processor | `GET`     | `/api/v2/ais/latest/grid?bbox&since&cellKm` → `{ cellKm, latStep, lonStep, total, truncated, cells: [{ lat, lon, count, mmsi }] }`: every vessel of `/ais/latest`'s filters (no `limit`) counted per cell of about `cellKm` km (0.1–1000, default the longer side of the area / 64), fullest first, ≤ 10 000 cells (`X-Truncated`)                          | `ais:read`; 🔑 `ais:read`                                                                                     |
| processor | `GET`     | `/api/v2/ais/vessels/:mmsi/latest` (`:mmsi` = nine digits, else `400 VALIDATION_FAILED` with `field: 'mmsi'`; `404 AIS_POSITION_NOT_FOUND`)                                                                                                                                                                                                                 | `ais:read`; 🔑 `ais:read`                                                                                     |
| processor | `GET`     | `/api/v2/ais/vessels/:mmsi/track?from&to&resolution=raw\|1m&simplify=` (default last 24 h; raw ≤ 7 d, 1m ≤ 90 d; `simplify` = Douglas–Peucker tolerance in m; beyond 100 000 points the newest are kept: `truncated`, `remainingTo`)                                                                                                                        | `ais:read`; 🔑 `ais:read`                                                                                     |
| processor | `GET`     | `/api/v2/ais/pairs/track?mmsi1&mmsi2&from&to&resolution=raw\|1m&simplify=` (legacy `/ais/routes/:mmsi1/:mmsi2`): both tracks with the options and limits of the vessel track (raw by default; `resolution=1m&simplify=25` keeps long encounters small)                                                                                                      | `ais:read`; 🔑 `ais:read`                                                                                     |
| processor | `GET`     | `/api/v2/ais/stats` → `{ activeVessels, messagesLastMinute, bySource, activeWindowMinutes, at }`                                                                                                                                                                                                                                                            | `ais:read`; 🔑 `ais:read`                                                                                     |
| processor | `GET`     | `/api/v2/ais/stats/series?from&to&bucket=1m\|5m\|1h` → `{ from, to, bucket, bucketMinutes, activeWindowMinutes, points: [{ at, samples, messages, activeVessels, bySource }] }`: the sampled history of `/ais/stats` (1m ≤ 24 h, default the last hour; 5m ≤ 7 d, default 24 h; 1h ≤ 90 d, default 7 d)                                                     | `ais:read`; 🔑 `ais:read`                                                                                     |
| processor | `GET`     | `/api/v2/ais/methodology` — catalog methods implemented by this repository                                                                                                                                                                                                                                                                                  | any signed-in user                                                                                            |
| both      | `GET`     | `/health/live`, `/health/ready`, `/metrics`, `/docs`, `/openapi.json` (outside the prefix, not exposed by the gateway)                                                                                                                                                                                                                                      | public                                                                                                        |

`VesselLatestDto = { mmsi, time, lat, lon, sog, cog, hdg, navstatus, predictedNavstatus, source,
vessel?: { id, name, typeCode } }`. AIS data is shared across tenants (spec §8.5): no org filter.

- **Truncation is always signalled.** `GET /ais/latest` reads `limit + 1` rows: `X-Truncated: true`
  means the least recently seen vessels were left out (raise `limit`, narrow `bbox` or `since`); the
  header is exposed to cross-origin browsers (`bootstrapService({ cors: { exposedHeaders } })` with
  `PROCESSOR_CORS` of `src/apps/processor/bootstrap.ts`). A track (also each track of a pair) with
  more than 100 000 points returns the **newest** 100 000 (it still ends at `to`) with
  `truncated: true` and `remainingTo` = the `to` of the request for the older rest; otherwise
  `remainingTo` is `null`. Simplification (`simplify`, `geo.track_simplification`) applies after
  that limit.
- **Map overview at low zoom.** `GET /ais/latest/grid` counts **every** vessel matching `bbox` and
  `since` (default 24 h) per cell of a global grid, so a map can draw dense areas as clusters where
  `GET /ais/latest` stops at `limit` (`X-Truncated`). Cells are `latStep` × `lonStep` degrees:
  `latStep = cellKm / 111.32`, `lonStep` widened by `1 / cos` of the centre latitude of `bbox` (≤ 85°),
  aligned to 0° / 0° (`floor(lon / lonStep)`, `floor(lat / latStep)`), so a cell keeps its place
  when the map pans east or west. Each non-empty cell has the mean position of its vessels, their
  `count` and one `mmsi` (the most recently seen, for a click-through); `total` counts every vessel.
  Without `cellKm` the cells are the longer side of the area over 64 (0.1 km rounded; the world:
  626.2 km). At most 10 000 cells (the fullest) are answered: `truncated: true` and
  `X-Truncated: true` beyond (raise `cellKm` or narrow `bbox`).
- **Batch lookup.** `GET /ais/latest?mmsi=525005223,525005224` (or repeated `mmsi=`) answers the
  latest position of each listed vessel (up to 100, a page of a vessel list), newest first; vessels
  never recorded are simply absent. Without `since` there is no age limit, so "last seen" works for
  vessels quiet for days; `since`, `bbox` and `limit` still filter. An MMSI that is not nine digits,
  an empty list or more than 100 MMSIs answer `400 VALIDATION_FAILED` (`field: 'mmsi'`).
- **Statistics history.** Every processor replica samples the counters of `GET /ais/stats` 5 s after
  each minute ends into `traffic_minutes` (`TrafficSampler`; the first replica's row wins, the others
  count `exists`): the positions recorded with a position time in the minute (by then) and the active
  vessels at the minute's end, per feed. A replica that starts (or whose timer fires off time) samples
  the minute that just ended only 5–15 s after its end: before the 5 s mark it waits for it, later it
  leaves that minute to the other replicas (a gap when none runs), because a later sample would count
  vessels that first reported after the minute as active at its end, and an early row would miss the
  reports still in the write buffer and block the on-time sample of the others.
  `GET /ais/stats/series` returns UTC-aligned buckets labelled with their start (`from` floored to
  the bucket): 5-minute and hourly buckets add up the positions of their minutes and report the
  active vessels of their last sampled minute; `samples` tells how many minutes were sampled, a
  bucket without any is left out (no processor ran: a gap), and the running bucket has `samples` <
  `bucketMinutes`. Active vessels of a past minute cannot be recomputed, so the history starts with
  the first processor of 0.2.0.
- **Feeds.** The pipeline runs two feeds: the `primary` upstream, which covers all of Indonesia, and
  the pushers (`pusher`). The Batam upstream (`AIS_BATAM_URL`) was removed in 0.2.2; a leftover
  variable is ignored with a startup warning. The source value `batam` stays valid for stored data:
  positions, latest states and `traffic_minutes` rows recorded from it remain readable (`source:
'batam'` in `/ais/latest`, tracks), and minutes sampled before 0.2.2 keep its traffic in the
  `messages` / `activeVessels` totals of `/ais/stats/series`, while `bySource` of `/ais/stats` and
  `/ais/stats/series` and the ingest status list `primary` and `pusher` only.
- **Rejections** (`errors[].code`, REST and socket acks): `INVALID_MESSAGE`, `MISSING_FIELD`,
  `INVALID_TYPE`, `INVALID_MMSI`, `POSITION_NOT_AVAILABLE` (lat 91 / lon 181), `OUT_OF_RANGE`,
  `INVALID_TIMESTAMP` (unparseable, or before 1970), `FUTURE_TIMESTAMP` (> 5 min ahead),
  `STALE_TIMESTAMP` (older than `INGEST_MAX_POSITION_AGE_S`, default 24 h; the message hints at epoch
  seconds sent as milliseconds). Every report is checked against the `ais.raw.received.v1` schema
  before publication, so an implausible report is listed on its own and never fails its batch.
- **Pusher API keys** are re-checked on every `ais:data` event (kit cache 60 s). A refused key
  (`401 INVALID_API_KEY`, `403 INSUFFICIENT_SCOPE`) disconnects the pusher. An **unavailable
  introspection** (auth restarting) does not: socket.io clients never reconnect after a server-side
  disconnect, so the connection stays open, events are accepted with its last verified key for
  `INGEST_SOCKET_AUTH_GRACE_S` (default 300 s), then refused as retryable
  (`error: { code: 'SERVICE_UNAVAILABLE', retryAfterMs: 5000 }`) until auth answers again. A new
  handshake during the outage gets `connect_error` with `data.code = 'SERVICE_UNAVAILABLE'` (status
  503): the client should reconnect after a delay.

**OpenAPI: two documents.** Each process serves its own document at `/openapi.json`; `pnpm openapi`
writes both to the repository root — `openapi.ingestor.json` (tag `ingest`) and
`openapi.processor.json` (tags `ais`, `methodology`) — and `pnpm openapi:check` (CI) fails when
one is stale. Clients are generated per process (the web app needs only the processor's).

## Events

| Direction | Subject                                                       | Type                                                  | Stream               | Producer / consumer                                                                               | Notes                                                                                                        |
| --------- | ------------------------------------------------------------- | ----------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| publishes | `ais.raw.v1.<source>` (`primary`, `pusher`)                   | `ais.raw.received.v1`                                 | `AIS_RAW` (24 h)     | ais-ingestor (ensures the stream: producer)                                                       | `Nats-Msg-Id = <mmsi>:<positionTime>:<source>` (2-min dedup window)                                          |
| consumes  | `ais.raw.v1.>`                                                | `ais.raw.received.v1`                                 | `AIS_RAW`            | durable **`ais-processor`** (exclusive, pin TTL 30 s)                                             | ack once the rows and their event (outbox) committed; out-of-order and duplicates handled as above           |
| publishes | `ais.position.v1.<mmsi % 16>.<mmsi>` (`subjects.aisPosition`) | `ais.position.recorded.v1`                            | `AIS_POSITION` (7 d) | ais-processor (ensures the stream: producer) through the transactional outbox (kit `OutboxRelay`) | includes `previous`, no safety fields; envelope id = `Nats-Msg-Id` = deterministic UUID v7 of `(mmsi, time)` |
| consumes  | `fleet.vessel.v1.>`                                           | `fleet.vessel.upserted.v1`, `fleet.vessel.deleted.v1` | `FLEET`              | durable **`ais-processor-fleet`**                                                                 | projection `ais.vessel_refs`                                                                                 |

Downstream durable consumers of `AIS_POSITION`: `emission-positions`, `safety-positions`,
`surveillance-positions`; notification uses ordered consumers.

## Configuration

Both processes extend the kit's base schema (spec §4) and refuse to start on invalid values,
printing every problem. Empty values mean "unset". `SERVICE_NAME` and `PORT` default per process,
so one `.env` serves both (`.env.example` lists every variable).

| Variable                                              | Process   | Default                                                            | Meaning                                                                                                                                                                                                                   |
| ----------------------------------------------------- | --------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVICE_NAME`                                        | both      | `ais-ingestor` / `ais-processor`                                   | logs, metrics, event `source`                                                                                                                                                                                             |
| `SERVICE_VERSION`                                     | both      | `package.json` version                                             |                                                                                                                                                                                                                           |
| `PORT` / `HOST`                                       | both      | `3003` / `3004`, `0.0.0.0`                                         |                                                                                                                                                                                                                           |
| `NODE_ENV`                                            | both      | `development`                                                      | `development` \| `test` \| `production`                                                                                                                                                                                   |
| `LOG_LEVEL` / `LOG_PRETTY`                            | both      | `info` / `true` in development                                     | pino                                                                                                                                                                                                                      |
| `SHUTDOWN_TIMEOUT_MS`                                 | both      | `30000`                                                            | graceful shutdown deadline                                                                                                                                                                                                |
| `NATS_URL`                                            | both      | `nats://localhost:4222`                                            | comma separated list allowed                                                                                                                                                                                              |
| `NATS_USER` / `NATS_PASSWORD`                         | both      | unset                                                              | NATS credentials (secret; or `NATS_TOKEN`, `NATS_CREDS_FILE`, `NATS_NKEY_SEED`; kit 0.3.2); production: required (warning at connect otherwise, unless `NATS_ALLOW_ANONYMOUS=true` for a bus protected otherwise)         |
| `NATS_TLS_CA_FILE`                                    | both      | unset                                                              | CA bundle of the NATS server certificate (`tls://` URLs with a private CA)                                                                                                                                                |
| `NATS_DURABLE_PREFIX`                                 | both      | empty                                                              | prefix of durable names (tests)                                                                                                                                                                                           |
| `AUTH_JWKS_URL`                                       | both      | `http://localhost:3001/.well-known/jwks.json`                      | access-token keys                                                                                                                                                                                                         |
| `AUTH_ISSUER` / `AUTH_AUDIENCE`                       | both      | `ais-its-auth` / `ais-its-api`                                     |                                                                                                                                                                                                                           |
| `AUTH_INTERNAL_URL`                                   | both      | `http://localhost:3001`                                            | API-key introspection (`ais:ingest`, `ais:read`), cached 60 s                                                                                                                                                             |
| `INTERNAL_TOKEN`                                      | both      | `dev-internal-token-change-me`                                     | `X-Internal-Token` of the introspection; ≥ 16 chars and not the default in production                                                                                                                                     |
| `CORS_ORIGINS`                                        | both      | `http://localhost:5173,http://localhost:8000`                      |                                                                                                                                                                                                                           |
| `TRUSTED_PROXIES`                                     | both      | `loopback,linklocal,uniquelocal`                                   | proxies whose `X-Forwarded-For` is trusted; **production: the gateway's address or CIDR only** (the default trusts every private network; both processes log a warning at boot while it is in effect)                     |
| `PUBLIC_BASE_URL`                                     | both      | `http://localhost:8000`                                            | (kit; not used by this repository)                                                                                                                                                                                        |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                         | both      | unset                                                              | OTLP/HTTP tracing when set                                                                                                                                                                                                |
| `AIS_PRIMARY_URL`                                     | ingestor  | unset = feed disabled                                              | primary upstream socket.io server (`http`, `https`, `ws`, `wss`)                                                                                                                                                          |
| `AIS_UPSTREAM_TOKEN`                                  | ingestor  | unset                                                              | handshake `auth.token` sent to the upstream                                                                                                                                                                               |
| `AIS_UPSTREAM_RECONNECT_MIN_MS` / `_MAX_MS`           | ingestor  | `1000` / `30000`                                                   | reconnection backoff: doubling from min to max, ±50 % jitter                                                                                                                                                              |
| `INGEST_SOCKET_RATE_PER_S`                            | ingestor  | `200`                                                              | sustained messages per second of one pusher connection                                                                                                                                                                    |
| `INGEST_SOCKET_BURST`                                 | ingestor  | `2000`                                                             | token-bucket capacity of one pusher connection                                                                                                                                                                            |
| `INGEST_MAX_PENDING_PUBLISHES`                        | ingestor  | `10000`                                                            | upstream reports awaiting their JetStream ack before new ones are dropped (backpressure)                                                                                                                                  |
| `INGEST_SOCKET_AUTH_GRACE_S`                          | ingestor  | `300`                                                              | while API-key introspection is unavailable, a connected pusher keeps sending with its last verified key this long [s]; then events are refused as retryable (`0` = at once); the socket stays open                        |
| `INGEST_MAX_POSITION_AGE_S`                           | ingestor  | `86400` (24 h)                                                     | oldest accepted position time before its reception [s] (60 s … 180 d); older → `STALE_TIMESTAMP`                                                                                                                          |
| `AIS_UTC_MODE`                                        | ingestor  | `legacy`                                                           | reading of the upstream `utc`: `legacy` = position time `timestamp − utc` s (spec §13.2 parity); `itu` = ITU-R M.1371 time stamp (UTC second of the report). Switch only once the provider confirmed it (see Methodology) |
| `DATABASE_URL`                                        | processor | (required) e.g. `postgres://ais_svc:ais_svc@localhost:5432/aisits` | role `ais_svc` from `infra/postgres/bootstrap.sql`                                                                                                                                                                        |
| `DATABASE_SCHEMA`                                     | processor | `ais`                                                              | `search_path=ais,public`                                                                                                                                                                                                  |
| `DATABASE_POOL_MAX` / `DATABASE_STATEMENT_TIMEOUT_MS` | processor | `10` / `30000`                                                     |                                                                                                                                                                                                                           |
| `DB_MIGRATE_ON_BOOT`                                  | processor | `true`                                                             | apply `migrations/` at startup (also `pnpm migrate`)                                                                                                                                                                      |
| `REDIS_URL`                                           | processor | `redis://localhost:6379`                                           | Valkey (`ais:last:<mmsi>`)                                                                                                                                                                                                |
| `AIS_DEDUP_MIN_DISTANCE_M`                            | processor | `0.1`                                                              | duplicate-movement threshold against the latest position [m]                                                                                                                                                              |
| `GEO_COASTLINE_PATH`                                  | processor | `<package>/data/coastline.geojson`                                 | coast geometry, loaded once at startup (a missing or invalid file stops the boot)                                                                                                                                         |
| `PROCESSOR_BATCH_SIZE`                                | processor | `500`                                                              | most rows per write transaction                                                                                                                                                                                           |
| `PROCESSOR_FLUSH_MS`                                  | processor | `1000`                                                             | longest a row waits for its transaction [ms]                                                                                                                                                                              |
| `AIS_STATE_CACHE_SIZE`                                | processor | `100000`                                                           | vessels cached in memory in front of Valkey                                                                                                                                                                               |
| `AIS_STATE_TTL_DAYS`                                  | processor | `30`                                                               | lifetime of `ais:last:<mmsi>` after the last recorded position                                                                                                                                                            |
| `OUTBOX_POLL_INTERVAL_MS`                             | processor | `200`                                                              | idle polling interval of the outbox relay [ms]; a committed batch with recorded positions wakes it at once                                                                                                                |
| `OUTBOX_BATCH_SIZE`                                   | processor | `500`                                                              | due outbox rows claimed per relay pass (`FOR UPDATE SKIP LOCKED`)                                                                                                                                                         |
| `OUTBOX_PUBLISH_CONCURRENCY`                          | processor | `64`                                                               | vessels whose events are published at once per pass (each vessel in order)                                                                                                                                                |
| `OUTBOX_RETRY_BASE_MS` / `_MAX_MS`                    | processor | `1000` / `30000`                                                   | backoff of a vessel whose event failed to publish: doubling from base to max, equal jitter; only that vessel waits                                                                                                        |
| `OUTBOX_RETENTION_MINUTES`                            | processor | `10`                                                               | published outbox rows are deleted after this long (the events stay in `AIS_POSITION` for 7 days)                                                                                                                          |

## Local development

Requirements: Node.js 24 (`.nvmrc`), pnpm 10 (`corepack enable`), Docker. `@darmawanweb/*` come
from GitHub Packages: map the scope once in `~/.npmrc` (never in this repository).

```bash
pnpm install
cp .env.example .env
pnpm --dir <central repo> infra:up   # postgres (bootstrap.sql: role ais_svc, schema ais), nats, valkey, …
pnpm dev:processor                   # :3004, migrates on boot (or: pnpm build && pnpm migrate)
pnpm dev:ingestor                    # :3003 (second terminal); set AIS_PRIMARY_URL to use the upstream
pnpm build && pnpm start:processor   # production build (start:ingestor likewise)
```

Push a report (API key with `ais:ingest` from `pnpm seed:demo` of the auth service):

```bash
curl -s -X POST localhost:3003/api/v2/ingest/ais -H "x-api-key: $AIS_INGEST_KEY" \
  -H 'content-type: application/json' \
  -d '{"message":{"data":{"valid":true,"aistype":1,"mmsi":"525005141","navstatus":0,"lat":-8.7477,"lon":116.0573,"sog":0.1,"cog":0,"hdg":511,"utc":0},"port":"COM3"},"timestamp":"2026-11-21T10:00:00Z"}'
# {"accepted":1,"rejected":0,"errors":[]}
curl -s 'localhost:3004/api/v2/ais/latest?bbox=95,-11,141,6' -H "x-api-key: $AIS_READ_KEY"
```

A socket.io pusher:

```js
import { io } from 'socket.io-client';
const socket = io('http://localhost:3003', {
  path: '/api/v2/ingest/socket',
  transports: ['websocket'],
  auth: { apiKey: process.env.AIS_INGEST_KEY },
});
const ack = await socket.emitWithAck('ais:data', [
  timestampedAisMessage /* , … ≤ 1000 */,
]);
// { accepted, rejected, errors: [{ index, code, field, message }], error?: { code: 'RATE_LIMITED', retryAfterMs } }
```

Swagger UI: `http://localhost:3003/docs` and `http://localhost:3004/docs`.

## Testing

```bash
pnpm test        # unit: src/**/*.spec.ts (712 tests: normalization, golden parity, dedup/out-of-order, batch resolution, vessel state reset, writer, codecs, pusher auth, query DTOs, stats series, sampler timing, …)
pnpm test:int    # integration: test/*.int.test.ts against TimescaleDB/PostGIS, NATS and Valkey containers
```

| File                                      | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/ingestor-rest.int.test.ts`          | `POST /ingest/ais` with fake API-key introspection (scopes, users, mixed batches, implausible position times listed per message, `Nats-Msg-Id`, re-sent batches, > 1000), status, metrics, readiness                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `test/ingestor-socket.int.test.ts`        | upstream clients against local socket.io servers (token, both feeds, invalid reports, reconnect after server disconnect and restart, waiting for the client's `connect` rather than the engine.io handshake, which a slow server auth separates), pusher handshake refusals, `ais:data` acks, token bucket                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `test/pipeline.int.test.ts`               | migrations (0001–0005) and Timescale policies, the per-key outbox relay after `0004`, re-running the no-transaction migration 0002 after a partial apply, raw → `positions` / `vessel_latest` / Valkey / `ais.position.recorded.v1` with `previous`, duplicate movement, out-of-order, coast-distance and navstatus parity end to end, **no event lost when `AIS_POSITION` refuses the publish** (outbox, new vessel without Valkey state), a second replica superseding the cached state (revalidation, stale decisions resolved under lock, monotonic Valkey save), idempotent replay, Valkey → database fallback, FLEET projection (exhaustive switch over the two fleet events)                                                                 |
| `test/query-api.int.test.ts`              | permissions (users, `ais:read` keys), latest with `bbox`/`since`/`limit` and `X-Truncated` (exposed to CORS through `PROCESSOR_CORS`), the batch lookup `?mmsi=` (age-independent, unknown vessels omitted, repeated parameters, `isMmsi` / `arrayMaxSize` errors), the grid of `/ais/latest/grid` (default cell size from the area, shared cells with their mean position and newest MMSI, bbox, 400s), vessel latest, 404 and `@MmsiParam` field errors, raw / 1m / simplified tracks, newest points kept under a limit, range limits, pairs (raw, `resolution=1m`, `simplify`, range limit per resolution), stats, the stats series (sampled minutes, duplicate samples ignored, 5-minute buckets, defaults, limits), methodology, OpenAPI paths |
| `test/exclusive-consumer.int.test.ts`     | the exclusive `ais-processor` consumer with the kit's 30 s TTL: the next report after **75 s idle** is recorded at once (66 ms; kit 0.2 with a 30 s TTL stalled it ~40 s), a start puts the shared durable back to 30 s after a 0.1.0 start set 90 s (rolling update), and a graceful stop hands over to a standby at once (61 ms; the kit releases the pin, without it ~30 s), which activates (`aisits_events_consumer_activations_total`) and drops its cached states before its first report                                                                                                                                                                                                                                                    |
| `test/exclusive-contact-loss.int.test.ts` | kit 0.3.1 (K1): the active processor reaches NATS through a TCP proxy whose link is **held** (no FIN/RST): it gives its pin up after ~15 s (`pinContactTimeoutMs(30 000)`, `aisits_events_consumer_deactivations_total{reason="contact_lost"} 1`), the standby records the reports once the server moved the pin (TTL), and after the link is back the cut-off instance stays a standby: every report recorded exactly once (`aisits_ais_messages_total{outcome="recorded"}` per instance)                                                                                                                                                                                                                                                          |
| `test/latest-performance.int.test.ts`     | `GET /ais/latest` over HTTP with **10 000 vessels**: p95 < 200 ms (runs on the shared 4-CPU build VM: p50 58–97 ms, **p95 78–170 ms** for all 10 000 vessels (2.1 MB), last run p50 67.2 / p95 91.3 ms; bbox and `since` queries p95 17–110 ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `test/outbox-upgrade.int.test.ts`         | migration `0004` on a 0.1.0 database (0001–0003) that still holds outbox rows: published rows dropped, pending rows numbered in their 0.2 order, new rows continue the `seq`; then the kit relay with the processor's `OUTBOX_*` options in `per-key` mode: a vessel whose publish fails backs off alone (`attempts`, `last_error`, `next_attempt_at`) while the other vessel's events are published, then resumes in order                                                                                                                                                                                                                                                                                                                         |

Golden values (`src/shared/domain/__fixtures__/legacy-goldens.json`: 65 coast distances, 420
predictions, 9 haversine distances) come from running the **original legacy functions** once
(`pnpm data:goldens <be-legacy>`, turf 7.2.0 as in the legacy lockfile); the coast distance matches
them bit for bit. The integration tests share one set of containers (`test/support/global-setup.ts`,
`TESTCONTAINERS_RYUK_DISABLED=true`), reset the schema `ais` and purge `AIS_RAW`/`AIS_POSITION` per file.

## Operations

- **Image**: `ghcr.io/darmawanweb/ais-its-pipeline`, built once, default command = processor.
  Ingestor: same image, command `node dist/apps/ingestor/main.js` (compose
  `command: ["node", "dist/apps/ingestor/main.js"]`). `HEALTHCHECK` probes `/health/live` on
  `PORT`, else 3004 then 3003. Build on the VM:
  `DOCKER_BUILDKIT=1 docker build --network host --secret id=npmrc,src=$HOME/.npmrc --secret id=ca,src=/path/to/ca-bundle.crt -t ais-its-pipeline .`
- **Health**: `/health/live` (process up); `/health/ready` — ingestor: `nats`; processor:
  `database`, `nats`, `redis`. Readiness turns `503` on shutdown and when a consumer stalls.
- **Scaling**: ingestors scale horizontally (duplicates across replicas are dropped by
  `Nats-Msg-Id`); each ingestor connects to the upstream, so run one per upstream account or
  disable the feed per replica by leaving `AIS_PRIMARY_URL` empty. The processor consumer is exclusive (one active
  replica, hot standbys; needs NATS ≥ 2.11): a graceful stop hands over at once (rolling updates of
  several replicas are fine), a crashed active replica is replaced after its 30 s pin TTL lapses; the
  query API scales with replicas. Every replica runs the outbox relay (per-key: rows are claimed with
  `FOR UPDATE SKIP LOCKED`, each vessel's events stay in order) and the traffic sampler (one row per
  minute and feed, the first replica wins).
- **NATS**: the kit warns at connect when the server's `max_payload` is below 4 MiB; set
  `max_payload: 4MB` on the Helm/external NATS (position events are a few hundred bytes, but the
  platform default applies to every service).
- **Upgrading from 0.1.0**: the boot applies `0004_outbox_per_key.sql` (it locks `outbox` until it
  commits; published rows are deleted first, so it rewrites only the pending ones) and
  `0005_traffic_minutes.sql`. A 0.1.0 processor still running during a rolling update keeps relaying
  in serial mode and never publishes at the same time as a 0.2.0 one (exclusive versus shared
  advisory lock). Both versions release the pin on a graceful stop (0.1.0 through its
  `ExclusiveConsumerHandover`, 0.2.0 through the kit), so the standby takes over at once. The pin
  TTL belongs to the shared durable `ais-processor`: the first 0.2.0 processor to start lowers it
  from 90 s to 30 s in place for every instance (log `Consumer updated (priority)`), and a 0.1.0
  processor starting again (a rollback) raises it back to 90 s; a crashed active instance of either
  version is replaced once the TTL in effect lapses.
- **Upgrading from 0.2.0** (kit 0.3.1): no migration; 0.2.0 and 0.2.1 processors share the durable
  during a rolling update. Only 0.2.1 instances give the pin up when cut off from NATS or paused
  (above); a 0.2.0 instance cut off keeps processing on stale state until it reconnects, as before.
  The new route `GET /ais/latest/grid` answers `404` on 0.2.0 replicas until the rollout ends.
- **Metrics** (`/metrics`, prefix `aisits_`), besides the kit's HTTP/event metrics:

  | Metric                                                                                         | Process   | Labels / meaning                                                                                                                                                                                                                            |
  | ---------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `aisits_ais_messages_total`                                                                    | ingestor  | `source`, `outcome` = `published`, `duplicate`, `rejected`, `failed`, `dropped`, `rate_limited`                                                                                                                                             |
  | `aisits_ais_messages_total`                                                                    | processor | `source`, `outcome` = `recorded`, `stationary`, `duplicate`, `conflict`, `out_of_order`, `rejected`, `failed`                                                                                                                               |
  | `aisits_ais_ingest_lag_seconds`                                                                | processor | histogram: position time → rows and event committed (the outbox relay publishes right after)                                                                                                                                                |
  | `aisits_ais_rejections_total`                                                                  | ingestor  | `source`, `code` (validation reason)                                                                                                                                                                                                        |
  | `aisits_ais_upstream_connected`                                                                | ingestor  | `source`: 1 while connected                                                                                                                                                                                                                 |
  | `aisits_ais_upstream_reconnects_total`                                                         | ingestor  | `source`                                                                                                                                                                                                                                    |
  | `aisits_ais_pusher_connections`                                                                | ingestor  | open socket.io pusher connections                                                                                                                                                                                                           |
  | `aisits_ais_publish_pending`                                                                   | ingestor  | upstream reports awaiting their JetStream ack                                                                                                                                                                                               |
  | `aisits_ais_write_batch_rows`, `aisits_ais_write_batch_duration_seconds`                       | processor | rows and duration per write transaction                                                                                                                                                                                                     |
  | `aisits_ais_state_loads_total`                                                                 | processor | `origin` = `valkey`, `database`, `none` (in-memory cache misses)                                                                                                                                                                            |
  | `aisits_ais_state_revalidations_total`                                                         | processor | `result` = `current`, `stale` (cached state superseded by another replica)                                                                                                                                                                  |
  | `aisits_ais_state_stale_decisions_total`                                                       | processor | reports decided on a stale state and corrected under lock by the write transaction                                                                                                                                                          |
  | `aisits_ais_state_errors_total`                                                                | processor | `operation` = `load`, `revalidate`, `save`: failed Valkey calls (the database takes over)                                                                                                                                                   |
  | `aisits_outbox_relayed_total`, `aisits_outbox_pending`, `aisits_outbox_oldest_pending_seconds` | processor | kit outbox relay: `type`, `outcome` = `published`, `failed` (retried), `rejected` (invalid payload); events waiting and the age of the oldest                                                                                               |
  | `aisits_outbox_retrying_rows`, `aisits_outbox_failed_rows`                                     | processor | kit outbox relay: pending rows that failed at least once (their vessels wait for `next_attempt_at`), parked rows (`failed_at`)                                                                                                              |
  | `aisits_events_consumer_activations_total`                                                     | processor | kit: `consumer` — this instance became the active `ais-processor` (cached vessel states dropped)                                                                                                                                            |
  | `aisits_events_consumer_deactivations_total`                                                   | processor | kit 0.3.1: `consumer`, `reason` — ends of active periods: `unpinned` (takeover), `stopped` (rolling update), `contact_lost` (cut off from NATS for 15 s), `paused` (the process did not run for 15 s); alert on `contact_lost` and `paused` |
  | `aisits_events_consumed_total{outcome="returned"}`                                             | processor | kit 0.3.1: raw reports handed back because this instance was not the confirmed active one (after a pause); not failures                                                                                                                     |
  | `aisits_ais_stats_samples_total`                                                               | processor | `outcome` = `recorded`, `exists` (another replica sampled the minute first), `failed` (a gap in `/ais/stats/series`)                                                                                                                        |
  | `aisits_ais_utc_second_lag_seconds`                                                            | ingestor  | `source`: `(second(timestamp) − utc) mod 60` — gathers at 0–2 s when `utc` is the ITU time stamp                                                                                                                                            |
  | `aisits_ais_pusher_auth_unavailable_total`                                                     | ingestor  | `result` = `grace` (accepted with the last verified key), `refused` (retryable) during auth outages                                                                                                                                         |

- **Troubleshooting**
  - _No positions recorded_: `GET /api/v2/ingest/status` (super_admin) shows each feed's state,
    `lastError` and per-minute rates; `aisits_ais_rejections_total{code}` tells why reports are
    rejected (e.g. `FUTURE_TIMESTAMP` for an upstream clock ahead by > 5 min, `INVALID_MMSI`).
  - _Upstream connected but nothing published_: `aisits_ais_messages_total{outcome="dropped"}`
    grows when NATS does not acknowledge (`aisits_ais_publish_pending` at its maximum).
  - _Processor lag_: `aisits_ais_ingest_lag_seconds`, the `ais-processor` consumer's pending count
    (`nats consumer info AIS_RAW ais-processor`) and `aisits_ais_write_batch_duration_seconds`;
    a standby replica takes over when the active one stops pulling.
  - _Many `stationary` outcomes_: expected for vessels at anchor (the legacy duplicate filter).
  - _Many `out_of_order` outcomes for moving vessels_: check `aisits_ais_utc_second_lag_seconds`.
    Values gathered at 0–2 s mean `utc` is the ITU-R M.1371 time stamp, so the legacy reading
    collapses each minute's reports onto its first second; switch the ingestors to
    `AIS_UTC_MODE=itu` once the provider confirms it.
  - _Positions recorded but downstream sees no events_: `aisits_outbox_pending`,
    `aisits_outbox_retrying_rows` and `aisits_outbox_oldest_pending_seconds` grow while NATS refuses
    publishes (`aisits_outbox_relayed_total{outcome="failed"}`, log `Publishing N outbox row(s)
failed, their entity keys wait for a retry`); only the affected vessels wait (`next_attempt_at`,
    backoff ≤ `OUTBOX_RETRY_MAX_MS`), each in order. Parked rows (`failed_at` set,
    `aisits_outbox_failed_rows`) carry an invalid payload and are never retried.
  - _Boot fails with `OutboxConfigError: Outbox table outbox lacks the seq and next_attempt_at
columns of mode 'per-key'`_: `0004` was not applied (`DB_MIGRATE_ON_BOOT=false`): run
    `pnpm migrate` first. The processor does not fall back to the serial relay of kit 0.2.
  - _Gaps in `GET /ais/stats/series`_: no processor ran in those minutes, or sampling failed
    (`aisits_ais_stats_samples_total{outcome="failed"}`, log `Sampling the traffic of the last minute
failed`); past minutes cannot be re-sampled.
  - _Processing stalls after the active replica crashed_: the standby takes over once the 30 s pin
    TTL lapses (`ais-processor is active (pin …): dropped N cached vessel state(s)` in its log).
  - _`No contact with the NATS server … deactivating` on the active replica_: its link to NATS is
    broken without the connection closing (a stalled proxy or route); it stopped processing after
    15 s and the standby takes over after the TTL
    (`aisits_events_consumer_deactivations_total{reason="contact_lost"}`). It reconnects as a
    standby on its own; fix the network. `This process did not run for … ms` (`reason="paused"`)
    means the process was stopped or its event loop blocked for longer than 15 s (CPU starvation,
    a debugger): the reports it held are handed back (`aisits_events_consumed_total{outcome="returned"}`).
  - _`STALE_TIMESTAMP` rejections_: the feed sends old positions or epoch seconds instead of
    milliseconds; raise `INGEST_MAX_POSITION_AGE_S` only for deliberate backfills.
  - _Pushers refused with `SERVICE_UNAVAILABLE`_: the auth service's introspection is down for longer
    than `INGEST_SOCKET_AUTH_GRACE_S` (`aisits_ais_pusher_auth_unavailable_total`).
  - _Boot fails with `CoastlineFormatError` or ENOENT_: `GEO_COASTLINE_PATH` must point to a GeoJSON
    FeatureCollection of (Multi)Polygons.
  - _Messages in `dlq.AIS_RAW.ais-processor`_: a report failed 10 times (database or Valkey down);
    fix the cause and republish them.

- **Known limitations** (accepted, by design or legacy parity)
  - Upstream reports are fire-and-forget: while NATS is down they are counted `failed`/`dropped`
    (bounded by `INGEST_MAX_PENDING_PUBLISHES`) and lost — the upstreams are live streams without
    replay. REST and socket pushers get `503` or an error ack and can retry (duplicates are dropped).
  - A revoked API key keeps working for up to 60 s (the kit's introspection cache, spec §8.6).
  - A vessel whose reported position stays within `AIS_DEDUP_MIN_DISTANCE_M` (0.1 m, below the AIS
    position resolution of 1/10 000 min ≈ 0.19 m) produces no new rows or events (legacy filter,
    spec §15.1), so `/ais/stats` `activeVessels` (latest within 10 min) misses vessels reporting a
    bit-identical position.
  - When two feeds report the same vessel at the same time and position, the first feed's `source`
    is stored (the second is a `duplicate`; primary key `(mmsi, time)`).
  - The `utc` reading (`AIS_UTC_MODE`) is a deployment decision until the provider confirms it;
    under the wrong reading reports become `out_of_order` (see Troubleshooting).
  - `GET /ais/stats/series` starts with the first 0.2.0 processor and has gaps where no processor
    ran (a lone processor starting more than 15 s into a minute also leaves the minute before); its
    `messages` are the positions recorded by the time a minute was sampled (5 s after it ended, up to
    15 s for a starting replica), like `messagesLastMinute` of the live `/ais/stats`, so reports
    arriving later (feed delays, backfills) are not counted there (they are in `positions_1m`), and
    its `activeVessels` include vessels that first reported in those seconds after the minute.
  - `/ais/latest` p95 for 10 000 vessels varies with load on the shared build VM (78–170 ms
    measured, bound < 200 ms); most of the time is node-pg transferring and parsing ~130 000 values
    (database execution ≈ 4 ms).

## Legacy parity notes

| Legacy (be-legacy)                                                                                                 | v2                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/ws.ts`, `ws-batam.ts`: socket.io clients, `auth.token`, websocket transport, `messageFromServer`           | same protocol and payload (`TimestampedAisMessage`); reconnection with backoff, per-feed status and metrics. Only the primary feed is run: it covers all of Indonesia, so the Batam client (`ws-batam.ts`, `source: 'batam'`, legacy `isBatam`) was dropped in 0.2.2; stored `batam` rows stay readable                                                                 |
| `config/ws-server.ts`: `ais:data` without authentication                                                           | API key with `ais:ingest` in the handshake (spec §15.6), batches ≤ 1000, acknowledgements, per-connection rate limit                                                                                                                                                                                                                                                    |
| `createOrUpdateAis`: drop on missing `mmsi/navstatus/lat/lon/sog/cog/hdg`; time = `timestamp − utc` (`setSeconds`) | identical rules and arithmetic by default (`legacyPositionTime`, `AIS_UTC_MODE=legacy`); opt-in ITU-R M.1371 reading (`AIS_UTC_MODE=itu`); additionally rejects lat 91 / lon 181, out-of-range values, MMSIs without 9 digits (spec §13.2), position times > 5 min in the future, before 1970 or older than `INGEST_MAX_POSITION_AGE_S` (24 h, the legacy track window) |
| duplicate filter: < 0.1 m from the **oldest** stored position (bug)                                                | < `AIS_DEDUP_MIN_DISTANCE_M` from the **latest** position (spec §15.1)                                                                                                                                                                                                                                                                                                  |
| `calculatePredictedNavStatus(current, positions[0], minDistance)`; new vessel = current twice                      | exact port incl. the first-report rule, no 360° wrap, HDG 511; golden-tested on 420 legacy cases                                                                                                                                                                                                                                                                        |
| `findNearestCoastDistance('data/indonesia.json', …)` read the file per message                                     | same geometry (`data/coastline.geojson`, coordinates unchanged), loaded once, flatbush-indexed, bit-identical distances (65 goldens); no geometry → `null` instead of `Infinity`                                                                                                                                                                                        |
| positions kept 24 h inside the vessel document, newest first; an older report dropped the newer positions          | `ais.positions` hypertable (180 d raw, 5 y 1-minute aggregate); out-of-order reports are kept and never become "latest" (stored latest position authoritative under lock)                                                                                                                                                                                               |
| `GET /ais` (24 h), `GET /ais/:mmsi`, `GET /ais/routes/:mmsi1/:mmsi2?startTime&endTime`                             | `GET /ais/latest` (default since 24 h), `GET /ais/vessels/:mmsi/latest` + `/track`, `GET /ais/pairs/track?mmsi1&mmsi2&from&to`                                                                                                                                                                                                                                          |
| EWS (`checkShipStatus`), CII and transhipment triggered inside the AIS handler                                     | moved to the safety, emission and surveillance services, fed by `ais.position.recorded.v1`                                                                                                                                                                                                                                                                              |

## Methodology & references

Methods of the catalog (`docs/references/methods.json`, shipped as
`@darmawanweb/ais-its-contracts/references`) implemented here — also served by
`GET /api/v2/ais/methodology`. Implementing functions carry `@method <id>` TSDoc; thesis values
without an external source are marked `// SOURCE: thesis — needs citation`.

| Method id                                                                        | Where                                                                                                                                                                                    | Sources                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`data.ais_ingest_rules`](../../docs/METHODOLOGY.md#data.ais_ingest_rules)       | `normalize.ts` (`normalizeAisMessage`, `legacyPositionTime`), `movement.ts` (`classifyMovement`), `resolve-batch.ts` (`resolveBatch`: latest-position and out-of-order rules under lock) | [ITU-R M.1371-5](https://www.itu.int/rec/R-REC-M.1371-5-201402-I), [AIVDM/AIVDO (gpsd)](https://gpsd.gitlab.io/gpsd/AIVDM.html), spec §13.2/§15.1, legacy `ais.service.ts`; thresholds need citation                                |
| [`data.ais_position_time`](../../docs/METHODOLOGY.md#data.ais_position_time)     | `normalize.ts` (`ituPositionTime` of `AIS_UTC_MODE=itu`, the plausibility window of `positionTimeOf`, the diagnostic `utcSecondLag`)                                                     | [ITU-R M.1371-5](https://www.itu.int/rec/R-REC-M.1371-5-201402-I) (time stamp), [AIVDM/AIVDO (gpsd)](https://gpsd.gitlab.io/gpsd/AIVDM.html); 5 s tolerance and the window are design defaults without an external threshold source |
| [`navstatus.ais_codes`](../../docs/METHODOLOGY.md#navstatus.ais_codes)           | `normalize.ts` (navstatus 0..15, HDG 511, SOG 102.3, COG 360)                                                                                                                            | [ITU-R M.1371-5](https://www.itu.int/rec/R-REC-M.1371-5-201402-I), [IMO A.1106(29)](<https://wwwcdn.imo.org/localresources/en/OurWork/Safety/Documents/AIS/Resolution%20A.1106(29).pdf>)                                            |
| [`navstatus.prediction`](../../docs/METHODOLOGY.md#navstatus.prediction)         | `navstatus.ts` (`calculatePredictedNavStatus`, `predictNavStatus`)                                                                                                                       | legacy `predict-navstatus.service.ts`; context: [Harati-Mokhtari et al. 2007](https://doi.org/10.1017/S0373463307004298), [Pallotta et al. 2013 (TREAD)](https://doi.org/10.3390/e15062218); 0.4 kn / 10° / 210 m need citation     |
| [`geo.coast_distance`](../../docs/METHODOLOGY.md#geo.coast_distance)             | `coastline.ts` (`CoastlineGeometry.distanceM`)                                                                                                                                           | [turf 7.2.0](https://github.com/Turfjs/turf/tree/v7.2.0) `nearestPointOnLine` + `distance` (R = 6 371 008.8 m), [flatbush](https://github.com/mourner/flatbush), legacy `calculate-ews.ts`                                          |
| [`data.indonesia_coastline`](../../docs/METHODOLOGY.md#data.indonesia_coastline) | `data/coastline.geojson`, `CoastlineGeometry.fromGeoJson`                                                                                                                                | legacy `data/indonesia.json` (simplified Jawa Timur province polygon, mapshaper export); origin and licence need citation                                                                                                           |
| [`geo.haversine_distance`](../../docs/METHODOLOGY.md#geo.haversine_distance)     | duplicate filter (contracts `legacyHaversineDistance`, R = 3438 nm)                                                                                                                      | [Sinnott 1984 (via Movable Type)](https://movable-type.co.uk/scripts/latlong.html), legacy `speed-calculation.ts`                                                                                                                   |
| [`geo.track_simplification`](../../docs/METHODOLOGY.md#geo.track_simplification) | `simplify.ts` (`simplifyTrack`, `GET …/track?simplify=` and `GET …/pairs/track?simplify=`)                                                                                               | [Douglas & Peucker 1973](https://doi.org/10.3138/FM57-6770-U75U-7727), [Ramer 1972](<https://doi.org/10.1016/S0146-664X(72)80017-0>)                                                                                                |

**The `utc` field.** Its meaning at the provider is unconfirmed (spec §13.2,
[`data.ais_ingest_rules`](../../docs/METHODOLOGY.md#data.ais_ingest_rules),
[`data.ais_position_time`](../../docs/METHODOLOGY.md#data.ais_position_time)). The default keeps the
legacy rule `timestamp − utc` s (parity). If `utc` is the ITU-R M.1371 time stamp (the UTC second,
0–59, at which the report was generated; 60–63 are status codes), that rule collapses a vessel's
reports onto the first second of each minute: with 10 s reports about half of them become
`out_of_order` (no event, never latest; unit-tested). `AIS_UTC_MODE=itu` applies the
reconstruction the methodology proposes instead: the latest whole second ≤ timestamp + 5 s
(receiver clock tolerance) whose UTC second equals `utc`, and the timestamp itself for 60–63. The
evidence is mixed. The upstream payload looks like a ggencoder `AisDecode` output (`valid`,
`aistype`, `mmsi` as a string), which suggests the ITU field. But the 35 legacy stored positions in
`be-legacy/docs/postman` (`timestamp − utc`) spread over the whole minute, none in its first 5 s,
which fits `utc` = 0/60 or an offset better. Hence the configurable reading plus the
`aisits_ais_utc_second_lag_seconds` diagnostic for deciding from production data. The position-time
window (`STALE_TIMESTAMP`, 24 h default; nothing before 1970) and the ITU reading are platform rules
without an external threshold source.

## Repository

[CHANGELOG](CHANGELOG.md) (Keep a Changelog, starts at 0.1.0) · conventional commits (commitlint,
Husky) · CI: format, lint, typecheck, unit + integration tests, build, OpenAPI freshness, image
(push on `main`) · release: tag `v<package.json version>` → versioned image.

## License

Private License ([LICENSE](LICENSE)); `package.json` declares `UNLICENSED`. Use and modification
are restricted to authorized users only.
