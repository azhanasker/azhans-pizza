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
let app, tables;

async function start() {
  app = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, PORT: port, DATA_DIR: dir, MENU_FILE: menuFile, KITCHEN_PASSWORD: "secret", QR_SECRET: "test" },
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
