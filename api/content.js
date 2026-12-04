import { z } from "zod";

const text = max => z.string().trim().max(max);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const image = z.string().max(250).refine(value => !value || /^\/(?:assets\/[\w./-]+|media\/[a-f0-9-]+\.webp)$/.test(value) && !value.includes(".."), "رابط الصورة غير صالح");
const price = z.number().int().min(1).max(10000000);
const dish = z.object({ id, name: text(80).min(1), description: text(320), image, priceOre: price, categoryId: id, available: z.boolean() });
const bundle = dish.extend({ items: z.array(z.object({ dishId: id, quantity: z.number().int().min(1).max(100) })).min(1).max(30) });
const offer = z.object({ id, targetId: id, targetType: z.enum(["dish", "bundle"]), priceOre: price, startsAt: z.iso.datetime(), endsAt: z.iso.datetime(), enabled: z.boolean() });
export const siteSchema = z.object({
  homeTagline: text(160), homeButton: text(45), homeLogo: image,
  aboutTitle: text(60), aboutIntro: text(160), historyTitle: text(60), historyText: text(650),
  foodText: text(450), foodImage: image, invitationText: text(160),
  highlights: z.array(z.object({ title: text(50), text: text(160) })).length(4),
  timeline: z.array(z.object({ title: text(50), text: text(160) })).length(3),
  contactTitle: text(60), contactIntro: text(180), phone: text(40).regex(/^[+\d\s()-]*$/),
  email: z.email().max(160), address: text(180),
});
export const contentSchema = z.object({
  categories: z.array(z.object({ id, name: text(60).min(1), image })).min(1).max(30),
  dishes: z.array(dish).max(500), bundles: z.array(bundle).max(100), offers: z.array(offer).max(100), site: siteSchema,
}).superRefine((value, ctx) => {
  const error = message => ctx.addIssue({ code: "custom", message });
  for (const list of [value.categories, value.dishes, value.bundles, value.offers]) if (new Set(list.map(x => x.id)).size !== list.length) error("يوجد معرّف مكرر");
  if (new Set([...value.dishes, ...value.bundles].map(x => x.id)).size !== value.dishes.length + value.bundles.length) error("معرّفات الوجبات والباكيجات يجب أن تكون مختلفة");
  for (const item of [...value.dishes, ...value.bundles]) if (!value.categories.some(c => c.id === item.categoryId)) error("اختر قسماً صالحاً لكل وجبة وباكيج");
  for (const item of value.bundles) {
    if (new Set(item.items.map(x => x.dishId)).size !== item.items.length) error("اجمع كمية الصنف في سطر واحد داخل الباكيج");
    if (item.items.some(x => !value.dishes.some(d => d.id === x.dishId))) error("أحد أصناف الباكيج غير موجود");
  }
  for (const item of value.offers) {
    const target = (item.targetType === "dish" ? value.dishes : value.bundles).find(x => x.id === item.targetId);
    if (!target || item.priceOre >= target.priceOre) error("سعر العرض يجب أن يكون أقل من السعر الأصلي لوجبة أو باكيج موجود");
    if (Date.parse(item.endsAt) <= Date.parse(item.startsAt)) error("نهاية العرض يجب أن تكون بعد بدايته");
  }
});

export const initialContent = {
  categories: [
    ["offers", "Erbjudanden"], ["chicken-shawarma", "Kycklingshawarma"], ["meat-shawarma", "Köttshawarma"],
    ["falafel", "Falafel"], ["kebab", "Kebab"], ["grill", "Grillrätter"], ["grilled-chicken", "Grillad kyckling"],
    ["crispy-broasted", "Crispy & Broasted kyckling"], ["manaqish", "Manakish"], ["sfiha", "Sfiha"],
    ["pizza", "Pizza"], ["fries", "Pommes frites"], ["salads", "Sallader"], ["drinks", "Drycker"], ["sauces", "Såser"],
  ].map(([id, name]) => ({ id, name, image: id === "pizza" ? "/assets/hero-pizza.webp" : id === "drinks" ? "/assets/hero-coke.webp" : "" })),
  dishes: [], bundles: [], offers: [],
  site: {
    homeTagline: "Utsökt shawarma med en smak du aldrig glömmer.", homeButton: "Se menyn & beställ", homeLogo: "/assets/alibaba-logo-transparent.png",
    aboutTitle: "Om oss", aboutIntro: "Från en liten början 2017… till Alibaba idag.",
    historyTitle: "Sedan 2017", historyText: "Vi började med en liten restaurang 2017. Tack vare våra gästers förtroende och Alibabas framgång flyttade vi till större lokaler, och vi fortsätter att utvecklas varje dag.",
    foodText: "Vi serverar utsökt shawarma och nylagade rätter med hög kvalitet och snabb service. Ät hos oss eller ta med maten.",
    foodImage: "/assets/hero-shawarma.webp", invitationText: "Sedan 2017… och vår historia fortsätter.",
    highlights: [{ title: "Snabb service", text: "Din mat blir snabbt klar." }, { title: "Unik smak", text: "Våra egna recept." }, { title: "Prisvärt", text: "Kvalitet till ett bra pris." }, { title: "Lagat med kärlek", text: "Vi bryr oss om varje måltid." }],
    timeline: [{ title: "2017", text: "Starten i en liten restaurang." }, { title: "Vi växte", text: "Våra gästers förtroende växte." }, { title: "Alibaba idag", text: "Större lokaler och fortsatt utveckling." }],
    contactTitle: "Kontakta oss", contactIntro: "Vi hjälper dig gärna och svarar på dina frågor.", phone: "011103358", email: "Blodan17@gmail.com", address: "Stockholmsvägen 18",
  },
};

export function publicContent(content, now = Date.now()) {
  const dishes = content.dishes.filter(x => x.available);
  const bundles = content.bundles.filter(x => x.available && x.items.every(row => dishes.some(d => d.id === row.dishId)));
  const offers = content.offers.filter(x => x.enabled && Date.parse(x.startsAt) <= now && Date.parse(x.endsAt) > now
    && (x.targetType === "dish" ? dishes : bundles).some(p => p.id === x.targetId));
  return { ...content, dishes, bundles, offers };
}

export function imageReferences(content) {
  const found = new Set();
  const visit = value => { if (typeof value === "string" && value.startsWith("/media/")) found.add(value); else if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === "object") Object.values(value).forEach(visit); };
  visit(content); return found;
}
