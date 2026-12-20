import { z } from "zod";
import { seedCategories, seedProducts, retainedProducts, productId, seedOptionsFor } from "./catalog-seed.js";

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{1,79}$/);
const text = z.string().trim().min(1).max(160);
const amount = z.number().int().min(0).max(1_000_000);
const imageUrl = z.union([z.null(), z.url().startsWith("https://").max(1000)]);
const categoryInput = z.object({ id, name: text, sortOrder: z.number().int().min(0).max(10000), active: z.boolean() }).strict();
const categoryUpdate = categoryInput.omit({ id: true }).partial().strict();
const productInput = z.object({ id, categoryId: id, name: text, description: z.string().trim().max(2000).default(""),
  priceOre: amount, imageUrl: imageUrl.default(null), sortOrder: z.number().int().min(0).max(10000).default(0),
  visible: z.boolean().default(true), available: z.boolean().default(true) }).strict();
const productUpdate = productInput.omit({ id: true }).partial().strict();
const groupInput = z.object({ id, productId: id, name: text, kind: z.enum(["single", "multiple"]), required: z.boolean(), sortOrder: z.number().int().min(0).max(10000) }).strict();
const groupUpdate = groupInput.omit({ id: true, productId: true }).partial().strict();
const optionInput = z.object({ id, productId: id, groupId: id, name: text, priceOre: amount, available: z.boolean().default(true), sortOrder: z.number().int().min(0).max(10000).default(0) }).strict();
const optionUpdate = optionInput.omit({ id: true, productId: true }).partial().strict();

export async function seedCatalog(db) {
  const count = Number((await db.query("SELECT count(*) AS count FROM operational_products")).rows[0].count);
  if (count > 0) return false;
  for (const [index, [categoryId, name]] of seedCategories.entries()) {
    await db.query("INSERT INTO product_categories(id,name,sort_order) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING", [categoryId, name, index]);
  }
  const positions = new Map();
  for (const [category, suffix, name, sek, description = ""] of [...seedProducts, ...retainedProducts]) {
    const position = (positions.get(category) ?? 0) + 1;
    positions.set(category, position);
    const idValue = productId(category, suffix);
    await db.query(`INSERT INTO operational_products(id,category_id,name,description,price_ore,sort_order)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING`, [idValue, category, name, description, sek * 100, position]);
    for (const [groupIndex, group] of seedOptionsFor(category, suffix, sek).entries()) {
      const groupId = `${idValue}-${group.id}`;
      await db.query(`INSERT INTO operational_option_groups(id,product_id,name,kind,required,sort_order)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING`, [groupId, idValue, group.name, group.kind, group.required, groupIndex]);
      for (const [optionIndex, [key, optionName, deltaSek]] of group.options.entries()) {
        await db.query(`INSERT INTO operational_product_options(id,product_id,group_id,name,price_ore,sort_order)
          VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING`, [`${groupId}-${key}`, idValue, groupId, optionName, deltaSek * 100, optionIndex]);
      }
    }
  }
  return true;
}

export async function readCatalog(db, { publicOnly = true } = {}) {
  const categories = (await db.query(`SELECT id,name,sort_order,active FROM product_categories ${publicOnly ? "WHERE active" : ""} ORDER BY sort_order,id`)).rows;
  const products = (await db.query(`SELECT p.id,p.category_id,p.name,p.description,p.price_ore,p.currency,p.image_url,p.visible,p.available,p.sort_order
    FROM operational_products p JOIN product_categories c ON c.id=p.category_id
    ${publicOnly ? "WHERE p.visible AND c.active" : ""} ORDER BY c.sort_order,p.sort_order,p.id`)).rows;
  const groups = (await db.query(`SELECT g.id,g.product_id,g.name,g.kind,g.required,g.sort_order FROM operational_option_groups g
    JOIN operational_products p ON p.id=g.product_id JOIN product_categories c ON c.id=p.category_id
    ${publicOnly ? "WHERE p.visible AND c.active" : ""} ORDER BY g.sort_order,g.id`)).rows;
  const options = (await db.query(`SELECT o.id,o.product_id,o.group_id,o.name,o.price_ore,o.available,o.sort_order FROM operational_product_options o
    JOIN operational_products p ON p.id=o.product_id JOIN product_categories c ON c.id=p.category_id
    ${publicOnly ? "WHERE o.available AND p.visible AND c.active" : ""} ORDER BY o.sort_order,o.id`)).rows;
  for (const group of groups) group.options = options.filter(option => option.group_id === group.id);
  for (const product of products) product.groups = groups.filter(group => group.product_id === product.id);
  return { categories, products };
}

