# Alibaba Security Hardening: evidence and open risks

Date: 2026-12-21. Target: OWASP ASVS 5.0 Level 2. This is a scoped, non-destructive assessment, **not** an ASVS certification or a claim that the system is fully hardened.

## Verified scope and evidence

| Area | Evidence | Finding and status |
| --- | --- | --- |
| Production backend | Render `srv-dcil59uk1f9s73beofcg`, branch `alibaba-backend`, command `node postgres-server.js` | One public web-service instance; direct Render URL is enabled. Vercel firewall cannot protect direct backend traffic. Express controls must stand independently. |
| API auth | `api/postgres-server.js` route wrapper and `api/postgres/001_operations.sql` | Hashed random bearer sessions, active-account check, role checks and PostgreSQL ownership queries. Staff roles are only `staff`, `driver`, `manager`, `customer`; requested granular financial roles do not exist. |
| Login abuse | `api/postgres-server.js`, migration `024_login_throttle.sql` | Existing IP rate limit and IP+email delay could be bypassed by distributed IPs. Added PostgreSQL-backed hashed-email failure counter with 15-minute window and 20-failure cutoff. This can temporarily lock a targeted account; account recovery and abuse monitoring still need design. |
| Customer session | `api/postgres-server.js` | 15-minute access token, rotating 120-day refresh token in Secure/HttpOnly/SameSite=Lax cookie. Staff have 8-hour non-refresh sessions. Session/device inventory and privileged MFA are absent. |
| Passwords | `api/postgres-server.js`, `api/store.js` | Operations use bcrypt cost 12; legacy content service uses scrypt. Neither uses requested Argon2id. Migration must preserve existing hashes and be tested before deployment. No breach-password screening verified. |
| Request defenses | `api/postgres-server.js` | Zod validation on reviewed mutations, 64 KB JSON limit, Helmet, exact configured CORS origins, origin/content-type check on reviewed authenticated writes, parameterized SQL, generic 500 response. CORS is not authentication. CSP, timeouts and all-route validation were not exhaustively verified. |
| Database | Render PostgreSQL `dpg-dcil4nek1f9s73bemj0g-a` | External SQL query access was denied by the database allowlist in prior checks. No change was made. DB grants, TLS verification, backup restoration and encryption-at-rest configuration remain unverified. |
| Secrets | Render environment-variable *names* inspected, not values | `DATABASE_URL`, `BOOTSTRAP_TOKEN`, `RESEND_API_KEY`, `MAIL_FROM`, Google, Geoapify and push keys are configured by name. No values were displayed. Secret rotation/history scan still required. |
| Payments, receipts, revenue | `api/postgres-server.js`, receipt/analytics modules | Mock payment flow is explicitly distinct from confirmed real payment. No provider webhook or production payment confirmation was verified; legal receipt issuance must not be inferred. No Revenue Engine change was made. |
| Dependencies | `npm audit --omit=dev --json` | Audit endpoint unavailable in this environment. Vulnerability status unknown, not clean. |

## Verification

- `npm test` in `api`: 34 passed, 2 skipped, 0 failed. The skipped tests require a separate `TEST_DATABASE_URL`.
- `node --test test/login-throttle.test.js`: passed with PGlite; limit persists over application recreation and expires.
- Existing role/ownership, CSRF, session, mock-order idempotency, messaging and receipt tests passed in the prior full run. The two PostgreSQL integration tests requiring `TEST_DATABASE_URL` were skipped.
- No destructive test, payment, refund or load test was run against production.

## ASVS 5.0 Level 2 mapping (partial)

| Control family | Evidence | Gap |
| --- | --- | --- |
| Authentication and credential recovery | Password hashes; login throttle; reset tests in legacy content API | No privileged MFA/passkeys, no breached-password check, incomplete anomaly detection. |
| Session management | Hashed PostgreSQL tokens; rotating customer refresh; logout/session revocation tests | No staff device inventory, remote session UI or inactivity timeout verification. |
| Access control | Deny-by-default route roles and order ownership tests | Full route-by-route authorization matrix and tenant separation not proven. |
| Input and API security | Zod, parameterized queries, Helmet, body limit, origin checks | No comprehensive SAST/DAST or CSP review; direct backend remains public. |
| Data and communications | Secure cookie attributes; production HTTPS origins | TLS database settings, backup restore and storage encryption not independently verified. |
| Logging and monitoring | `operational_audit` and generic error logging | Tamper-resistant central log retention and alert delivery not verified. |

## Priority backlog

1. Require MFA for manager and future finance roles; add re-authentication for high-risk actions. Do not silently enable a partial MFA flow.
2. Replace bcrypt/scrypt only via verified dual-hash migration on successful login; add breached-password screening and long-password tests.
3. Inventory all API routes, test object ownership and role matrix, then implement granular Owner/Admin/Manager/Cashier/Kitchen/Delivery/Accountant policy where needed.
4. Review Render direct-backend exposure, proxy trust, request timeouts, DDoS controls, database grants and backup restoration in an isolated environment.
5. Run dependency/secret/SAST scanning in GitHub CI with network access; inspect repository history without printing secret values and rotate any confirmed exposure.
6. Design tamper-evident audit retention and rate-limited critical alerts, then rehearse incident response.

## Incident response outline

On a suspected compromise: preserve logs and evidence, identify affected account/endpoint/time range, revoke affected sessions and exposed credentials, restrict the affected route without altering financial records, investigate PostgreSQL audit trails and provider events, notify the designated owner, restore from a verified clean deployment if needed, and document customer/regulatory notification decisions with qualified counsel. Reconcile orders, payments, refunds and reports before reopening sensitive actions.

No production database records, provider settings, Vercel firewall rules or business prices were changed by this assessment.
