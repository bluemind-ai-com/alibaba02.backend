import { randomUUID } from "node:crypto";
import { z } from "zod";
import { safePushEndpoint } from "./messaging-push.js";

const uuid = z.uuid();
const sendInput = z.object({ clientMessageId: z.uuid(), body: z.string().trim().min(1).max(2000) }).strict();
const orderKind = z.enum(["mock", "operational"]);
const channelInput = z.enum(["restaurant", "driver"]);
const single = async (db, sql, args) => (await db.query(sql, args)).rows[0];
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Recheck ownership and assignment on every operation; a former driver must lose access immediately.
async function authorize(db, actor, kind, orderId, channel, mockAllowed) {
  const order = kind === "mock"
    ? await single(db, "SELECT id,account_id,assigned_driver_account_id,status,fulfilment,order_number FROM customer_mock_orders WHERE id=$1", [orderId])
    : await single(db, `SELECT o.id,c.account_id,d.driver_account_id AS assigned_driver_account_id,o.status,o.fulfilment,o.order_number
        FROM operational_orders o LEFT JOIN customer_profiles c ON c.id=o.customer_id
        LEFT JOIN operational_deliveries d ON d.order_id=o.id WHERE o.id=$1`, [orderId]);
  if (!order) fail(404, "Conversation not found");
  if (kind === "mock" && !mockAllowed(actor)) fail(403, "Forbidden");
  if (channel === "driver" && (order.fulfilment !== "delivery" || !order.assigned_driver_account_id || !["ready", "picked", "en_route", "dispatched", "delivered"].includes(order.status))) fail(404, "Conversation not found");
  if (actor.role === "customer" && order.account_id !== actor.id) fail(403, "Forbidden");
  if (actor.role === "driver" && (channel !== "driver" || order.assigned_driver_account_id !== actor.id)) fail(403, "Forbidden");
  if (["staff", "manager"].includes(actor.role) && channel !== "restaurant") fail(403, "Forbidden");
  return { ...order, closed: ["completed", "cancelled", "delivered"].includes(order.status) };
}

async function context(db, actor, conversationId, mockAllowed) {
  const conversation = await single(db, "SELECT * FROM order_conversations WHERE id=$1", [conversationId]);
  if (!conversation) fail(404, "Conversation not found");
  const kind = conversation.mock_order_id ? "mock" : "operational";
  const orderId = conversation.mock_order_id ?? conversation.operational_order_id;
  const order = await authorize(db, actor, kind, orderId, conversation.channel, mockAllowed);
  return { conversation, kind, orderId, order };
}

const accessibleSql = `SELECT c.id,c.channel,c.mock_order_id,c.operational_order_id,c.closed_at,c.updated_at,
  COALESCE(m.order_number,o.order_number) AS order_number,
  COALESCE(m.status,o.status) AS order_status,
  COALESCE(mock_customer.display_name,profile.display_name) AS customer_name,
  driver_profile.display_name AS driver_name,
  last.body AS last_message,last.created_at AS last_message_at,last.sender_role AS last_sender_role,
  (SELECT count(*)::integer FROM order_messages unread WHERE unread.conversation_id=c.id AND unread.sender_account_id<>$1
    AND unread.id>COALESCE(p.last_read_message_id,0)) AS unread_count
  FROM order_conversations c
  LEFT JOIN customer_mock_orders m ON m.id=c.mock_order_id
  LEFT JOIN customer_profiles mock_customer ON mock_customer.account_id=m.account_id
  LEFT JOIN operational_orders o ON o.id=c.operational_order_id
  LEFT JOIN customer_profiles profile ON profile.id=o.customer_id
  LEFT JOIN operational_deliveries delivery ON delivery.order_id=o.id
  LEFT JOIN employee_profiles driver_profile ON driver_profile.account_id=COALESCE(m.assigned_driver_account_id,delivery.driver_account_id)
  LEFT JOIN order_conversation_participants p ON p.conversation_id=c.id AND p.account_id=$1
  LEFT JOIN LATERAL (SELECT body,created_at,sender_role FROM order_messages WHERE conversation_id=c.id ORDER BY id DESC LIMIT 1) last ON true`;

