# Alibaba Operations API on PostgreSQL

This process is the PostgreSQL deployment of the existing Alibaba operations
workflow. It is separate from the website content API in `server.js`; it does
not import content, change the restaurant frontend, or migrate SQLite data.

Render deploys `render-alibaba.yaml` from the `alibaba-backend` branch. The
service runs `node postgres-server.js` from `api/`, using the internal
`DATABASE_URL` supplied by `alibaba-db`. Its database disallows external IPs.
Only the exact origins in `WEB_ORIGIN` are allowed for browser requests. The
initial list contains only the approved Alibaba Orders beta URL; add the
Restaurant and Delivery URLs after they are confirmed.

The first startup applies `postgres/001_operations.sql` in a transaction under
an advisory lock. `schema_migrations` records the version, so restarts do not
reset data. Database tables are private to the new instance. There is no data
import, catalog seed, payment provider, or browser account-registration route.

Passwords use bcrypt with cost 12; session tokens are random and only their
SHA-256 hashes are stored. Sessions expire after eight hours. Login and API
routes are rate-limited. Routes apply role checks; customers can read only
their own orders and drivers only assigned deliveries. Every request is
validated by Zod. Prices and totals are calculated on the server and saved as
integer SEK ore snapshots. Create requests require an account-scoped
`Idempotency-Key`. Payment state starts `pending`; no public payment-confirm
endpoint exists.

## Verification

`npm test` runs the existing SQLite regression suite. Set `TEST_DATABASE_URL`
to an authorized **test** PostgreSQL database to also run the PostgreSQL
integration test. That test creates a random temporary schema, performs a
complete delivery lifecycle, closes and reopens its connection to verify
persistence, then drops only that test schema. Do not point it at a database
where schema creation or deletion is prohibited. It never uses live customer
records. The production database should be verified through its internal
service connection and `/api/health`, not by enabling public DB access.

## Operations

`GET /api/health` checks the database. The API routes and state model are
listed in `README.md`. Provision accounts and catalog only through trusted
server-side administration; no defaults are created by startup. Before live
frontend integration, add approved account provisioning, a secure browser
session strategy, catalog synchronization, payment authorization and refunds,
delivery assignment policy, and data retention rules.

Paid Render Postgres provides point-in-time recovery. Schedule separate
encrypted logical exports for longer retention, restrict access to backups,
and test a restore into a fresh isolated database before storing real data.
Document recovery objectives, ownership and monitoring. No backup export job
or alert destination is configured by this initial deployment.
