# Alibaba Analytics

## Scope and trust boundary

The existing PostgreSQL database is the only reporting source. `operational_orders` is counted once by its UUID, not once per consuming application. `customer_mock_orders` and mock payment status are never read by analytics. All analytics endpoints require an active `manager` session; staff, drivers, customers, and anonymous callers are denied by the existing route guard. The current schema has one restaurant (`restaurant_id = 'alibaba'`); cross-tenant access must be added before onboarding another restaurant.

## Time and currency

All stored timestamps are `timestamptz` (UTC instants). Filters `from` and `to` are inclusive Swedish calendar dates. Query boundaries use local midnight `AT TIME ZONE 'Europe/Stockholm'`, so daylight-saving days have their actual 23 or 25 hours. Order counts and product snapshots are grouped by order creation time; financial amounts are grouped by `financial_events.confirmed_at`; cancellation details by `cancelled_at`. All amounts are integer ore, currency SEK. Reporting periods are limited to 367 calendar days per request.

## Financial truth

`financial_events` is an additive, idempotent settlement ledger. Its unique `event_key` prevents duplicate provider notifications. A capture requires a confirmed event; neither an `operational_payments.status='paid'` row nor order completion alone proves settlement. Refunds are separate confirmed events with a reference to the original payment. `capturedOre = sum(confirmed captures)`, `refundedOre = sum(confirmed refunds)`, `netOre = capturedOre - refundedOre`. No existing `operational_payments` rows are backfilled into this ledger, because their status has not been verified against a provider. Mock payments never enter the ledger. Only a future trusted payment integration, after provider verification, should write financial events; no customer-facing write route exists.

Order cancellation is operational and does not create a refund automatically. Order totals, item names, options, and unit prices are snapshots made at order creation and remain stable when the catalog changes. Product `itemSnapshotOre` is a historical line-value measure, not settled or net product revenue. Current orders have no reliable item-level discount/refund allocation or verified tax snapshot; those figures must not be inferred or presented as zero. The schema provides nullable `discount_ore`, `tax_ore`, `tax_rate_basis_points`, and `product_allocations` for future verified writers. A missing value means unknown, not zero.

## Endpoints

All paths start with `/api/v1` and accept optional `period=today|yesterday|week|month|year` or `from`/`to`, plus `source`, `fulfilment`, `status`, `category`, `product`, and `method` filters where relevant. Default period is today in Stockholm. Sources are `KASSASYSTEM`, `RESTAURANT_WEB`, `DELIVERY`, `UNKNOWN` (`legacy` is mapped to `UNKNOWN`). Orders is not a sales channel. Delivery fulfilment is not automatically a Delivery-origin sale.

- `GET /analytics/overview`: order counts, confirmed financial summary, product snapshots, source counts, and payment method aggregates.
- `GET /analytics/orders`: created, completed, in-progress, cancelled, paid, and unpaid order counts, daily average, and daily/hourly creation counts for peak analysis.
- `GET /analytics/sales`: confirmed captures, refunds, and net amounts.
- `GET /analytics/products`: sold quantities, selected option counts, and historical line snapshots for orders with a confirmed capture, including current catalog products with zero sales.
- `GET /analytics/categories`: quantities and historical line snapshots by category.
- `GET /analytics/channels`: order/cancellation counts and confirmed capture/refund/net amounts by original source.
- `GET /analytics/payments`: confirmed capture/refund counts and sums plus recorded failed capture counts by method.
- `GET /analytics/cancellations`: cancellation count, original order value, reason, and source, by cancellation date.
- `GET /analytics/refunds`: confirmed refunded amount and transaction counts by method.
- `GET /analytics/comparison`: compares order count and confirmed net sales with the immediately preceding period of equal calendar-day length; percentage is `null` when the previous net is zero.

## Known gaps before a complete Workspace dashboard

There is no verified live payment provider, so production sales will correctly remain zero until settlement integration is built. No historical tax, per-item discounts, per-item refunds, or provider-confirmed timestamps exist for legacy rows. Consequently net product revenue, tax-inclusive/exclusive totals, fully attributed channel sales, and refund classification by affected item cannot be produced yet. The current API is a backend foundation, not a complete sales dashboard. No Frontend was changed.
