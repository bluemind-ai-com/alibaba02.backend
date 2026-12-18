# Ali Baba Content API

Node 24 (Node 22.13+ also supported), SQLite, and local image storage. The admin
interface and public website use the same API. Drafts and publication are stored
separately. No restaurant products, prices, or offers are seeded automatically.

## Local Development

Run `npm ci` and `npm start` in this directory. The default API listens at
`http://127.0.0.1:4010`. Start the frontend with `npm run dev` in `alibaba01`;
its `/api` and `/media` paths proxy to this API.

Open `http://127.0.0.1:5173/admin`. On the first run, read the local `.data/setup-token`
file and enter it in the first-owner setup form. Choose the owner's email and a
password of at least 12 characters. The setup route is disabled permanently once
an account exists. No shared or default password is installed. Other accounts
are created by an owner inside the admin interface. Editors may save and preview;
only owners may publish and manage accounts. Disabling an account revokes its sessions.

## Persistence

`DATA_DIR` contains `content.sqlite`, SQLite WAL files and `uploads/`. Preserve the
entire directory. Do not copy a running SQLite database as an ordinary file; use
SQLite's online backup or `VACUUM INTO` for a consistent database export. Uploaded
files must be included in the recovery procedure. A Render disk snapshot is not
a substitute for a tested database backup. This initial implementation does not
configure independent off-site backups.

Only public published content is returned by `/api/content`. Private draft images
require a valid admin session. Images referenced by the published visible content
are public. Uploads accept static JPEG, PNG or WebP up to 8 MB and 24 megapixels;
they are validated, oriented, resized to at most 1600px and re-encoded as WebP.
The original EXIF data is discarded.

## Production Deployment

`../render.yaml` describes the proposed single-instance service in Frankfurt:
0.5 CPU / 512 MB plus a 1 GB persistent disk. Creation requires the owner's approval
of recurring costs. No paid resource is created by merely committing the file.

1. Deploy this repository's `main` branch on Render within the confirmed workspace.
2. Set `NODE_ENV=production`, `NODE_VERSION=24`, `DATA_DIR=/var/data/alibaba`, and
   mount the paid persistent disk at `/var/data`. Set `WEB_ORIGIN` to the exact
   frontend HTTPS origins. The API fails startup if production persistence or
   HTTPS origin configuration is missing.
3. Generate `ADMIN_SETUP_TOKEN` as a secret in Render; never commit or log it.
4. Put same-origin Vercel rewrites for `/api/:path*` and `/media/:path*` ahead of
   the SPA rewrite, pointing at the actual newly created Render service URL.
   Keep the admin and public website on the same origin so secure HttpOnly
   SameSite=Strict cookies and protected draft previews work.
5. Build the production frontend without the demo-menu flag. Open `/admin` to
   create the owner's account using the secret setup token. Do not publish the
   token, credentials, database or uploaded content to GitHub.
6. Verify `/api/health`, login, an image upload, private draft preview and public
   publish on the deployed frontend. Verify persistence after a service restart.

Disk-backed Render services run one instance and briefly stop during deployment.
Scale beyond this setup by migrating to a managed database and object storage.

## Password Recovery

`POST /api/admin/forgot-password` accepts an authorized account's email without
revealing whether an address exists. `POST /api/admin/reset-password` accepts a
single-use token and a new password of 12-128 characters. Only the token hash is
stored; tokens expire after 20 minutes. Resetting revokes all existing sessions
and outstanding reset links. Disabled accounts cannot recover access this way.

Email delivery is disabled until configured. The optional Resend adapter needs
`RESEND_API_KEY`, a verified sender in `MAIL_FROM`, and `ADMIN_ORIGIN` set to the
exact standalone admin origin (also included in `WEB_ORIGIN`). These values must
be configured securely on the server, not in `VITE_*` variables or source code.
No provider account, sender or delivery credentials have been provisioned.
The API returns 503 when delivery is unconfigured; tests inject a capture-only
mailer and do not send real messages. Delivery failures are audited without
recording email contents or reset secrets.

The current Render proposal is not approved for creation. The owner requested a
free alternative. Migrating to Supabase requires a connected account and actual
database/storage/auth integration; this API does not silently fall back to
browser storage or disposable server storage in production.

## Tests

`npm test` exercises setup, authentication, cookies, CSRF, server-side roles,
revocation, draft isolation, concurrent edits, publishing, persistence, uploads,
offer windows and content validation. Tests use isolated temporary databases.

## Restaurant Operations Foundation (Local Only)

The existing Express API now also owns `/api/v1` and operational tables in the
same SQLite database file. This is a foundation for Alibaba Restaurant, Orders,
and Delivery, not a connected live workflow. No production data is migrated or
seeded, and the three frontends do not call these endpoints yet.