export function registerMessagingRoutes({ route, pool, transaction, mockAllowed, trustedMutation, publish, push }) {
  route("post", "/messages/push-subscriptions", ["customer"], async (req, res) => {
    if (!trustedMutation(req)) fail(403, "Forbidden");
    if (!push?.publicKey) fail(503, "Push unavailable");
    const subscription = z.object({ endpoint: z.string().url().max(2000), expirationTime: z.number().nullable().optional(), keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(10).max(100) }).strict() }).strict().parse(req.body);
    if (!safePushEndpoint(subscription.endpoint)) fail(400, "Invalid subscription");
    await pool.query(`INSERT INTO customer_message_push_subscriptions(account_id,endpoint_hash,subscription) VALUES($1,$2,$3::jsonb)
      ON CONFLICT (account_id,endpoint_hash) DO UPDATE SET subscription=EXCLUDED.subscription`, [req.operator.id, push.endpointHash(subscription.endpoint), JSON.stringify(subscription)]);
    res.json({ enabled: true });
  });
  route("post", "/messages/push-subscriptions/remove", ["customer"], async (req, res) => {
    if (!trustedMutation(req)) fail(403, "Forbidden");
    const { endpoint } = z.object({ endpoint: z.string().url().max(2000) }).strict().parse(req.body);
    if (!safePushEndpoint(endpoint)) fail(400, "Invalid subscription");
    await pool.query("DELETE FROM customer_message_push_subscriptions WHERE account_id=$1 AND endpoint_hash=$2", [req.operator.id, push?.endpointHash(endpoint)]);
    res.json({ enabled: false });
  });
  route("get", "/messages/conversations", ["customer", "staff", "manager", "driver"], async (req, res) => {
    const actor = req.operator;
    const predicate = actor.role === "customer"
      ? "(m.account_id=$1 OR profile.account_id=$1)"
      : actor.role === "driver" ? "c.channel='driver' AND (m.assigned_driver_account_id=$1 OR delivery.driver_account_id=$1)"
        : "c.channel='restaurant'";
    const mockGuard = actor.role === "customer" ? "" : mockAllowed(actor) ? "" : " AND c.mock_order_id IS NULL";
    const rows = (await pool.query(`${accessibleSql} WHERE ${predicate}${mockGuard} ORDER BY COALESCE(last.created_at,c.updated_at) DESC,c.id LIMIT 100`, [actor.id])).rows;
    res.json({ conversations: rows });
  });
  route("get", "/messages/unread", ["customer", "staff", "manager", "driver"], async (req, res) => {
    const actor = req.operator;
    const predicate = actor.role === "customer" ? "(m.account_id=$1 OR profile.account_id=$1)"
      : actor.role === "driver" ? "c.channel='driver' AND (m.assigned_driver_account_id=$1 OR delivery.driver_account_id=$1)"
        : "c.channel='restaurant'";
    const mockGuard = actor.role === "customer" || mockAllowed(actor) ? "" : " AND c.mock_order_id IS NULL";
    const row = await single(pool, `SELECT count(*)::integer AS count FROM order_messages msg
      JOIN order_conversations c ON c.id=msg.conversation_id
      LEFT JOIN customer_mock_orders m ON m.id=c.mock_order_id
      LEFT JOIN operational_orders o ON o.id=c.operational_order_id
      LEFT JOIN customer_profiles profile ON profile.id=o.customer_id
      LEFT JOIN operational_deliveries delivery ON delivery.order_id=o.id
      LEFT JOIN order_conversation_participants p ON p.conversation_id=c.id AND p.account_id=$1
      WHERE ${predicate}${mockGuard} AND msg.sender_account_id<>$1 AND msg.id>COALESCE(p.last_read_message_id,0)`, [actor.id]);
    res.json({ count: row.count });
  });
  route("post", "/messages/orders/:kind/:id/:channel", ["customer", "staff", "manager", "driver"], async (req, res) => {
    if (!trustedMutation(req)) fail(403, "Forbidden");
    z.object({}).strict().parse(req.body);
    const kind = orderKind.parse(req.params.kind);
    const orderId = uuid.parse(req.params.id);
    const channel = channelInput.parse(req.params.channel);
    const conversation = await transaction(pool, async db => {
      await authorize(db, req.operator, kind, orderId, channel, mockAllowed);
      const column = kind === "mock" ? "mock_order_id" : "operational_order_id";
      const row = await single(db, `INSERT INTO order_conversations(id,${column},channel) VALUES($1,$2,$3)
        ON CONFLICT (${column},channel) WHERE ${column} IS NOT NULL DO UPDATE SET updated_at=order_conversations.updated_at RETURNING *`, [randomUUID(), orderId, channel]);
      await db.query("INSERT INTO order_conversation_participants(conversation_id,account_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [row.id, req.operator.id]);
      return row;
    });
    res.json({ conversation });
  });
  route("get", "/messages/conversations/:id", ["customer", "staff", "manager", "driver"], async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { conversation, order } = await context(pool, req.operator, id, mockAllowed);
    const rows = (await pool.query(`SELECT msg.id,msg.sender_account_id,msg.sender_role,msg.client_message_id,msg.body,msg.created_at,
      receipt.delivered_at,receipt.read_at FROM order_messages msg
      LEFT JOIN LATERAL (SELECT min(delivered_at) AS delivered_at,min(read_at) AS read_at FROM order_message_receipts WHERE message_id=msg.id AND account_id<>msg.sender_account_id) receipt ON true
      WHERE msg.conversation_id=$1 ORDER BY msg.id DESC LIMIT 100`, [id])).rows.reverse();
    res.json({ conversation: { ...conversation, order_number: order.order_number, order_status: order.status, closed: order.closed || Boolean(conversation.closed_at) }, messages: rows });
  });
  route("post", "/messages/conversations/:id/close", ["staff", "manager"], async (req, res) => {
    if (!trustedMutation(req)) fail(403, "Forbidden");
    z.object({}).strict().parse(req.body);
    const id = uuid.parse(req.params.id);
    const { conversation, order } = await context(pool, req.operator, id, mockAllowed);
    if (conversation.channel !== "restaurant" || !order.closed) fail(409, "Conversation is still operational");
    await pool.query("UPDATE order_conversations SET closed_at=COALESCE(closed_at,now()) WHERE id=$1", [id]);
    res.json({ closed: true });
  });
  route("post", "/messages/conversations/:id/messages", ["customer", "staff", "manager", "driver"], async (req, res) => {
    if (!trustedMutation(req)) fail(403, "Forbidden");
    const id = uuid.parse(req.params.id);
    const input = sendInput.parse(req.body);
    const result = await transaction(pool, async db => {
      const { conversation, kind, order } = await context(db, req.operator, id, mockAllowed);
      if (conversation.closed_at || order.closed) fail(409, "Conversation is closed");
      const existing = await single(db, "SELECT * FROM order_messages WHERE conversation_id=$1 AND sender_account_id=$2 AND client_message_id=$3", [id, req.operator.id, input.clientMessageId]);
      if (existing) return { message: existing, created: false };
      const recent = await single(db, "SELECT count(*)::integer AS count FROM order_messages WHERE sender_account_id=$1 AND created_at>now()-interval '1 minute'", [req.operator.id]);
      if (recent.count >= 12) fail(429, "Too many messages");
      const message = await single(db, `INSERT INTO order_messages(conversation_id,sender_account_id,sender_role,client_message_id,body)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT (conversation_id,sender_account_id,client_message_id) DO NOTHING RETURNING *`, [id, req.operator.id, req.operator.role, input.clientMessageId, input.body]);
      if (!message) return { message: await single(db, "SELECT * FROM order_messages WHERE conversation_id=$1 AND sender_account_id=$2 AND client_message_id=$3", [id, req.operator.id, input.clientMessageId]), created: false };
      await db.query("UPDATE order_conversations SET updated_at=now() WHERE id=$1", [id]);
      const recipientIds = conversation.channel === "restaurant"
        ? req.operator.role === "customer"
          ? (await db.query("SELECT id FROM operational_accounts WHERE active=true AND role IN ('staff','manager')")).rows.map(x => x.id)
          : [order.account_id]
        : [req.operator.role === "driver" ? order.account_id : order.assigned_driver_account_id];
      for (const recipientId of recipientIds.filter(Boolean).filter(x => x !== req.operator.id)) {
        await db.query("INSERT INTO order_message_receipts(message_id,account_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [message.id, recipientId]);
        await db.query("INSERT INTO order_conversation_participants(conversation_id,account_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [id, recipientId]);
      }
      const watchers = conversation.channel === "restaurant" && req.operator.role !== "customer"
        ? (await db.query("SELECT id FROM operational_accounts WHERE active=true AND role IN ('staff','manager') AND id<>$1", [req.operator.id])).rows.map(x => x.id)
        : [];
      return { message, created: true, recipientIds: [...new Set([...recipientIds, ...watchers])], customerRecipient: req.operator.role === "customer" ? null : order.account_id };
    });
    if (result.created) {
      publish?.({ type: "message", conversationId: id, message: result.message }, result.recipientIds);
      if (result.customerRecipient) void push?.send(result.customerRecipient, id).catch(() => undefined);
    }
    res.status(result.created ? 201 : 200).json({ message: result.message });
  });
  for (const action of ["delivered", "read"]) route("post", `/messages/conversations/:id/${action}`, ["customer", "staff", "manager", "driver"], async (req, res) => {
    if (!trustedMutation(req)) fail(403, "Forbidden");
    const id = uuid.parse(req.params.id);
    const { messageId } = z.object({ messageId: z.number().int().positive() }).strict().parse(req.body);
    const senderIds = await transaction(pool, async db => {
      const { order, conversation } = await context(db, req.operator, id, mockAllowed);
      const target = await single(db, "SELECT id FROM order_messages WHERE conversation_id=$1 AND id=$2", [id, messageId]);
      if (!target) fail(404, "Message not found");
      const field = action === "read" ? "read_at" : "delivered_at";
      await db.query(`UPDATE order_message_receipts SET ${field}=COALESCE(${field},now()) WHERE account_id=$1 AND message_id<=$2
        AND message_id IN (SELECT id FROM order_messages WHERE conversation_id=$3 AND sender_account_id<>$1)`, [req.operator.id, messageId, id]);
      if (action === "read") {
        await db.query("UPDATE order_message_receipts SET delivered_at=COALESCE(delivered_at,now()) WHERE account_id=$1 AND message_id<=$2 AND message_id IN (SELECT id FROM order_messages WHERE conversation_id=$3)", [req.operator.id, messageId, id]);
        await db.query(`INSERT INTO order_conversation_participants(conversation_id,account_id,last_read_message_id,last_read_at)
          VALUES($1,$2,$3,now()) ON CONFLICT (conversation_id,account_id) DO UPDATE SET
          last_read_message_id=GREATEST(COALESCE(order_conversation_participants.last_read_message_id,0),EXCLUDED.last_read_message_id),last_read_at=now()`, [id, req.operator.id, messageId]);
      }
      const senderIds = (await db.query("SELECT DISTINCT sender_account_id AS id FROM order_messages WHERE conversation_id=$1 AND id<=$2 AND sender_account_id<>$3", [id, messageId, req.operator.id])).rows.map(row => row.id);
      const activeStaff = conversation.channel === "restaurant"
        ? (await db.query("SELECT id FROM operational_accounts WHERE active=true AND role IN ('staff','manager')")).rows.map(row => row.id)
        : [];
      const allowed = new Set([order.account_id, ...(conversation.channel === "driver" ? [order.assigned_driver_account_id] : activeStaff)]);
      return senderIds.filter(senderId => allowed.has(senderId));
    });
    publish?.({ type: "receipt", conversationId: id, messageId, status: action }, senderIds);
    res.json({ ok: true });
  });
}
