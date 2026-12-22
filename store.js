// Where orders are kept: in Supabase (an online database) when it is set up,
// otherwise in a file on this computer, which is fine for testing.
const fs = require("fs");
const path = require("path");

const DAY = 24 * 60 * 60 * 1000;

// One row per dish that staff changed. "original" is its name in menu.json, and is empty for a dish staff added.
// Rows without a section only switch a dish on or off. This also fills in what older rows don't have.
const menuRow = (row) => ({ original: row.section ? null : row.name, deleted: false, about: "", photo: row.section ? 1 : null, ...row });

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

  const menuFile = path.join(folder, "menu-changes.json");
  let items = fs.existsSync(menuFile) ? JSON.parse(fs.readFileSync(menuFile, "utf8")).map(menuRow) : [];
  const photoFile = (id) => path.join(folder, `menu-photo-${id}.jpg`);

  // "was" is the dish's name until now. Without it, this is a new dish.
  function saveItem(was, details) {
    const old = items.find((i) => i.name === was);
    const item = { ...(old || menuRow({ id: items.reduce((max, i) => Math.max(max, i.id), 0) + 1, name: was, original: was || null, available: true, section: null, photo: null })), ...details };
    saveItems([...items.filter((i) => i !== old), item]);
    return item;
  }
  function saveItems(next) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(menuFile + ".tmp", JSON.stringify(next, null, 1));
    fs.renameSync(menuFile + ".tmp", menuFile);
    items = next;
  }

  return {
    keepsCustomers: false,
    health: async () => "not set up",
    menuProblem: () => "",
    menuChanges: async () => items,
    async setAvailable(name, available) { saveItem(name, { available }); },
    async saveItem(was, { photo, ...details }) {
      const item = saveItem(was, details);
      if (!photo) return;
      fs.writeFileSync(photoFile(item.id), photo);
      saveItem(item.name, { photo: (item.photo || 0) + 1 });
    },
    async deleteItem(name) {
      const item = saveItem(name, {});
      if (item.original) saveItem(name, { deleted: true, name: `${name} (deleted ${item.id})` });
      else saveItems(items.filter((i) => i.id !== item.id));
    },
    photo: async (id) => (fs.existsSync(photoFile(id)) ? fs.readFileSync(photoFile(id)) : null),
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

  // Asks the database to run one of the functions in database-setup.sql.
  async function ask(name, input = {}) {
    const headers = { "Content-Type": "application/json", apikey: key };
    if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`; // Supabase's older kind of key
    const response = await fetch(`${base}/rest/v1/rpc/${name}`, {
      method: "POST", headers, body: JSON.stringify(input), signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) {
      const { code, message } = await response.json().catch(() => ({}));
      const short = `answer ${response.status} ${code || ""}`.trim();
      throw Object.assign(new Error(`${short} ${message || ""}`.trim()), { short, code });
    }
    return response.json();
  }

  async function run(name, input) {
    try {
      const result = await ask(name, input);
      problem = reason = "";
      return result;
    } catch (err) {
      reason = err.short || "no answer";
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

  // ---------- Menu switches and added dishes ----------
  let items = [];
  let itemsAt = 0;
  let itemsLoaded = false;
  let itemsWaiting = null;
  let menuProblem = "";
  let queue = Promise.resolve();
  let oldDatabase = false;   // true until the newest database-setup.sql has been run
  const photos = new Map(); // dish id -> its newest photo, so each is fetched only once
  const ONE_STEP = "One step is left: run the newest database-setup.sql in Supabase. Until then, not every change here can be saved.";

  // Menu work happens one piece at a time, so an older answer can never replace a newer one.
  function menuWork(name, input) {
    const job = queue.then(async () => {
      try {
        const rows = await ask(name, input);
        if (name === "menu_rows" || (rows[0] && "deleted" in rows[0])) oldDatabase = false;
        items = rows.map(menuRow);
        menuProblem = oldDatabase ? ONE_STEP : "";
      } catch (err) {
        if (err.code === "23505") throw err; // the name is taken: not a fault
        oldDatabase ||= err.code === "PGRST202";
        menuProblem = oldDatabase ? ONE_STEP : "The app can't reach the database, so changes here can't be saved right now.";
        console.error(`Database, ${name}: ${err.message}`);
        throw err;
      } finally { itemsAt = Date.now(); }
    });
    queue = job.catch(() => {});
    return job;
  }

  return {
    keepsCustomers: true,
    menuProblem: () => menuProblem,
    async menuChanges() {
      if (Date.now() - itemsAt > REFRESH) {
        // After a failure, the last known switches stay in use.
        itemsWaiting ??= menuWork("menu_rows")
          .catch((err) => err.code === "PGRST202" && menuWork("menu_changes")) // an older database: keep its switches working
          .catch(() => {}).finally(() => { itemsWaiting = null; itemsLoaded = true; });
      }
      if (!itemsLoaded) await itemsWaiting; // just started: wait for the saved switches
      return items;
    },
    setAvailable: (name, available) => menuWork("set_item_available", { item_name: name, is_available: available }),
    saveItem: (was, { photo, ...item }) => menuWork("save_menu_item", { was, item, photo_base64: photo ? photo.toString("base64") : null }),
    deleteItem: (name) => menuWork("delete_menu_item", { item_name: name }),
    async photo(id, version) {
      if (photos.get(id)?.version !== version) {
        const text = await ask("menu_photo", { photo_item: id });
        if (!text) return null;
        photos.set(id, { version, image: Buffer.from(text, "base64") });
      }
      return photos.get(id).image;
    },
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
