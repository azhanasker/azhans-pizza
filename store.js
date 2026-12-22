// Where orders are kept: in Supabase (an online database) when it is set up,
// otherwise in a file on this computer, which is fine for testing.
const fs = require("fs");
const path = require("path");

const DAY = 24 * 60 * 60 * 1000;

function fileStore(folder) {
  const file = path.join(folder, "orders.json");
  let orders = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];

  function save(next) {
    fs.mkdirSync(folder, { recursive: true });
    // Write a new file, then swap it in, so a crash cannot leave half a file.
    fs.writeFileSync(file + ".tmp", JSON.stringify(next, null, 1));
    fs.renameSync(file + ".tmp", file);
    orders = next;
  }

  return {
    keepsCustomers: false,
    health: async () => "not set up",
    problem: () => "",
    orders: async () => orders,
    async place({ phone, ...details }) {
      const now = Date.now();
      const number = orders.reduce((max, o) => Math.max(max, o.number), 0) + 1;
      const order = { ...details, number, status: "new", placedAt: now, changedAt: now };
      save([...orders.filter((o) => now - o.placedAt < 30 * DAY), order]);
      return order;
    },
    async setStatus(id, status) {
      const found = orders.find((o) => o.id === id);
      if (!found) return null;
      const changed = { ...found, status, changedAt: Date.now() };
      save(orders.map((o) => (o.id === id ? changed : o)));
      return changed;
    },
  };
}

// Finds the database's address in what was pasted, including the link of the project's page on supabase.com.
function databaseAddress(text) {
  const project = /supabase\.com\/dashboard\/project\/([a-z0-9]{15,})/.exec(text);
  if (project) return `https://${project[1]}.supabase.co`;
  return text.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
}

function supabaseStore(address, key) {
  const base = databaseAddress(address);
  const REFRESH = 15 * 1000;
  let orders = []; // a copy in memory, so the kitchen screen doesn't ask the database every 3 seconds
  let refreshedAt = 0;
  let refreshing = null;
  let changes = 0;
  let problem = "";
  let reason = ""; // short and safe to show: never includes the key or what was sent

  async function run(name, input = {}) {
    const headers = { "Content-Type": "application/json", apikey: key };
    if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`; // Supabase's older kind of key
    reason = "no answer";
    try {
      const response = await fetch(`${base}/rest/v1/rpc/${name}`, {
        method: "POST", headers, body: JSON.stringify(input), signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) {
        const { code, message } = await response.json().catch(() => ({}));
        reason = `answer ${response.status} ${code || ""}`.trim();
        throw new Error(`answer ${response.status} ${code || ""} ${message || ""}`.trim());
      }
      const result = await response.json();
      problem = reason = "";
      return result;
    } catch (err) {
      problem = "The app can't reach the database, so new orders may not come through. Take orders at the table until this message goes away.";
      console.error(`Database, ${name}: ${err.message}`); // never includes what was sent
      throw err;
    }
  }

  const remember = (order) => { orders = [...orders.filter((o) => o.id !== order.id), order]; };

  async function change(name, input) {
    changes++;
    try {
      const order = await run(name, input);
      if (order) remember(order);
      return order;
    } finally { changes++; }
  }

  function refresh() {
    refreshing ??= (async () => {
      const before = changes;
      try {
        const latest = await run("recent_orders");
        // If an order came in meanwhile, this answer may be missing it, so wait for the next one.
        if (before === changes) { orders = latest; refreshedAt = Date.now(); }
      } catch { /* the kitchen screen shows the problem */ } finally { refreshing = null; }
    })();
    return refreshing;
  }

  return {
    keepsCustomers: true,
    async health() {
      await this.orders();
      if (!problem) return "connected";
      const hints = [
        !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(base) && "SUPABASE_URL is not a project address",
        !/^(sb_secret_|eyJ)/.test(key) && "SUPABASE_SECRET_KEY is not a secret key",
      ].filter(Boolean);
      return `not connected: ${[reason, ...hints].join(", ")}`;
    },
    problem: () => problem,
    async orders() {
      if (Date.now() - refreshedAt > REFRESH) {
        const update = refresh();
        if (!refreshedAt) await update; // just started: wait for the saved orders
      }
      return orders;
    },
    // Trying twice is safe, because the database counts each order reference once.
    place: (order) => change("place_order", { new_order: order }).catch(() => change("place_order", { new_order: order })),
    setStatus: (id, status) => change("set_order_status", { order_id: id, new_status: status }),
  };
}

module.exports = function openStore(folder) {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY } = process.env;
  if (SUPABASE_URL && SUPABASE_SECRET_KEY) return supabaseStore(SUPABASE_URL.trim(), SUPABASE_SECRET_KEY.trim());
  if (SUPABASE_URL || SUPABASE_SECRET_KEY) console.error("Supabase needs both SUPABASE_URL and SUPABASE_SECRET_KEY. Saving to a file for now.");
  return fileStore(folder);
};