Tables prefixed `operational_`, plus `customer_profiles`, `employee_profiles`,
and `product_categories`, cover accounts, staff roles, customers, catalog,
orders and item price snapshots, status history, payment status, deliveries,
and metadata-only audit events. Payment records have no card-data columns.
Foreign keys, checks, indexes, SQLite WAL, and a persistent `DATA_DIR` are used.
The current website's published menu remains separate until an explicit catalog
sync and ownership policy is designed; do not assume the two are synchronized.

`POST /api/v1/auth/login` issues an eight-hour bearer token. Only its SHA-256
hash is stored. `POST /api/v1/auth/logout` revokes it; `GET /api/v1/auth/me`
checks active accounts. Accounts are provisioned only through the trusted
server-side `provisionOperationalAccount` function. There is no public signup,
default account, or live frontend login integration. Clients must never store
real tokens in localStorage. Use an approved secure session strategy before
connecting browser frontends. Login and all operational routes are rate-limited;
the in-memory limiter is suitable for the current single-instance setup only.

## Restaurant Order Workflow (Local Only)

The order workflow now adds transactional creation, server-priced products and
options, numeric unique order numbers, UTC timestamps, status history, persisted
preparation deadlines, delivery assignments, and finalized-sales summaries.
The three frontends are **not connected**. Operational catalog entries must be
provisioned through trusted server-side tooling; they are not automatically
synchronized with the published website menu. No production catalog or customer
data was imported.

All routes below are under `/api/v1` and require bearer authentication except
`POST /auth/login`. `POST /orders` also requires a unique `Idempotency-Key`
header (16-100 letters, digits, `_` or `-`), scoped to the account. Retrying
the same validated request returns the original order; reusing the key for a
different request returns 409. Clients send product IDs, quantities and option
IDs, never prices or totals. The server snapshots prices in integer SEK ore.

| Route | Role | Purpose |
| --- | --- | --- |
| `GET /catalog` | customer, staff, manager | Available operational products and options |
| `POST /orders` | customer, staff, manager | Create a dine-in, pickup or delivery order |
| `GET /orders` | staff, manager | Recent orders, newest first (up to 100) |
| `GET /my/orders` | customer | Own recent orders |
| `GET /orders/:id` | staff, manager, owning customer | Items, options, status events and delivery details |
| `POST /orders/:id/accept` | staff, manager | Start preparation with `preparationMinutes` (1-240) |
| `POST /orders/:id/ready` | staff, manager | Mark preparation complete |
| `POST /orders/:id/complete` | staff, manager | Complete a ready dine-in or pickup order |
| `POST /orders/:id/cancel` | staff, manager; owning customer while new | Cancel an unpaid order |
| `POST /orders/:id/assign-driver` | staff, manager | Assign a ready delivery using `driverAccountId` |
| `GET /my/deliveries` | driver | Only deliveries assigned to this driver |
| `POST /deliveries/:id/pickup` | assigned driver | Mark collected; order becomes dispatched |
| `POST /deliveries/:id/en-route` | assigned driver | Mark in transit |
| `POST /deliveries/:id/deliver` | assigned driver | Mark delivered |
| `GET /analytics/sales` | manager | Paid, completed/delivered sales and item quantities |

The order state sequence is `new -> preparing -> ready -> completed` for
dine-in/pickup and `new -> preparing -> ready -> dispatched -> delivered` for
delivery. Cancellation is limited to unpaid `new`, `preparing`, or `ready`
orders; customers can cancel only their own `new` order. Delivery sub-states
are `ready -> picked -> en_route -> delivered`. Invalid transitions return 409.
No order moves automatically when the preparation deadline passes; clients
calculate the visible countdown from the persisted `preparation_ends_at`.

Creation records a `pending` payment. **No payment confirmation endpoint is
exposed**; only isolated test fixtures set `paid` directly to verify analytics.
Neither the browser nor delivery staff can mark payments paid. Real payment
authorization, settlement, refunds, delivery dispatch integration and catalog
sync need separate approved implementation before live use. Browser CORS uses
exact origins; the local defaults include ports 5173, 5174, and 5175.
Production origins must be set explicitly in `WEB_ORIGIN` before connecting
additional frontends.

For isolated local testing, choose a fresh `DATA_DIR` that is not the existing
`.data` directory, then run `npm start`. `/api/health` checks the database
connection. `npm test` creates and removes only its own temporary databases.

Backup plan: preserve `DATA_DIR` including uploads. Schedule a SQLite online
backup (or `VACUUM INTO` to a separate destination), encrypt it, transfer it to
restricted off-site storage, define retention, and regularly test restoration
to a fresh environment. Never copy a live WAL database file alone. A backup
job and off-site storage are **not configured** by this foundation. Before
production use, add managed backups, restore drills, monitoring and alerting,
and review privacy/retention rules for customer and delivery data.

Payment-provider integration is intentionally absent. The payment table stores
provider identity, opaque reference, amount, and status only. A future adapter
can support Stripe and then Swedbank Pay without adding card data to this API.
