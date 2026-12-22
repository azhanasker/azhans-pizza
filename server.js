// The "waiter" of the app: hands out the menu, takes orders, and passes them to the kitchen.
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const openStore = require("./store");

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const MENU_FILE = process.env.MENU_FILE || path.join(__dirname, "menu.json");

// Changes whenever a photo changes, so phones fetch the new one instead of a saved copy.
const PHOTO_DIR = path.join(__dirname, "public", "photos");
const photoVersion = Math.round(Math.max(0, ...fs.readdirSync(PHOTO_DIR).map((f) => fs.statSync(path.join(PHOTO_DIR, f)).mtimeMs)));

// Changes whenever the menu page itself changes, so a page left open knows it is out of date.
const pageVersion = crypto.createHash("sha256").update(fs.readFileSync(path.join(__dirname, "public", "order.html"))).digest("hex").slice(0, 12);

// ---------- Settings ----------
const settings = JSON.parse(fs.readFileSync(path.join(__dirname, "settings.json"), "utf8"));
const kitchenPassword = process.env.KITCHEN_PASSWORD || settings.kitchenPassword;
const qrSecret = process.env.QR_SECRET || settings.qrSecret;
const ownerPin = (process.env.OWNER_PIN || "").trim(); // only ever kept in Render's settings, never in a file here
const ownerPinProblem = /^\d{4,12}$/.test(ownerPin) ? ""
  : `Editing and deleting are locked. ${ownerPin ? "OWNER_PIN in Render must be 4 to 12 digits, with nothing else." : "Add OWNER_PIN in Render first."}`;
const publicAddress = (process.env.PUBLIC_ADDRESS || settings.publicAddress || "").replace(/\/+$/, "");
const tableCount = Number(settings.numberOfTables);
if (!kitchenPassword || !qrSecret || !Number.isInteger(tableCount) || tableCount < 1) {
  console.error("settings.json needs a kitchenPassword, a qrSecret and a whole numberOfTables.");
  process.exit(1);
}

// ---------- Menu: read again whenever menu.json changes ----------
let menu = null;
let menuStamp = "";
let menuProblem = "";

function checkMenu(m) {
  const names = new Set();
  if (!Array.isArray(m.sections)) throw new Error('"sections" is missing');
  for (const section of m.sections) {
    if (!section.name || !Array.isArray(section.items)) throw new Error("a section needs a name and items");
    for (const item of section.items) {
      if (typeof item.name !== "string" || !item.name) throw new Error(`an item in "${section.name}" has no name`);
      if (typeof item.price !== "number" || !(item.price >= 0)) throw new Error(`"${item.name}" needs a price that is a plain number`);
      if (names.has(item.name)) throw new Error(`"${item.name}" is on the menu twice`);
      names.add(item.name);
    }
  }
  return m;
}

function getMenu() {
  try {
    const stat = fs.statSync(MENU_FILE);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (stamp !== menuStamp) {
      menuStamp = stamp;
      menu = checkMenu(JSON.parse(fs.readFileSync(MENU_FILE, "utf8")));
      menuProblem = "";
    }
  } catch (err) {
    // Keep serving the last good menu, and tell the kitchen screen what is wrong.
    menuProblem = err.message;
  }
  return menu;
}
if (!getMenu()) {
  console.error(`menu.json has a mistake: ${menuProblem}`);
  process.exit(1);
}

// ---------- Orders, customers and menu changes: see store.js ----------
const store = openStore(DATA_DIR);

// menu.json plus what staff changed on the Menu page: dishes switched off, edited, deleted or added.
async function staffMenu() {
  const rows = await store.menuChanges();
  const base = getMenu();
  const changed = new Map(rows.filter((r) => r.original).map((r) => [r.original, r]));
  const sections = base.sections.map((s) => ({ ...s, items: [] }));
  const names = new Set();
  function put(sectionName, item) {
    if (names.has(item.name)) return;
    names.add(item.name);
    let place = sections.find((s) => s.name === sectionName);
    if (!place) sections.push(place = { name: sectionName, items: [] });
    place.items.push(item);
  }
  const edited = (r, photo) => ({
    name: r.name, price: r.price, veg: r.veg, about: r.about, available: r.available,
    photo: r.photo ? `added/${r.id}-${r.photo}.jpg` : photo,
  });
  const moved = []; // go to the end of their new section
  for (const section of base.sections) {
    for (const item of section.items) {
      const r = changed.get(item.name);
      if (r?.deleted) continue;
      if (!r?.section) put(section.name, { ...item, available: r ? r.available : true });
      else if (r.section === section.name) put(section.name, { ...item, ...edited(r, item.photo) });
      else moved.push([r.section, { ...item, ...edited(r, item.photo) }]);
    }
  }
  for (const r of rows) if (!r.original) moved.push([r.section, edited(r)]);
  for (const [section, item] of moved) put(section, item);
  return { ...base, sections };
}

