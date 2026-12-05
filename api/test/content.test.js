import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { openStore } from "../store.js";
import { createApp } from "../app.js";
import { initialContent, contentSchema, publicContent } from "../content.js";

const origin = "http://localhost:5173";
async function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "alibaba-admin-test-"));
  const store = openStore(path.join(directory, ".data"));
  const server = createApp(store, options).listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  let cookie="",csrf="";
  const request = async (endpoint,{method="GET",body,authenticated=true,requestOrigin=origin,csrfToken=csrf}={}) => {
    const response=await fetch(base+endpoint,{method,headers:{...(method!=="GET"?{origin:requestOrigin}:{}),...(authenticated&&cookie?{cookie}:{}),...(csrfToken?{"x-csrf-token":csrfToken}:{}),...(body&&!(body instanceof FormData)?{"content-type":"application/json"}:{})},body:body===undefined?undefined:body instanceof FormData?body:JSON.stringify(body)});
    const data=await response.json().catch(()=>null);
    return {response,data};
  };
  const setup=async()=>{
    const r=await request("/api/admin/setup",{method:"POST",body:{token:store.setupToken,email:"owner@example.com",password:"A-strong-test-password-2026"}});
    assert.equal(r.response.status,200);cookie=r.response.headers.get("set-cookie").split(";")[0];csrf=r.data.csrf;return r;
  };
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));store.db.close();assert.ok(directory.startsWith(path.join(tmpdir(),"alibaba-admin-test-")));rmSync(directory,{recursive:true,force:true});});
  return {store,request,setup,base,get cookie(){return cookie;},get csrf(){return csrf;},setAuth:(c,s)=>{cookie=c;csrf=s;}};
}
const meal={id:"chicken",name:"دجاج مع أرز",description:"Grillad kyckling med ris",image:"",priceOre:12900,categoryId:"grilled-chicken",available:true};

test("private content, setup token, cookies, CSRF and same-origin writes",async t=>{
  const f=await fixture(t);
  assert.equal((await f.request("/api/admin/content",{authenticated:false})).response.status,401);
  assert.equal((await f.request("/api/admin/setup",{method:"POST",body:{token:"x".repeat(64),email:"x@example.com",password:"Strong-password-2026"}})).response.status,403);
  const setup=await f.setup();assert.match(setup.response.headers.get("set-cookie"),/HttpOnly/i);assert.match(setup.response.headers.get("set-cookie"),/SameSite=Strict/i);assert.equal(existsSync(f.store.tokenPath),false);
  assert.equal((await f.request("/api/admin/setup",{method:"POST",body:{}})).response.status,409);
  assert.equal((await f.request("/api/admin/content",{method:"PUT",body:{},csrfToken:"bad"})).response.status,403);
  assert.equal((await f.request("/api/admin/content",{method:"PUT",body:{},requestOrigin:"https://evil.example"})).response.status,403);
});
test("draft is private; atomic publish survives reopening SQLite and prevents stale saves",async t=>{
  const f=await fixture(t);await f.setup();
  const content=structuredClone(initialContent);content.dishes=[meal];content.site.homeTagline="Freshly published";
  const saved=await f.request("/api/admin/content",{method:"PUT",body:{revision:1,content}});assert.equal(saved.response.status,200);assert.equal(saved.data.revision,2);
  assert.equal((await f.request("/api/content",{authenticated:false})).data.content.dishes.length,0);
  assert.equal((await f.request("/api/admin/preview")).data.content.dishes[0].name,meal.name);
  assert.equal((await f.request("/api/admin/content",{method:"PUT",body:{revision:1,content}})).response.status,409);
  assert.equal((await f.request("/api/admin/publish",{method:"POST",body:{revision:1}})).response.status,409);
  assert.equal((await f.request("/api/admin/publish",{method:"POST",body:{revision:2}})).response.status,200);
  const live=(await f.request("/api/content",{authenticated:false})).data;assert.equal(live.content.dishes[0].name,meal.name);assert.equal(live.managedMenu,true);
  const second=openStore(f.store.directory);assert.equal(second.db.prepare("SELECT published_revision FROM content").get().published_revision,2);second.db.close();
});
test("editors save but cannot publish/manage users; revoked sessions stop immediately",async t=>{
  const f=await fixture(t);await f.setup();const ownerCookie=f.cookie,ownerCsrf=f.csrf;
  assert.equal((await f.request("/api/admin/users",{method:"POST",body:{email:"editor@example.com",password:"Editor-password-2026",role:"editor"}})).response.status,201);
  const editor=await f.request("/api/admin/login",{method:"POST",body:{email:"editor@example.com",password:"Editor-password-2026"},authenticated:false});
  f.setAuth(editor.response.headers.get("set-cookie").split(";")[0],editor.data.csrf);
  assert.equal((await f.request("/api/admin/content",{method:"PUT",body:{revision:1,content:initialContent}})).response.status,200);
  assert.equal((await f.request("/api/admin/publish",{method:"POST",body:{revision:2}})).response.status,403);
  assert.equal((await f.request("/api/admin/users")).response.status,403);
  const editorCookie=f.cookie,editorCsrf=f.csrf;f.setAuth(ownerCookie,ownerCsrf);
  const users=await f.request("/api/admin/users");const editorId=users.data.users.find(x=>x.role==="editor").id;
  assert.equal((await f.request(`/api/admin/users/${editorId}`,{method:"PATCH",body:{active:false}})).response.status,200);
  f.setAuth(editorCookie,editorCsrf);assert.equal((await f.request("/api/admin/content")).response.status,401);
});
test("image upload decodes/resizes actual images; drafts private and published media accessible",async t=>{
  const f=await fixture(t);await f.setup();
  const buffer=await sharp({create:{width:1800,height:1200,channels:3,background:"#d5833c"}}).png().toBuffer();
  const form=new FormData();form.append("image",new Blob([buffer],{type:"image/png"}),"meal.png");
  const upload=await f.request("/api/admin/media",{method:"POST",body:form});assert.equal(upload.response.status,201);
  const url=upload.data.url;assert.equal((await fetch(f.base+url)).status,404);
  const content=structuredClone(initialContent);content.dishes=[{...meal,image:url}];
  await f.request("/api/admin/content",{method:"PUT",body:{revision:1,content}});await f.request("/api/admin/publish",{method:"POST",body:{revision:2}});
  const result=await fetch(f.base+url);assert.equal(result.status,200);const metadata=await sharp(Buffer.from(await result.arrayBuffer())).metadata();assert.equal(metadata.width,1600);assert.equal(metadata.format,"webp");
  const bad=new FormData();bad.append("image",new Blob(["<svg xmlns='http://www.w3.org/2000/svg'><rect width='10' height='10'/></svg>"],{type:"image/png"}),"bad.png");
  assert.equal((await f.request("/api/admin/media",{method:"POST",body:bad})).response.status,400);
});
test("bundles, hidden dishes, offer timing and invalid content are enforced by the server",()=>{
  const content=structuredClone(initialContent);content.dishes=[meal];content.bundles=[{...meal,id:"family",name:"Family",priceOre:19900,items:[{dishId:meal.id,quantity:2}]}];
  content.offers=[{id:"offer",targetId:"family",targetType:"bundle",priceOre:17900,startsAt:"2026-12-01T00:00:00Z",endsAt:"2026-12-10T00:00:00Z",enabled:true}];
  assert.equal(contentSchema.safeParse(content).success,true);
  assert.equal(publicContent(content,Date.parse("2026-12-04")).offers.length,1);
  assert.equal(publicContent(content,Date.parse("2026-12-10")).offers.length,0);
  content.dishes[0].available=false;assert.equal(publicContent(content).bundles.length,0);
  content.offers[0].priceOre=20000;assert.equal(contentSchema.safeParse(content).success,false);
  content.offers=[];content.bundles[0].items[0].dishId="missing";assert.equal(contentSchema.safeParse(content).success,false);
  content.bundles=[];content.dishes[0].name="a".repeat(81);assert.equal(contentSchema.safeParse(content).success,false);
});

