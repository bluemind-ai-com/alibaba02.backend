import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
try {
  for (const version of [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]) {
    const names = { 1: "operations", 2: "google_identity", 4: "customer_support", 5: "customer_feedback", 6: "customer_avatar", 7: "customer_refresh", 8: "customer_cart", 9: "mock_payments", 10: "mock_order_lifecycle", 11: "mock_delivery", 12: "mock_payment_status", 13: "customer_delivery_address" };
    await db.exec(await readFile(new URL(`./postgres/${String(version).padStart(3, "0")}_${names[version]}.sql`, import.meta.url), "utf8"));
  }
  await db.exec(`INSERT INTO operational_accounts(email,password_hash,role) VALUES('buyer@test.invalid','hash','customer');
    INSERT INTO operational_orders(id,status,fulfilment,total_ore) VALUES('00000000-0000-0000-0000-000000000001','new','pickup',100),('00000000-0000-0000-0000-000000000002','new','pickup',100);
    INSERT INTO customer_mock_orders(id,account_id,request_id,reference,payment_method,fulfilment,lines,total_ore)
    VALUES('00000000-0000-0000-0000-000000000003',1,'00000000-0000-0000-0000-000000000013','DEMO-AAA','visa','pickup','[]',100),
      ('00000000-0000-0000-0000-000000000004',1,'00000000-0000-0000-0000-000000000014','DEMO-BBB','visa','pickup','[]',100);`);
  await db.exec(await readFile(new URL("./postgres/014_shared_order_numbers.sql", import.meta.url), "utf8"));
  await db.exec(`INSERT INTO operational_orders(id,status,fulfilment,total_ore,order_source) VALUES('00000000-0000-0000-0000-000000000005','new','pickup',100,'kassasystem');
    INSERT INTO customer_mock_orders(id,account_id,request_id,reference,payment_method,fulfilment,lines,total_ore)
    VALUES('00000000-0000-0000-0000-000000000006',1,'00000000-0000-0000-0000-000000000016','DEMO-CCC','visa','pickup','[]',100);`);
  const rows = (await db.query(`SELECT order_number,order_source FROM operational_orders UNION ALL SELECT order_number,order_source FROM customer_mock_orders ORDER BY order_number`)).rows;
  assert.deepEqual(rows.map(row => Number(row.order_number)), [1, 2, 3, 4, 5, 6]);
  assert.equal(rows[4].order_source, "kassasystem");
  assert.equal(rows[5].order_source, "restaurant");
  console.log("Migration preserved four old orders and assigned shared numbers 01-06 across both sources.");
} finally {
  await db.close();
}