// Customers never see a dish that is switched off, or a section with nothing in it.
async function customerMenu() {
  const full = await staffMenu();
  const sections = full.sections
    .map((s) => ({ ...s, items: s.items.filter((i) => i.available).map(({ available, ...item }) => item) }))
    .filter((s) => s.items.length);
  return { ...full, sections };
}

// ---------- Helpers ----------
class Refusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const safeEqual = (a, b) => {
  const hash = (s) => crypto.createHash("sha256").update(String(s)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};
// Each table's link ends in a code, so nobody can order for another table by changing the number.
const tableCode = (n) => crypto.createHmac("sha256", qrSecret).update(`table-${n}`).digest("hex").slice(0, 10);

function readTable(key) {
  const [number, code] = String(key || "").split("-");
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1 || n > tableCount || !safeEqual(code, tableCode(n))) {
    throw new Refusal(404, "This table link isn't valid. Please scan the QR code on your table again.");
  }
  return n;
}

async function requireKitchen(req) {
  if (safeEqual(req.headers["x-kitchen-password"] || "", encodeURIComponent(kitchenPassword))) return;
  await new Promise((r) => setTimeout(r, 700)); // slows down guessing
  throw new Refusal(401, "That password isn't right.");
}

// Editing and deleting also need the owner's PIN. A PIN is short, so guessing stops after a few tries.
const PIN_TRIES = 5;
const PIN_PAUSE = 5 * 60 * 1000;
let wrongPins = 0;
let pinPausedUntil = 0;
function requireOwner(req) {
  if (ownerPinProblem) throw new Refusal(403, ownerPinProblem);
  const wait = Math.ceil((pinPausedUntil - Date.now()) / 60000);
  if (wait > 0) throw new Refusal(429, `Too many wrong PINs. Please try again in ${wait} minute${wait === 1 ? "" : "s"}.`);
  if (safeEqual(req.headers["x-owner-pin"] || "", ownerPin)) { wrongPins = 0; return; }
  if (++wrongPins >= PIN_TRIES) {
    wrongPins = 0;
    pinPausedUntil = Date.now() + PIN_PAUSE;
    throw new Refusal(429, "Wrong owner PIN. That was too many tries, so please wait 5 minutes.");
  }
  const left = PIN_TRIES - wrongPins;
  throw new Refusal(403, `Wrong owner PIN. Nothing was changed. ${left} ${left === 1 ? "try" : "tries"} left.`);
}

function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Refusal(413, "That is too big to send.")); req.resume(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!body || typeof body !== "object") throw new Error();
        resolve(body);
      } catch { reject(new Refusal(400, "The app sent something we couldn't read.")); }
    });
    req.on("error", reject);
  });
}

function wifiAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list) if (net.family === "IPv4" && !net.internal) return net.address;
  }
  return "localhost";
}

const customerView = (o) => ({ id: o.id, number: o.number, status: o.status, lines: o.lines, total: o.total, placedAt: o.placedAt });

// Optional. Accepts the usual ways of writing an Indian mobile number, and keeps one form of it.
function readPhone(text) {
  const digits = String(text || "").replace(/[\s().-]/g, "");
  if (!digits) return null;
  const match = /^(?:\+?91|0)?([6-9]\d{9})$/.exec(digits);
  if (!match) throw new Refusal(400, "Please check your mobile number. It should have 10 digits. You can also leave it empty.");
  return "+91" + match[1];
}

