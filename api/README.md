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
