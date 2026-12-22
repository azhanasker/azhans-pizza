// The "waiter" of the app: hands out the menu, takes orders, and passes them to the kitchen.
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const MENU_FILE = process.env.MENU_FILE || path.join(__dirname, "menu.json");
const DAY = 24 * 60 * 60 * 1000;

// Changes whenever a photo changes, so phones fetch the new one instead of a saved copy.
const PHOTO_DIR = path.join(__dirname, "public", "photos");
const photoVersion = Math.round(Math.max(0, ...fs.readdirSync(PHOTO_DIR).map((f) => fs.statSync(path.join(PHOTO_DIR, f)).mtimeMs)));

// ---------- Settings ----------
const settings = JSON.parse(fs.readFileSync(path.join(__dirname, "settings.json"), "utf8"));
const kitchenPassword = process.env.KITCHEN_PASSWORD || settings.kitchenPassword;
const qrSecret = process.env.QR_SECRET || settings.qrSecret;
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

// ---------- Orders: kept in memory and saved to a file ----------
let orders = [];
if (fs.existsSync(ORDERS_FILE)) orders = JSON.parse(fs.readFileSync(ORDERS_FILE, "utf8"));

function saveOrders(next) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Write a new file, then swap it in, so a crash cannot leave half a file.
  fs.writeFileSync(ORDERS_FILE + ".tmp", JSON.stringify(next, null, 1));
  fs.renameSync(ORDERS_FILE + ".tmp", ORDERS_FILE);
  orders = next;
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 20000) { reject(new Refusal(413, "That order is too big.")); req.resume(); return; }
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

// ---------- Taking an order ----------
function placeOrder(body) {
  const table = readTable(body.table);
  const id = String(body.id || "");
  if (!/^[a-z0-9-]{16,64}$/i.test(id)) throw new Refusal(400, "The order is missing its reference.");

  // A phone on weak Wi-Fi may send the same order twice. The kitchen must only see it once.
  const already = orders.find((o) => o.id === id);
  if (already) return already;

  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 60) throw new Refusal(400, "Your order is empty.");
  const items = new Map(getMenu().sections.flatMap((s) => s.items).map((i) => [i.name, i]));
  const seen = new Set();
  let cents = 0;
  const lines = body.lines.map((line) => {
    const item = items.get(line?.name);
    if (!item || item.soldOut) throw new Refusal(409, `Sorry, ${item ? item.name : "one of your dishes"} is no longer available. Please check your order.`);
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > 20 || seen.has(item.name)) throw new Refusal(400, "Please choose between 1 and 20 of each dish.");
    seen.add(item.name);
    cents += Math.round(item.price * 100) * line.qty;
    return { name: item.name, qty: line.qty, price: item.price };
  });
  // Prices always come from the menu file, never from the phone.
  const total = cents / 100;
  if (body.total !== total) throw new Refusal(409, "A price has just changed. Please check the new total and order again.");

  const now = Date.now();
  if (orders.filter((o) => o.table === table && now - o.placedAt < 5 * 60 * 1000).length >= 10) {
    throw new Refusal(429, "There have been a lot of orders from this table. Please ask a member of staff.");
  }
  const order = {
    id, table, lines, total,
    number: orders.reduce((max, o) => Math.max(max, o.number), 0) + 1,
    note: String(body.note || "").trim().slice(0, 200),
    status: "new",
    placedAt: now,
    changedAt: now,
  };
  saveOrders([...orders.filter((o) => now - o.placedAt < 30 * DAY), order]);
  return order;
}

// ---------- What each web address does ----------
async function api(req, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === "GET /api/menu") {
    const table = readTable(url.searchParams.get("table"));
    return { table, menu: getMenu(), photoVersion };
  }
  if (route === "POST /api/orders") return customerView(placeOrder(await readBody(req)));
  if (route === "GET /api/orders") {
    const ids = (url.searchParams.get("ids") || "").split(",").slice(0, 20);
    return orders.filter((o) => ids.includes(o.id)).map(customerView);
  }

  if (route === "GET /api/kitchen") {
    await requireKitchen(req);
    getMenu();
    return {
      now: Date.now(),
      restaurant: menu.restaurant,
      menuProblem,
      open: orders.filter((o) => o.status !== "done").sort((a, b) => a.placedAt - b.placedAt),
      done: orders.filter((o) => o.status === "done").sort((a, b) => b.changedAt - a.changedAt).slice(0, 12),
    };
  }
  if (route === "POST /api/kitchen/status") {
    await requireKitchen(req);
    const { id, status } = await readBody(req);
    if (!["new", "cooking", "done"].includes(status)) throw new Refusal(400, "Unknown status.");
    if (!orders.some((o) => o.id === id)) throw new Refusal(404, "That order wasn't found.");
    saveOrders(orders.map((o) => (o.id === id ? { ...o, status, changedAt: Date.now() } : o)));
    return { ok: true };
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

const pages = { "/": "home.html", "/kitchen": "kitchen.html", "/qr": "qr.html" };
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