// ---------- Taking an order ----------
async function placeOrder(body) {
  const table = readTable(body.table);
  const id = String(body.id || "");
  if (!/^[a-z0-9-]{16,64}$/i.test(id)) throw new Refusal(400, "The order is missing its reference.");

  // A phone on weak Wi-Fi may send the same order twice. The kitchen must only see it once.
  const orders = await store.orders();
  const already = orders.find((o) => o.id === id);
  if (already) return already;

  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 60) throw new Refusal(400, "Your order is empty.");
  const items = new Map((await staffMenu()).sections.flatMap((s) => s.items).map((i) => [i.name, i]));
  const seen = new Set();
  let cents = 0;
  const lines = body.lines.map((line) => {
    const item = items.get(line?.name);
    if (!item || item.soldOut || !item.available) throw new Refusal(409, `Sorry, ${item ? item.name : "one of your dishes"} is no longer available. Please check your order.`);
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > 20 || seen.has(item.name)) throw new Refusal(400, "Please choose between 1 and 20 of each dish.");
    seen.add(item.name);
    cents += Math.round(item.price * 100) * line.qty;
    return { name: item.name, qty: line.qty, price: item.price };
  });
  // Prices always come from the menu, never from the phone.
  const total = cents / 100;
  if (body.total !== total) throw new Refusal(409, "A price has just changed. Please check the new total and order again.");

  const now = Date.now();
  if (orders.filter((o) => o.table === table && now - o.placedAt < 5 * 60 * 1000).length >= 10) {
    throw new Refusal(429, "There have been a lot of orders from this table. Please ask a member of staff.");
  }
  const order = { id, table, lines, total, note: String(body.note || "").trim().slice(0, 200) };
  if (store.keepsCustomers) order.phone = readPhone(body.phone);
  return saved(store.place(order));
}

// Turns a database failure into a message people can act on.
const saved = (work) => work.catch((err) => {
  if (err instanceof Refusal) throw err;
  throw new Refusal(503, "We couldn't save that. Please try again, or tell a member of staff.");
});

// ---------- Adding or editing a dish ----------
const tidy = (text) => String(text || "").replace(/\s+/g, " ").trim();

async function saveDish(body) {
  const was = body.was ? String(body.was) : null; // its name until now, when editing
  const { sections } = await staffMenu();
  const dishes = sections.flatMap((s) => s.items);
  if (was && !dishes.some((i) => i.name === was)) throw goneFromMenu();

  const name = tidy(body.name);
  if (!name || name.length > 60) throw new Refusal(400, "Please give the item a name of up to 60 letters.");
  const about = tidy(body.about);
  if (about.length > 120) throw new Refusal(400, "Please keep the description under 120 letters.");
  const { price, veg, section } = body;
  if (typeof price !== "number" || !(price > 0 && price <= 100000) || Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) {
    throw new Refusal(400, "Please give a price in rupees, such as 249.");
  }
  if (typeof veg !== "boolean") throw new Refusal(400, "Please choose veg or non-veg.");
  if (!sections.some((s) => s.name === section)) throw new Refusal(400, "Please choose where it goes on the menu.");
  const photo = body.photo ? Buffer.from(String(body.photo), "base64") : null; // an edited dish may keep its photo
  if (photo ? photo.length < 100 || photo.readUIntBE(0, 3) !== 0xffd8ff : !was) throw new Refusal(400, "Please choose a photo.");

  const taken = new Refusal(409, `"${name}" is already on the menu. Please use another name.`);
  if (dishes.some((i) => i.name !== was && i.name.toLowerCase() === name.toLowerCase())) throw taken;
  await saved(store.saveItem(was, { name, about, price, veg, section, photo }).catch((err) => {
    throw err.code === "23505" ? taken : err;
  }));
}
const goneFromMenu = () => new Refusal(404, "That item isn't on the menu any more. Please refresh this page.");

