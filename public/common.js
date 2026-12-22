// Small helpers shared by every page.

// Builds a page element. Text is always inserted as plain text, never as code.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

async function call(address, options = {}) {
  let response;
  try {
    response = await fetch(address, { ...options, signal: AbortSignal.timeout(15000) });
  } catch {
    throw Object.assign(new Error("No connection."), { offline: true });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { status: response.status });
  return data;
}

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private browsing */ } },
};

// ---------- Password for the kitchen screen and the QR page ----------
const staffCall = (address, options = {}) => call(address, {
  ...options,
  headers: { ...options.headers, "x-kitchen-password": encodeURIComponent(store.get("kitchenPassword", window.typedPassword || "")) },
});

// Shows the password box, then calls onOpen with the first good answer.
function askPassword(address, onOpen) {
  const input = el("input", { type: "password", id: "password", autocomplete: "current-password", required: true });
  const problem = el("p", { className: "problem", role: "alert" });
  const form = el("form", {
    className: "login",
    onsubmit: async (event) => {
      event.preventDefault();
      window.typedPassword = input.value.trim();
      store.set("kitchenPassword", window.typedPassword);
      try {
        const data = await staffCall(address);
        form.remove();
        onOpen(data);
      } catch (err) { problem.textContent = err.message; }
    },
  },
  el("h1", {}, "Staff only"),
  el("label", { htmlFor: "password" }, "Kitchen password"),
  input,
  el("button", { className: "primary" }, "Open"),
  problem);
  document.body.append(form);
  input.focus();
}
