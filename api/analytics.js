import { z } from "zod";

const filters = z.object({
  from: z.iso.date().optional(), to: z.iso.date().optional(),
  period: z.enum(['today','yesterday','week','month','year']).optional(),
  source: z.enum(["KASSASYSTEM", "RESTAURANT_WEB", "DELIVERY", "UNKNOWN"]).optional(),
  fulfilment: z.enum(["dine_in", "pickup", "delivery"]).optional(),
  status: z.enum(["new", "preparing", "ready", "dispatched", "delivered", "completed", "cancelled"]).optional(),
  category: z.string().regex(/^[a-z0-9-]{2,80}$/).optional(),
  product: z.string().regex(/^[a-z0-9-]{2,80}$/).optional(),
  method: z.enum(["card", "cash", "swish", "apple_pay", "google_pay", "other", "unknown"]).optional(),
}).strict();
const sourceSql = `CASE o.order_source WHEN 'kassasystem' THEN 'KASSASYSTEM' WHEN 'restaurant' THEN 'RESTAURANT_WEB' WHEN 'delivery' THEN 'DELIVERY' ELSE 'UNKNOWN' END`;
const period = `>= ($1::date::timestamp AT TIME ZONE 'Europe/Stockholm') AND %FIELD% < (($2::date + 1)::timestamp AT TIME ZONE 'Europe/Stockholm')`;
const inPeriod = field => `${field} ${period.replace('%FIELD%', field)}`;

export function parseAnalyticsRange(query, now = new Date()) {
  const parsed = filters.parse(query);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  if (parsed.period && (parsed.from || parsed.to)) throw Object.assign(new Error("Choose a period or dates"), { status: 400 });
  const date = new Date(`${today}T00:00:00Z`);
  const iso = value => value.toISOString().slice(0, 10);
  const start = new Date(date);
  if (parsed.period === 'yesterday') start.setUTCDate(start.getUTCDate() - 1);
  if (parsed.period === 'week') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  if (parsed.period === 'month') start.setUTCDate(1);
  if (parsed.period === 'year') { start.setUTCMonth(0); start.setUTCDate(1); }
  const from = parsed.from ?? iso(start);
  const to = parsed.to ?? (parsed.period === 'yesterday' ? from : parsed.period ? today : from);
  if (new Date(to) < new Date(from) || (new Date(to) - new Date(from)) / 86400000 > 366) throw Object.assign(new Error("Invalid date range"), { status: 400 });
  return { ...parsed, from, to };
}