// ---------- What each web address does ----------
async function api(req, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === "GET /api/menu") {
    const table = readTable(url.searchParams.get("table"));
    const shown = await customerMenu();
    const version = pageVersion + crypto.createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 12);
    return { table, menu: shown, photoVersion, askPhone: store.keepsCustomers, version };
  }
  if (route === "POST /api/orders") return customerView(await placeOrder(await readBody(req)));
  if (route === "GET /api/orders") {
    const ids = (url.searchParams.get("ids") || "").split(",").slice(0, 20);
    return (await store.orders()).filter((o) => ids.includes(o.id)).map(customerView);
  }

  // Says only whether the database works, so it is safe for anyone to see.
  if (route === "GET /api/health") {
    await store.menuChanges();
    return { database: await store.health(), menuPage: store.menuProblem() || "ready", ownerPin: ownerPinProblem || "ready" };
  }

  if (route === "GET /api/kitchen") {
    await requireKitchen(req);
    getMenu();
    const orders = await store.orders();
    return {
      now: Date.now(),
      restaurant: menu.restaurant,
      menuProblem,
      databaseProblem: store.problem(),
      open: orders.filter((o) => o.status !== "done").sort((a, b) => a.placedAt - b.placedAt),
      done: orders.filter((o) => o.status === "done").sort((a, b) => b.changedAt - a.changedAt).slice(0, 12),
    };
  }
  if (route === "POST /api/kitchen/status") {
    await requireKitchen(req);
    const { id, status } = await readBody(req);
    if (!["new", "cooking", "done"].includes(status)) throw new Refusal(400, "Unknown status.");
    if (!(await saved(store.setStatus(String(id), status)))) throw new Refusal(404, "That order wasn't found.");
    return { ok: true };
  }
  if (url.pathname.startsWith("/api/staff/menu")) {
    await requireKitchen(req);
    const onMenu = async (name) => {
      if (!(await staffMenu()).sections.some((s) => s.items.some((i) => i.name === name))) throw goneFromMenu();
    };
    if (route === "POST /api/staff/menu/available") {
      const { name, available } = await readBody(req);
      await onMenu(name);
      if (typeof available !== "boolean") throw new Refusal(400, "Please choose on or off.");
      await saved(store.setAvailable(name, available));
    } else if (route === "POST /api/staff/menu/delete") {
      requireOwner(req);
      const { name } = await readBody(req);
      await onMenu(name);
      await saved(store.deleteItem(name));
    } else if (route === "POST /api/staff/menu/items") {
      const body = await readBody(req, 1000000);
      if (body.was) requireOwner(req); // adding a new dish needs only the kitchen password
      await saveDish(body);
    } else if (route === "POST /api/staff/menu/owner") {
      requireOwner(req);
      return { ok: true };
    } else if (route !== "GET /api/staff/menu") throw new Refusal(404, "Not found.");
    return { menu: await staffMenu(), photoVersion, problem: store.menuProblem(), ownerPinProblem };
  }
  if (route === "GET /api/tables") {
    await requireKitchen(req);
    const host = req.headers.host || "";
    const onThisComputer = /^(localhost|127\.0\.0\.1)(:|$)/.test(host);
    const scheme = String(req.headers["x-forwarded-proto"] || "http").split(",")[0];
    const base = publicAddress || (onThisComputer ? `http://${wifiAddress()}:${PORT}` : `${scheme}://${host}`);
    return {
      restaurant: getMenu().restaurant,
      base,
      tables: Array.from({ length: tableCount }, (_, i) => ({ number: i + 1, link: `${base}/t/${i + 1}-${tableCode(i + 1)}` })),
    };
  }
  throw new Refusal(404, "Not found.");
}

const pages = { "/": "home.html", "/kitchen": "kitchen.html", "/qr": "qr.html", "/menu": "menu.html" };
const files = { "/style.css": "text/css", "/common.js": "text/javascript", "/qrcode.js": "text/javascript" };

function send(res, status, type, body, cache = "no-store") {
  res.writeHead(status, {
    "Content-Type": type.startsWith("image/") ? type : `${type}; charset=utf-8`,
    "Cache-Control": cache,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://app");
    if (url.pathname.startsWith("/api/")) return send(res, 200, "application/json", JSON.stringify(await api(req, url)));
    const photo = /^\/photos\/([a-z0-9-]+\.jpg)$/.exec(url.pathname);
    if (photo) {
      const file = path.join(PHOTO_DIR, photo[1]);
      if (!fs.existsSync(file)) return send(res, 404, "text/plain", "Photo not found.");
      return send(res, 200, "image/jpeg", fs.readFileSync(file), "public, max-age=86400");
    }
    const added = /^\/photos\/added\/(\d{1,15})-(\d{1,9})\.jpg$/.exec(url.pathname);
    if (added) {
      const [id, version] = [Number(added[1]), Number(added[2])];
      const current = (await store.menuChanges()).some((r) => r.id === id && r.photo === version);
      const image = current && await store.photo(id, version);
      if (!image) return send(res, 404, "text/plain", "Photo not found.");
      return send(res, 200, "image/jpeg", image, "public, max-age=86400");
    }
    const page = url.pathname.startsWith("/t/") ? "order.html" : pages[url.pathname];
    const file = page || (files[url.pathname] && url.pathname.slice(1));
    if (!file) return send(res, 404, "text/plain", "Page not found.");
    send(res, 200, page ? "text/html" : files[url.pathname], fs.readFileSync(path.join(__dirname, "public", file)));
  } catch (err) {
    if (!(err instanceof Refusal)) console.error(err);
    send(res, err.status || 500, "application/json", JSON.stringify({
      error: err instanceof Refusal ? err.message : "Something went wrong. Please tell a member of staff.",
    }));
  }
});

server.listen(PORT, () => {
  console.log(`\nThe ordering app is running.\n
  Kitchen screen:  http://localhost:${PORT}/kitchen
  QR codes:        http://localhost:${PORT}/qr
  Password for both is in settings.json (kitchenPassword).\n
To stop the app, press Control and C together.\n`);
});
