// Vanilla JS SPA. Talks only to the gateway (/api/*), never to services directly.
const state = {
  token: localStorage.getItem('token'),
  user: JSON.parse(localStorage.getItem('user') || 'null'),
  products: [],
  cart: new Map(), // productId -> quantity
  view: 'shop',
};

const $ = (sel) => document.querySelector(sel);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && state.token && !path.startsWith('/users/login')) {
    setSession(null, null);
    toast('Session expired, please log in again', true);
  }
  if (!res.ok) {
    const details = data?.details ? ` (${Object.values(data.details).filter((v) => typeof v === 'string').join(', ')})` : '';
    throw new Error((data?.error || `HTTP ${res.status}`) + details);
  }
  return { data, res };
}

function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${isError ? 'error' : ''}`;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 3500);
}

function setSession(token, user) {
  state.token = token;
  state.user = user;
  if (token) {
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(user));
  } else {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    state.cart.clear();
    state.view = 'shop';
    setAuthMode(false); // always come back to the login form, not "create account"
  }
  render();
}

// ---------- Auth ----------
let registering = false;
function setAuthMode(reg) {
  registering = reg;
  $('#nameRow').hidden = !reg;
  $('#nameRow input').required = reg;
  $('#authSubmit').textContent = reg ? 'Create account' : 'Log in';
  $('#showLogin').classList.toggle('on', !reg);
  $('#showRegister').classList.toggle('on', reg);
}
$('#showLogin').onclick = () => setAuthMode(false);
$('#showRegister').onclick = () => setAuthMode(true);

$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = { email: f.get('email'), password: f.get('password') };
  if (registering) body.name = f.get('name');
  try {
    const { data } = await api(registering ? '/users/register' : '/users/login', { method: 'POST', body });
    e.target.reset();
    setSession(data.token, data.user);
    toast(registering ? `Welcome, ${data.user.name}!` : `Logged in as ${data.user.name}`);
  } catch (err) {
    toast(err.message, true);
  }
};

$('#logoutBtn').onclick = async () => {
  try { await api('/users/logout', { method: 'POST' }); } catch { /* token may already be invalid */ }
  setSession(null, null);
};

// ---------- Navigation ----------
document.querySelectorAll('.tab').forEach((b) => {
  b.onclick = () => { state.view = b.dataset.view; render(); };
});

function render() {
  const loggedIn = !!state.token;
  $('#authView').hidden = loggedIn;
  $('#nav').hidden = !loggedIn;
  $('#logoutBtn').hidden = !loggedIn;
  $('#whoami').textContent = loggedIn ? `${state.user.name} (${state.user.role})` : '';
  $('#adminTab').hidden = !(loggedIn && state.user.role === 'admin');
  for (const v of ['shop', 'orders', 'notifications', 'admin']) {
    $(`#${v}View`).hidden = !loggedIn || state.view !== v;
  }
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  if (!loggedIn) return;
  ({ shop: loadProducts, orders: loadOrders, notifications: loadNotifications, admin: loadAdmin })[state.view]();
  refreshUnread();
}

// ---------- Shop ----------
async function loadProducts() {
  try {
    const { data, res } = await api('/products');
    state.products = data;
    $('#cacheInfo').textContent = `served from ${res.headers.get('x-cache') === 'HIT' ? 'Redis cache' : 'Postgres'}`;
    renderProducts();
    renderCart();
  } catch (err) { toast(err.message, true); }
}

function renderProducts() {
  $('#products').innerHTML = state.products.map((p) => `
    <div class="card product" data-id="${p.id}">
      <div class="pname">${esc(p.name)}</div>
      <div class="muted">${esc(p.description)}</div>
      <div class="prow">
        <span class="price">${money(p.priceCents)}</span>
        <span class="stock ${p.stock === 0 ? 'out' : ''}">${p.stock === 0 ? 'Out of stock' : `${p.stock} in stock`}</span>
      </div>
      <button class="add" ${p.stock === 0 ? 'disabled' : ''}>Add to cart</button>
    </div>`).join('');
  document.querySelectorAll('.product .add').forEach((btn) => {
    btn.onclick = () => {
      const id = Number(btn.closest('.product').dataset.id);
      const p = state.products.find((x) => x.id === id);
      const q = (state.cart.get(id) || 0) + 1;
      if (q > p.stock) return toast(`Only ${p.stock} of ${p.name} available`, true);
      state.cart.set(id, q);
      renderCart();
    };
  });
}