export function registerCatalogRoutes({ route, pool, transaction, trustedMutation, deny }) {
  route("get", "/menu/catalog", null, async (_req, res) => res.json(await readCatalog(pool)));
  route("get", "/admin/catalog", ["manager"], async (_req, res) => res.json(await readCatalog(pool, { publicOnly: false })));
  route("get", "/admin/catalog/audit", ["manager"], async (_req, res) => {
    res.json({ changes: (await pool.query("SELECT id,actor_account_id,entity_type,entity_id,action,before_data,after_data,created_at FROM catalog_audit ORDER BY id DESC LIMIT 200")).rows });
  });
  async function write(req, res, entity, schema, table, columns, creating) {
    if (!trustedMutation(req)) throw deny(403, "Forbidden");
    const input = schema.parse(req.body);
    if (!creating && !Object.keys(input).length) throw deny(400, "No changes supplied");
    const entityId = creating ? input.id : id.parse(req.params.id);
    const changes = columns.filter(([key]) => Object.hasOwn(input, key));
    const result = await transaction(pool, async db => {
      const before = creating ? null : (await db.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [entityId])).rows[0];
      if (!creating && !before) throw deny(404, "Not found");
      let after;
      if (creating) {
        const names = ["id", ...changes.map(([, column]) => column)];
        const values = [entityId, ...changes.map(([key]) => input[key])];
        after = (await db.query(`INSERT INTO ${table}(${names.join(",")}) VALUES(${values.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`, values)).rows[0];
      } else {
        const values = changes.map(([key]) => input[key]);
        after = (await db.query(`UPDATE ${table} SET ${changes.map(([, column], i) => `${column}=$${i + 2}`).join(",")}${table === "operational_products" ? ",updated_at=now()" : ""} WHERE id=$1 RETURNING *`, [entityId, ...values])).rows[0];
      }
      await db.query("INSERT INTO catalog_audit(actor_account_id,entity_type,entity_id,action,before_data,after_data) VALUES($1,$2,$3,$4,$5,$6)",
        [req.operator.id, entity, entityId, creating ? "create" : "update", before ? JSON.stringify(before) : null, JSON.stringify(after)]);
      return after;
    });
    res.status(creating ? 201 : 200).json({ item: result });
  }
  const kinds = [
    ["categories", "category", "product_categories", categoryInput, categoryUpdate, [["name","name"],["sortOrder","sort_order"],["active","active"]]],
    ["products", "product", "operational_products", productInput, productUpdate, [["categoryId","category_id"],["name","name"],["description","description"],["priceOre","price_ore"],["imageUrl","image_url"],["sortOrder","sort_order"],["visible","visible"],["available","available"]]],
    ["groups", "option_group", "operational_option_groups", groupInput, groupUpdate, [["productId","product_id"],["name","name"],["kind","kind"],["required","required"],["sortOrder","sort_order"]]],
    ["options", "option", "operational_product_options", optionInput, optionUpdate, [["productId","product_id"],["groupId","group_id"],["name","name"],["priceOre","price_ore"],["available","available"],["sortOrder","sort_order"]]],
  ];
  for (const [path, entity, table, createSchema, updateSchema, columns] of kinds) {
    route("post", `/admin/catalog/${path}`, ["manager"], (req, res) => write(req, res, entity, createSchema, table, columns, true));
    route("put", `/admin/catalog/${path}/:id`, ["manager"], (req, res) => write(req, res, entity, updateSchema, table, columns, false));
  }
}