test("password reset is email-bound, single-use, hashed at rest and revokes sessions", async t => {
  const delivered = [];
  const f = await fixture(t, { adminOrigin: origin, sendResetEmail: async message => delivered.push(message) });
  await f.setup();
  const unknown = await f.request("/api/admin/forgot-password", { method: "POST", authenticated: false, body: { email: "unknown@example.com" } });
  const known = await f.request("/api/admin/forgot-password", { method: "POST", authenticated: false, body: { email: "owner@example.com" } });
  assert.deepEqual(unknown.data, known.data);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, "owner@example.com");
  const url = new URL(delivered[0].url);
  assert.equal(url.origin, origin);
  assert.equal(url.search, "");
  const token = new URLSearchParams(url.hash.slice(1)).get("reset");
  assert.notEqual(f.store.db.prepare("SELECT token FROM password_resets").get().token, token);
  const reset = () => f.request("/api/admin/reset-password", { method: "POST", authenticated: false, body: { token, password: "New-password-for-owner-2026" } });
  const responses = await Promise.all([reset(), reset()]);
  assert.deepEqual(responses.map(r => r.response.status).sort(), [200, 400]);
  assert.equal((await f.request("/api/admin/content")).response.status, 401);
  assert.equal((await f.request("/api/admin/login", { method: "POST", authenticated: false, body: { email: "owner@example.com", password: "A-strong-test-password-2026" } })).response.status, 401);
  assert.equal((await f.request("/api/admin/login", { method: "POST", authenticated: false, body: { email: "owner@example.com", password: "New-password-for-owner-2026" } })).response.status, 200);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM password_resets").get().n, 0);
});

test("expired and disabled-account reset links cannot change passwords", async t => {
  const delivered = [];
  const f = await fixture(t, { adminOrigin: origin, sendResetEmail: async message => delivered.push(message) });
  await f.setup();
  await f.request("/api/admin/forgot-password", { method: "POST", body: { email: "owner@example.com" } });
  const token = new URLSearchParams(new URL(delivered[0].url).hash.slice(1)).get("reset");
  f.store.db.prepare("UPDATE password_resets SET expires=?").run(Date.now() - 1);
  const reset = () => f.request("/api/admin/reset-password", { method: "POST", body: { token, password: "New-password-for-owner-2026" } });
  assert.equal((await reset()).response.status, 400);
  f.store.db.prepare("UPDATE password_resets SET expires=?").run(Date.now() + 60000);
  f.store.db.prepare("UPDATE users SET active=0").run();
  assert.equal((await reset()).response.status, 400);
});

test("unconfigured email does not claim delivery, and failed delivery discards the token", async t => {
  const f = await fixture(t); await f.setup();
  assert.equal((await f.request("/api/admin/forgot-password", { method: "POST", body: { email: "owner@example.com" } })).response.status, 503);
  const failed = await fixture(t, { adminOrigin: origin, sendResetEmail: async () => { throw Error("provider failed"); } });
  await failed.setup();
  await failed.request("/api/admin/forgot-password", { method: "POST", body: { email: "owner@example.com" } });
  assert.equal(failed.store.db.prepare("SELECT COUNT(*) AS n FROM password_resets").get().n, 0);
  assert.equal(failed.store.db.prepare("SELECT action FROM audit ORDER BY id DESC LIMIT 1").get().action, "password_reset_delivery_failed");
});