export async function report(pool, query) {
  const f = parseAnalyticsRange(query);
  const params = [f.from, f.to, f.source ?? null, f.fulfilment ?? null, f.status ?? null, f.category ?? null, f.product ?? null, f.method ?? null];
  const selected = `SELECT o.*, ${sourceSql} AS channel FROM operational_orders o WHERE o.restaurant_id='alibaba' AND ${inPeriod('o.created_at')}
    AND ($3::text IS NULL OR ${sourceSql}=$3) AND ($4::text IS NULL OR o.fulfilment=$4)
    AND ($5::text IS NULL OR o.status=$5)
    AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM operational_order_items i JOIN operational_products p ON p.id=i.product_id WHERE i.order_id=o.id AND p.category_id=$6))
    AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM operational_order_items i WHERE i.order_id=o.id AND i.product_id=$7))`;
  const orders = (await pool.query(`WITH selected AS (${selected}) SELECT count(*)::int AS total,
    count(*) FILTER (WHERE status IN ('completed','delivered'))::int AS completed,
    count(*) FILTER (WHERE status NOT IN ('completed','delivered','cancelled'))::int AS in_progress,
    count(*) FILTER (WHERE status='cancelled')::int AS cancelled,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM financial_events e WHERE e.order_id=selected.id AND e.kind='capture' AND e.status='confirmed'))::int AS paid,
    count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM financial_events e WHERE e.order_id=selected.id AND e.kind='capture' AND e.status='confirmed'))::int AS unpaid
    FROM selected`, params.slice(0, 7))).rows[0];
  const dailyOrders = (await pool.query(`WITH selected AS (${selected})
    SELECT (created_at AT TIME ZONE 'Europe/Stockholm')::date AS day,count(*)::int AS orders
    FROM selected GROUP BY day ORDER BY day`, params.slice(0, 7))).rows;
  const hourlyOrders = (await pool.query(`WITH selected AS (${selected})
    SELECT extract(hour FROM created_at AT TIME ZONE 'Europe/Stockholm')::int AS hour,count(*)::int AS orders
    FROM selected GROUP BY hour ORDER BY hour`, params.slice(0, 7))).rows;
  const days = Math.round((new Date(`${f.to}T00:00:00Z`) - new Date(`${f.from}T00:00:00Z`)) / 86400000) + 1;
  const financial = (await pool.query(`SELECT e.kind,e.method,count(*)::int AS transactions,sum(e.amount_ore)::bigint AS amount_ore
    FROM financial_events e JOIN operational_orders o ON o.id=e.order_id
    WHERE o.restaurant_id='alibaba' AND e.status='confirmed' AND ${inPeriod('e.confirmed_at')}
    AND ($3::text IS NULL OR ${sourceSql}=$3) AND ($4::text IS NULL OR o.fulfilment=$4)
    AND ($5::text IS NULL OR o.status=$5) AND ($8::text IS NULL OR e.method=$8)
    AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM operational_order_items i JOIN operational_products p ON p.id=i.product_id WHERE i.order_id=o.id AND p.category_id=$6))
    AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM operational_order_items i WHERE i.order_id=o.id AND i.product_id=$7))
    GROUP BY e.kind,e.method ORDER BY e.kind,e.method`, params)).rows;
  const paymentFailures = (await pool.query(`SELECT e.method,count(*)::int AS rejected
    FROM financial_events e JOIN operational_orders o ON o.id=e.order_id
    WHERE o.restaurant_id='alibaba' AND e.kind='capture' AND e.status='failed' AND ${inPeriod('e.created_at')}
      AND ($3::text IS NULL OR ${sourceSql}=$3) AND ($4::text IS NULL OR e.method=$4)
    GROUP BY e.method ORDER BY e.method`, [f.from, f.to, f.source ?? null, f.method ?? null])).rows;
  const capturedOre = financial.filter(x => x.kind === 'capture').reduce((n, x) => n + Number(x.amount_ore), 0);
  const refundedOre = financial.filter(x => x.kind === 'refund').reduce((n, x) => n + Number(x.amount_ore), 0);
  const products = (await pool.query(`WITH paid_orders AS (
    SELECT o.id FROM operational_orders o WHERE o.restaurant_id='alibaba' AND ${inPeriod('o.created_at')}
      AND ($3::text IS NULL OR ${sourceSql}=$3) AND ($4::text IS NULL OR o.fulfilment=$4) AND ($5::text IS NULL OR o.status=$5)
      AND EXISTS (SELECT 1 FROM financial_events e WHERE e.order_id=o.id AND e.kind='capture' AND e.status='confirmed')
  ) SELECT i.product_id,i.product_name,COALESCE(p.category_id,'UNKNOWN') AS category_id,
    sum(i.quantity)::bigint AS quantity,
    sum((i.unit_price_ore+COALESCE((SELECT sum(x.unit_price_ore) FROM operational_order_item_options x WHERE x.item_id=i.id),0))*i.quantity)::bigint AS item_snapshot_ore
    FROM operational_order_items i JOIN paid_orders o ON o.id=i.order_id LEFT JOIN operational_products p ON p.id=i.product_id
    WHERE ($6::text IS NULL OR p.category_id=$6) AND ($7::text IS NULL OR i.product_id=$7)
    GROUP BY i.product_id,i.product_name,p.category_id ORDER BY quantity DESC,i.product_name`, params.slice(0, 7))).rows;
  const catalogProducts = (await pool.query(`SELECT id,name,category_id FROM operational_products
    WHERE ($1::text IS NULL OR category_id=$1) AND ($2::text IS NULL OR id=$2)`, [f.category ?? null, f.product ?? null])).rows;
  const seenProducts = new Set(products.map(product => product.product_id));
  for (const product of catalogProducts) {
    if (!seenProducts.has(product.id)) products.push({ product_id: product.id, product_name: product.name,
      category_id: product.category_id, quantity: 0, item_snapshot_ore: 0 });
  }
  const selectedOptions = (await pool.query(`SELECT i.product_id,x.option_id,x.option_name,
      sum(i.quantity)::bigint AS quantity
    FROM operational_order_item_options x JOIN operational_order_items i ON i.id=x.item_id
    JOIN operational_orders o ON o.id=i.order_id
    WHERE o.restaurant_id='alibaba' AND ${inPeriod('o.created_at')}
      AND ($3::text IS NULL OR ${sourceSql}=$3) AND ($4::text IS NULL OR o.fulfilment=$4)
      AND ($5::text IS NULL OR o.status=$5)
      AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM operational_products p WHERE p.id=i.product_id AND p.category_id=$6))
      AND ($7::text IS NULL OR i.product_id=$7)
      AND EXISTS (SELECT 1 FROM financial_events e WHERE e.order_id=o.id AND e.kind='capture' AND e.status='confirmed')
    GROUP BY i.product_id,x.option_id,x.option_name`, params.slice(0, 7))).rows;
  for (const product of products) product.options = selectedOptions.filter(option => option.product_id === product.product_id);
  const channels = (await pool.query(`WITH selected AS (${selected}) SELECT channel,count(*)::int AS orders,
    count(*) FILTER (WHERE status='cancelled')::int AS cancelled FROM selected GROUP BY channel ORDER BY channel`, params.slice(0, 7))).rows;
  const channelMoney = (await pool.query(`SELECT ${sourceSql} AS channel,e.kind,sum(e.amount_ore)::bigint AS amount_ore
    FROM financial_events e JOIN operational_orders o ON o.id=e.order_id
    WHERE o.restaurant_id='alibaba' AND e.status='confirmed' AND ${inPeriod('e.confirmed_at')}
      AND ($3::text IS NULL OR ${sourceSql}=$3) AND ($4::text IS NULL OR o.fulfilment=$4)
      AND ($5::text IS NULL OR o.status=$5) AND ($8::text IS NULL OR e.method=$8)
      AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM operational_order_items i JOIN operational_products p ON p.id=i.product_id WHERE i.order_id=o.id AND p.category_id=$6))
      AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM operational_order_items i WHERE i.order_id=o.id AND i.product_id=$7))
    GROUP BY channel,e.kind`, params)).rows;
  for (const row of channelMoney) {
    let channel = channels.find(x => x.channel === row.channel);
    if (!channel) { channel = { channel: row.channel, orders: 0, cancelled: 0 }; channels.push(channel); }
    channel[row.kind === 'capture' ? 'capturedOre' : 'refundedOre'] = Number(row.amount_ore);
  }
  for (const channel of channels) {
    channel.capturedOre ??= 0;
    channel.refundedOre ??= 0;
    channel.netOre = channel.capturedOre - channel.refundedOre;
  }
  return { period: { from: f.from, to: f.to, timeZone: 'Europe/Stockholm' }, currency: 'SEK',
    orders: { ...orders, averagePerDay: Math.round(Number(orders.total) * 100 / days) / 100, daily: dailyOrders, hourly: hourlyOrders },
    sales: { capturedOre, refundedOre, netOre: capturedOre - refundedOre, basis: 'confirmed_financial_events_only' },
    products, channels, payments: financial, paymentFailures,
    limitations: ['Mock orders and mock payments are excluded', 'Product revenue is a historical item snapshot, not an allocated settled amount', 'Tax and item-level discounts/refunds are unavailable where no verified allocation was stored'] };
}

