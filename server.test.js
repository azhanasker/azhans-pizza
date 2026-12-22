// Automatic checks. Run with: npm test
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-"));
const menuFile = path.join(dir, "menu.json");
const menuText = JSON.stringify({ restaurant: "Test", currency: "₹", sections: [{ name: "Food", items: [
  { name: "Soup", price: 10.1 }, { name: "Bread", price: 5 }, { name: "Fish", price: 9, soldOut: true }] }] });
const port = 3987;
const site = `http://localhost:${port}`;
const staff = { "x-kitchen-password": "secret" };
const owner = { ...staff, "x-owner-pin": "482913" };
let pin = "482913";
let app, tables;

async function start() {
  app = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, PORT: port, DATA_DIR: dir, MENU_FILE: menuFile, KITCHEN_PASSWORD: "secret", QR_SECRET: "test", OWNER_PIN: pin },
  });
  await new Promise((resolve) => app.stdout.once("data", resolve));
}
const stop = () => new Promise((resolve) => { app.once("exit", resolve); app.kill(); });
const key = (n) => tables[n - 1].link.split("/t/")[1];
const get = async (p, headers) => { const r = await fetch(site + p, { headers }); return { status: r.status, body: await r.json() }; };
const post = async (p, body, headers) => { const r = await fetch(site + p, { method: "POST", headers, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const order = (id, extra) => ({ id: id.padEnd(20, "0"), table: key(1), total: 25.2, lines: [{ name: "Soup", qty: 2 }, { name: "Bread", qty: 1 }], ...extra });

before(async () => { fs.writeFileSync(menuFile, menuText); await start(); tables = (await get("/api/tables", staff)).body.tables; });
after(async () => { await stop(); fs.rmSync(dir, { recursive: true }); });

test("an order reaches the kitchen with its table number, only once", async () => {
  assert.equal((await post("/api/orders", order("a1", { table: key(7), note: "no salt" }))).status, 200);
  assert.equal((await post("/api/orders", order("a1", { table: key(7) }))).status, 200);
  const { open } = (await get("/api/kitchen", staff)).body;
  assert.equal(open.length, 1);
  assert.equal(open[0].table, 7);
  assert.equal(open[0].total, 25.2);
  assert.equal(open[0].note, "no salt");
});
test("orders that don't add up are refused", async () => {
  assert.equal((await post("/api/orders", order("b1", { total: 1 }))).status, 409);
  assert.equal((await post("/api/orders", order("b2", { lines: [{ name: "Fish", qty: 1 }], total: 9 }))).status, 409);
  assert.equal((await post("/api/orders", order("b3", { lines: [{ name: "Soup", qty: -1 }] }))).status, 400);
  assert.equal((await post("/api/orders", order("b4", { lines: [] }))).status, 400);
  assert.equal((await post("/api/orders", order("b5", { table: "2-" + key(1).split("-")[1] }))).status, 404);
});
test("customers can't open staff pages' data", async () => {
  assert.equal((await get("/api/kitchen")).status, 401);
  assert.equal((await get("/api/tables")).status, 401);
  assert.equal((await post("/api/kitchen/status", { id: "x", status: "done" })).status, 401);
  assert.equal((await get("/api/staff/menu")).status, 401);
  assert.equal((await post("/api/staff/menu/available", { name: "Soup", available: false })).status, 401);
  assert.equal((await post("/api/staff/menu/items", {})).status, 401);
  assert.equal((await post("/api/staff/menu/delete", { name: "Soup" })).status, 401);
  assert.equal((await fetch(site + "/settings.json")).status, 404);
  assert.equal((await fetch(site + "/data/orders.json")).status, 404);
});
test("orders survive a restart and can be finished", async () => {
  await stop(); await start();
  const { open } = (await get("/api/kitchen", staff)).body;
  assert.equal(open.length, 1);
  await post("/api/kitchen/status", { id: open[0].id, status: "done" }, staff);
  const later = (await get("/api/kitchen", staff)).body;
  assert.equal(later.open.length, 0);
  assert.equal(later.done.length, 1);
});
test("a mistake in the menu file keeps the old menu and warns the kitchen", async () => {
  fs.writeFileSync(menuFile, "{ oops");
  assert.equal((await get("/api/menu?table=" + key(1))).body.menu.restaurant, "Test");
  assert.ok((await get("/api/kitchen", staff)).body.menuProblem);
  fs.writeFileSync(menuFile, menuText);
  assert.equal((await get("/api/kitchen", staff)).body.menuProblem, "");
});
test("one table can't flood the kitchen", async () => {
  const results = [];
  for (let i = 0; i < 11; i++) results.push((await post("/api/orders", order(`f${i}x`, { table: key(3) }))).status);
  assert.equal(results[9], 200);
  assert.equal(results[10], 429);
});
test("a dish switched off disappears for customers, also after a restart", async () => {
  const names = async () => (await get("/api/menu?table=" + key(1))).body.menu.sections.flatMap((s) => s.items).map((i) => i.name);
  const flip = (name, available) => post("/api/staff/menu/available", { name, available }, staff);
  assert.equal((await flip("Soup", false)).status, 200);
  assert.deepEqual(await names(), ["Bread", "Fish"]);
  const refused = await post("/api/orders", order("g1", { table: key(4) }));
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Soup/);
  await stop(); await start();
  assert.deepEqual(await names(), ["Bread", "Fish"]);
  await flip("Soup", true);
  assert.deepEqual(await names(), ["Soup", "Bread", "Fish"]);
  assert.equal((await flip("Nothing", false)).status, 404);
});
test("staff can add a dish, and mistakes are refused", async () => {
  const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200)]);
  const dish = { name: "Cake", price: 49.5, veg: true, section: "Food", photo: photo.toString("base64") };
  const add = async (extra) => (await post("/api/staff/menu/items", { ...dish, ...extra }, staff)).status;
  for (const wrong of [{ name: " " }, { price: 0 }, { price: "49" }, { veg: undefined }, { photo: "aGVsbG8=" }, { section: "Shoes" }]) assert.equal(await add(wrong), 400);
  assert.equal(await add({ name: "soup" }), 409);
  assert.equal(await add(), 200);
  assert.equal(await add(), 409);
  await stop(); await start();
  const cake = (await get("/api/menu?table=" + key(1))).body.menu.sections[0].items.find((i) => i.name === "Cake");
  assert.equal(cake.price, 49.5);
  assert.equal(cake.veg, true);
  const image = await fetch(`${site}/photos/${cake.photo}`);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), photo);
  assert.equal((await post("/api/orders", order("h1", { table: key(5), total: 99, lines: [{ name: "Cake", qty: 2 }] }))).status, 200);
});
test("staff can edit and delete any dish, and past orders keep what was ordered", async () => {
  const menu = async () => (await get("/api/menu?table=" + key(1))).body.menu.sections.flatMap((s) => s.items);
  const save = async (body) => (await post("/api/staff/menu/items", { price: 12, veg: true, section: "Food", ...body }, owner)).status;
  const remove = async (name) => (await post("/api/staff/menu/delete", { name }, owner)).status;
  const before = (await get("/api/kitchen", staff)).body;

  assert.equal(await save({ was: "Soup", name: "Tomato soup", about: "Hot" }), 200);
  assert.equal(await save({ was: "Cake", name: "Cake", price: 60 }), 200); // keeps its photo
  assert.equal(await save({ was: "Cake", name: "bread" }), 409);
  assert.equal(await save({ was: "Soup", name: "Soup" }), 404);
  await stop(); await start();
  let now = await menu();
  assert.deepEqual(now.map((i) => [i.name, i.price]), [["Tomato soup", 12], ["Bread", 5], ["Fish", 9], ["Cake", 60]]);
  assert.equal((await fetch(`${site}/photos/${now[3].photo}`)).status, 200);

  assert.equal(await remove("Tomato soup"), 200);
  assert.equal(await remove("Bread"), 200);
  assert.equal(await remove("Cake"), 200);
  assert.equal(await remove("Cake"), 404);
  await stop(); await start();
  assert.deepEqual((await menu()).map((i) => i.name), ["Fish"]);
  assert.equal(await save({ name: "Bread", photo: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200)]).toString("base64") }), 200);
  assert.deepEqual((await menu()).map((i) => [i.name, i.price]), [["Fish", 9], ["Bread", 12]]);
  assert.deepEqual((await get("/api/kitchen", staff)).body.open, before.open);
});
test("editing and deleting need the owner PIN, switches and adding don't", async () => {
  const edit = (headers) => post("/api/staff/menu/items", { was: "Fish", name: "Fish", price: 1, veg: false, section: "Food" }, headers);
  const remove = (headers) => post("/api/staff/menu/delete", { name: "Fish" }, headers);
  const wrong = { ...staff, "x-owner-pin": "111111" };
  assert.equal((await post("/api/staff/menu/available", { name: "Fish", available: true }, staff)).status, 200);
  assert.equal((await edit(staff)).status, 403);
  assert.match((await remove(wrong)).body.error, /Wrong owner PIN/);
  assert.equal((await remove({ "x-owner-pin": pin })).status, 401); // the PIN alone is not enough
  assert.equal((await post("/api/staff/menu/owner", {}, owner)).status, 200); // a right PIN starts the count again
  for (let i = 0; i < 4; i++) assert.equal((await remove(wrong)).status, 403);
  assert.equal((await remove(wrong)).status, 429);
  assert.equal((await remove(owner)).status, 429); // paused, even for the right PIN
  const fish = (await get("/api/staff/menu", staff)).body.menu.sections[0].items.find((i) => i.name === "Fish");
  assert.equal(fish.price, 9);

  for (const bad of ["", "12", "abcd"]) { // not set up properly: locked, never open
    await stop(); pin = bad; await start();
    const answer = await remove({ ...staff, "x-owner-pin": bad });
    assert.equal(answer.status, 403);
    assert.match(answer.body.error, /OWNER_PIN/);
    assert.equal((await post("/api/staff/menu/available", { name: "Fish", available: true }, staff)).status, 200);
  }
});
