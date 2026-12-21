import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

const reviewInput = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(2000).default(""),
  name: z.string().trim().max(100).default(""),
  receiptId: z.uuid().optional(),
}).strict();

export function registerReviewRoutes({ route, pool, transaction, trustedMutation, deny, reviewSalt }) {
  route("post", "/reviews", null, async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    const input = reviewInput.parse(req.body);
    const day = new Date().toISOString().slice(0, 10);
    const submitterHash = createHash("sha256").update(`${reviewSalt}:${day}:${req.ip}`).digest("hex");
    const result = await transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`review:${submitterHash}`]);
      if (input.receiptId) {
        const receipt = (await db.query("SELECT id FROM receipts WHERE id=$1", [input.receiptId])).rows[0];
        if (!receipt) throw deny(400, "Unknown receipt");
      } else {
        const duplicate = (await db.query("SELECT id FROM customer_reviews WHERE submitter_hash=$1 AND receipt_id IS NULL AND created_at > now()-interval '24 hours' LIMIT 1", [submitterHash])).rows[0];
        if (duplicate) throw deny(429, "Please wait before sending another review");
      }
      const id = randomUUID();
      await db.query("INSERT INTO customer_reviews(id,receipt_id,rating,comment,reviewer_name,submitter_hash) VALUES($1,$2,$3,$4,$5,$6)",
        [id, input.receiptId ?? null, input.rating, input.comment, input.name, submitterHash]);
      return id;
    });
    res.status(201).json({ id: result, status: "pending" });
  });
  route("get", "/reviews", ["manager"], async (req, res) => {
    const status = z.enum(["pending", "approved", "rejected"]).optional().parse(req.query.status);
    const rows = (await pool.query("SELECT id,receipt_id,rating,comment,reviewer_name,status,created_at,reviewed_at FROM customer_reviews WHERE ($1::text IS NULL OR status=$1) ORDER BY created_at DESC LIMIT 100", [status ?? null])).rows;
    res.json({ reviews: rows });
  });
  route("post", "/reviews/:id/moderate", ["manager"], async (req, res) => {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    const id = z.uuid().parse(req.params.id);
    const { status } = z.object({ status: z.enum(["approved", "rejected"]) }).strict().parse(req.body);
    const updated = await transaction(pool, async db => {
      const row = (await db.query("UPDATE customer_reviews SET status=$2,reviewed_at=now(),reviewed_by=$3 WHERE id=$1 AND status='pending' RETURNING id", [id, status, req.operator.id])).rows[0];
      if (!row) throw deny(409, "Review is not pending");
      await db.query("INSERT INTO customer_review_audit(review_id,actor_account_id,action) VALUES($1,$2,$3)", [id, req.operator.id, status]);
      return row;
    });
    res.json({ id: updated.id, status });
  });
}