export function registerAnalyticsRoutes({ route, pool }) {
  for (const section of ['overview','orders','sales','products','categories','channels','payments','cancellations','refunds','comparison']) {
    route('get', `/analytics/${section}`, ['manager'], async (req, res) => {
      const data = await report(pool, req.query);
      if (section === 'overview') return res.json(data);
      if (section === 'categories') return res.json({ period: data.period, categories: Object.values(data.products.reduce((groups, product) => {
        const row = groups[product.category_id] ??= { categoryId: product.category_id, quantity: 0, itemSnapshotOre: 0 };
        row.quantity += Number(product.quantity); row.itemSnapshotOre += Number(product.item_snapshot_ore); return groups;
      }, {})), currency: 'SEK' });
      if (section === 'cancellations') {
        const f = parseAnalyticsRange(req.query);
        const rows = (await pool.query(`SELECT COALESCE(o.cancellation_reason,'UNKNOWN') AS reason,${sourceSql} AS channel,
          count(*)::int AS orders,sum(o.total_ore)::bigint AS order_value_ore
          FROM operational_orders o WHERE o.restaurant_id='alibaba' AND o.status='cancelled' AND ${inPeriod('o.cancelled_at')}
          AND ($3::text IS NULL OR ${sourceSql}=$3) GROUP BY reason,channel ORDER BY orders DESC`, [f.from, f.to, f.source ?? null])).rows;
        return res.json({ period: data.period, cancellations: rows, currency: 'SEK', basis: 'cancellation_time',
          note: 'Order value is not a financial refund' });
      }
      if (section === 'refunds') return res.json({ period: data.period, refundedOre: data.sales.refundedOre, transactions: data.payments.filter(x => x.kind === 'refund'), currency: 'SEK' });
      if (section === 'payments') return res.json({ period: data.period, confirmed: data.payments, failedCaptures: data.paymentFailures, currency: 'SEK' });
      if (section === 'comparison') {
        const from = new Date(`${data.period.from}T00:00:00Z`);
        const to = new Date(`${data.period.to}T00:00:00Z`);
        const days = Math.round((to - from) / 86400000) + 1;
        const priorTo = new Date(from.getTime() - 86400000).toISOString().slice(0, 10);
        const priorFrom = new Date(from.getTime() - days * 86400000).toISOString().slice(0, 10);
        const { period: _preset, ...otherFilters } = req.query;
        const previous = await report(pool, { ...otherFilters, from: priorFrom, to: priorTo });
        const changePercent = previous.sales.netOre === 0 ? null : Math.round((data.sales.netOre - previous.sales.netOre) * 10000 / previous.sales.netOre) / 100;
        return res.json({ current: { period: data.period, orders: data.orders.total, netOre: data.sales.netOre },
          previous: { period: previous.period, orders: previous.orders.total, netOre: previous.sales.netOre }, changePercent, currency: 'SEK' });
      }
      res.json({ period: data.period, currency: 'SEK', [section]: data[section], limitations: data.limitations });
    });
  }
}
