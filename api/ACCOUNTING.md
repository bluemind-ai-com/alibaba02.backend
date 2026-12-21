# Alibaba Automated Accounting & Reporting System

## December 21 test-delivery update

The isolated `accounting-test-run.mjs --send-test-email` now prepares one report and sends separate Resend requests to `Mohmedjamal488@gmail.com` and `Blodan17@gmail.com`. It never uses the production accountant recipient for the test. Each address receives a separate idempotency key and provider message ID in the test result JSON. The Resend variable names are present on the existing Render service, but this code has not been deployed or run there. The script requires `@electric-sql/pglite`, currently a development dependency, so verify its presence in the runtime before executing it. Do not deploy the unrelated revenue-engine migration just to run this test. Provider acceptance does not prove inbox delivery.

## Status

This module is deployed for isolated report testing only. The scheduler and sales-hours gate are not registered in the production server yet, so the deploy does not send official reports or change order acceptance. No frontend or payment gateway is changed.

## Tables

Migration `019_accounting_reports.sql` adds `restaurant_reporting_settings`, `accounting_reports`, and `accounting_report_audit`. PDF bytes are stored in PostgreSQL, never under a public static URL. `(restaurant_id, report_type, period_key, version)` prevents duplicate reports. A lease and `FOR UPDATE SKIP LOCKED` coordinate retrying workers. Old versions are retained.

## Timing and accounting basis

The Web Service checks once per minute and on startup. It catches up missed days from `reporting_started_on`. The base sales window is 09:00 inclusive to 23:00 exclusive in `Europe/Stockholm`; dates and hours are editable in the settings table/API. A new operational order is rejected outside the window, while updates to existing orders are unaffected. The reporting process does not depend on the kiosk being online.

Daily financial reporting includes provider-confirmed captures and refunds from **23:00 on the previous local day until 23:00 on the report day**. Thus a confirmed payment after closing is a settlement on the next accounting day. Monthly reports span the same consecutive cutoffs. All sums use integer öre, display SEK, and exclude mock payments and unverified legacy `paid` statuses. Order counts use order creation dates. Product amounts are historical order-line snapshots, **not settled net allocation**. Tax, discount, partial-refund product allocation, and gross-before-discount are shown as unavailable until a verified breakdown is recorded. Do not treat those metrics as zero.

## API

All endpoints require an active manager session, except new-order opening checks which apply to existing customer/staff order creation:

- `GET /api/v1/accounting/settings`
- `PUT /api/v1/accounting/settings` (exact allowed Origin, JSON)
- `GET /api/v1/accounting/reports?type=&from=&to=`
- `GET /api/v1/accounting/reports/:id/pdf`
- `POST /api/v1/accounting/reports/:id/resend` (only after mail configuration)

Downloads and generation are audited. Reports are never publicly accessible.

## Email configuration

Email is disabled unless `RESEND_API_KEY` and a verified `MAIL_FROM` are configured on the existing Render Web Service. Their names are present on `alibaba-backend`; secret values are not copied into code. The permanent recipients are `Blodan17@gmail.com` and `nm.underlag@gmail.com` in settings. The personal test address is never stored there. The report ID is the official send idempotency key; isolated test sends use distinct keys per recipient.

## Isolated full-day test

Run `node accounting-test-run.mjs` in `api/`. It creates a fresh in-memory PostgreSQL-compatible PGlite database, loads the 70 approved products, inserts six synthetic orders across the three channels, confirmed/failed/pending payments, cancellation, full and partial refunds, and produces an eight-page marked PDF under the ignored `.accounting-samples/` directory. No production database or real payment is touched. `test-report-result.json` records reconciled integer-öre totals and `mailStatus`.

Run `node accounting-send-test.mjs --send-test-email` once from the deployed Render service shell. The legacy `accounting-test-run.mjs --send-test-email` delegates to this command. A committed, synthetic 70-product fixture was generated using isolated PGlite; the Render command never connects to the production database. It generates the PDF on the server, logs each stage immediately, and sends separate provider requests to `Mohmedjamal488@gmail.com` and `Blodan17@gmail.com` only. It refuses to send after ten minutes from command startup. Each provider message ID is printed as `resend_accepted`; provider acceptance does not prove inbox delivery. The personal address is never added to persistent settings. The command exits nonzero and prints `fatal` if setup or delivery fails. Do not retry blindly after one recipient was accepted; inspect the Resend Dashboard first.

## Remaining before production activation

- Verify Swedish PDF layout visually with a renderer and accountant review.
- Add payment-provider-confirmed event ingestion; current payments are mock or unverified and must not be booked as sales.
- Record verified tax rates, discounts, per-product allocations, cancellation and refund reasons before publishing those detailed columns as accounting facts.
- Decide how a checkout begun before 23:00 can finish after closing without accepting a new sale; current order endpoint has no persisted draft-start timestamp.
- Add explicit custom-period report creation and corrective-version workflow. The archive schema supports versions, but the workflow is not implemented.
- Configure a verified email sender and test delivery with a safe recipient; production accountant email must not be used for testing.
- Validate catch-up, PostgreSQL failover, concurrent replicas, and real Render deployment behavior before enabling production.