function renderCart() {
  const rows = [...state.cart.entries()].map(([id, q]) => ({ p: state.products.find((x) => x.id === id), q })).filter((r) => r.p);
  $('#cartItems').innerHTML = rows.length
    ? rows.map(({ p, q }) => `<li><span>${esc(p.name)} × ${q}</span><span>${money(p.priceCents * q)} <button class="ghost small rm" data-id="${p.id}">✕</button></span></li>`).join('')
    : '<li class="muted">Cart is empty</li>';
  $('#cartTotal').textContent = money(rows.reduce((s, { p, q }) => s + p.priceCents * q, 0));
  $('#checkoutBtn').disabled = rows.length === 0;
  document.querySelectorAll('.rm').forEach((b) => { b.onclick = () => { state.cart.delete(Number(b.dataset.id)); renderCart(); }; });
}

$('#checkoutBtn').onclick = async () => {
  const items = [...state.cart.entries()].map(([productId, quantity]) => ({ productId, quantity }));
  $('#checkoutBtn').disabled = true;
  try {
    const { data } = await api('/orders', { method: 'POST', body: { items }, headers: { 'idempotency-key': crypto.randomUUID() } });
    state.cart.clear();
    toast(`Order #${data.id} placed — ${money(data.totalCents)}`);
    await loadProducts();
    setTimeout(refreshUnread, 500);
  } catch (err) {
    toast(err.message, true);
    renderCart();
  }
};

// ---------- Orders ----------
async function loadOrders() {
  try {
    const { data } = await api('/orders');
    $('#orders').innerHTML = data.length ? data.map((o) => `
      <div class="card order">
        <div class="orow">
          <strong>Order #${o.id}</strong>
          <span class="pill ${o.status}">${o.status}</span>
          <span class="muted">${new Date(o.createdAt).toLocaleString()}</span>
          <strong>${money(o.totalCents)}</strong>
          ${o.status === 'confirmed' ? `<button class="ghost small cancel" data-id="${o.id}">Cancel</button>` : ''}
        </div>
        <ul class="list compact">${o.items.map((i) => `<li><span>${esc(i.name)} × ${i.quantity}</span><span>${money(i.unitPriceCents * i.quantity)}</span></li>`).join('')}</ul>
      </div>`).join('') : '<p class="muted">No orders yet.</p>';
    document.querySelectorAll('.cancel').forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/orders/${b.dataset.id}/cancel`, { method: 'POST' });
          toast(`Order #${b.dataset.id} cancelled`);
          loadOrders();
          setTimeout(refreshUnread, 500);
        } catch (err) { toast(err.message, true); }
      };
    });
  } catch (err) { toast(err.message, true); }
}

// ---------- Notifications ----------
async function loadNotifications() {
  try {
    const { data } = await api('/notifications');
    $('#notifications').innerHTML = data.length ? data.map((n) => `
      <li class="${n.read ? '' : 'unread'}"><span>${esc(n.message)}</span><span class="muted">${new Date(n.createdAt).toLocaleTimeString()}</span></li>`).join('')
      : '<li class="muted">Nothing yet.</li>';
  } catch (err) { toast(err.message, true); }
}
$('#readAllBtn').onclick = async () => {
  await api('/notifications/read-all', { method: 'POST' }).catch((e) => toast(e.message, true));
  loadNotifications();
  refreshUnread();
};

async function refreshUnread() {
  if (!state.token) return;
  try {
    const { data } = await api('/notifications/unread-count');
    $('#unread').textContent = data.count;
    $('#unread').hidden = data.count === 0;
  } catch { /* ignore */ }
}

// ---------- Admin ----------
async function loadAdmin() {
  try {
    const { data } = await api('/users');
    $('#users').innerHTML = data.map((u) => `<li><span>${esc(u.name)} — ${esc(u.email)}</span><span class="pill">${u.role}</span></li>`).join('');
  } catch (err) { toast(err.message, true); }
}
$('#productForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const { data } = await api('/products', {
      method: 'POST',
      body: {
        name: f.get('name'), description: f.get('description'),
        priceCents: Math.round(Number(f.get('price')) * 100), stock: Number(f.get('stock')),
      },
    });
    e.target.reset();
    toast(`Added "${data.name}"`);
  } catch (err) { toast(err.message, true); }
};

// ---------- System status ----------
async function refreshStatus() {
  try {
    const res = await fetch('/api/health');
    const { services } = await res.json();
    $('#status').innerHTML = Object.entries(services)
      .map(([name, s]) => `<span class="dot ${s.status}"></span>${name}`).join(' ');
  } catch {
    $('#status').innerHTML = '<span class="dot down"></span>gateway unreachable';
  }
}

setAuthMode(false);
render();
refreshStatus();
setInterval(refreshStatus, 10000);
setInterval(refreshUnread, 5000);
