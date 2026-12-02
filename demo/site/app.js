// Small Goods: a tiny store, kept entirely in this browser (localStorage), so
// every fresh browser is a fresh shopper — which is what lets anyone run its
// end-to-end tests against the hosted copy without stepping on each other.

const PASSWORD = 'smallgoods-demo';

const PRODUCTS = [
  { id: 1, name: 'Stoneware mug', category: 'mugs', price: 18, blurb: 'Glazed by hand, holds a proper cup.' },
  { id: 2, name: 'Enamel camp mug', category: 'mugs', price: 14, blurb: 'Light, tough, chips with character.' },
  { id: 3, name: 'Dot-grid notebook', category: 'notebooks', price: 12, blurb: '160 pages, lies flat.' },
  { id: 4, name: 'Pocket notebook', category: 'notebooks', price: 6, blurb: 'Three-pack, fits a back pocket.' },
];
const CATEGORIES = { mugs: 'Mugs', notebooks: 'Notebooks' };

const store = {
  read: (key, empty) => JSON.parse(localStorage.getItem(`sg.${key}`) ?? 'null') ?? empty,
  write: (key, value) => localStorage.setItem(`sg.${key}`, JSON.stringify(value)),
  get user() { return this.read('user', null); },
  get cart() { return this.read('cart', []); },
  get orders() { return this.read('orders', []); },
  get credit() { return this.read('credit', 0); },
};

const $ = (sel) => document.querySelector(sel);
const money = (n) => `$${n.toFixed(2)}`;
const product = (id) => PRODUCTS.find((p) => p.id === Number(id));
const lastSegment = () => location.pathname.split('/').filter(Boolean).at(-1);
const total = (items) => items.reduce((sum, i) => sum + product(i.id).price * i.qty, 0);

function header() {
  const user = store.user;
  const count = store.cart.reduce((n, i) => n + i.qty, 0);
  $('header').innerHTML = `
    <a class="brand" href="/">Small Goods</a>
    <nav aria-label="Main">
      ${user ? `<a href="/shop">Shop</a> <a href="/cart">Cart (${count})</a> <a href="/orders">Orders</a> <a href="/account">Account</a>
        <button type="button" id="sign-out">Sign out</button>` : '<a href="/login">Sign in</a>'}
    </nav>`;
  $('#sign-out')?.addEventListener('click', () => { localStorage.clear(); location.href = '/'; });
}

/** Pages behind the sign-in send you there first. */
function signedIn() {
  if (store.user) return true;
  location.replace('/login');
  return false;
}

const pages = {
  home() {
    const user = store.user;
    $('main').innerHTML = user
      ? `<h1>Welcome back, ${user.email.split('@')[0]}</h1><p>Good things, small batches.</p><p><a href="/shop">Browse the shop</a></p>`
      : `<h1>Small Goods</h1><p>Good things, small batches.</p><p><a href="/login">Sign in to shop</a></p>`;
  },

  login() {
    $('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const email = $('#email').value.trim();
      if (!email || $('#password').value !== PASSWORD) {
        $('#error').textContent = 'That email and password don’t match.';
        return;
      }
      store.write('user', { email });
      location.href = '/';
    });
  },

  shop() {
    if (!signedIn()) return;
    $('main').innerHTML = `<h1>Shop</h1><ul class="tiles">${Object.entries(CATEGORIES)
      .map(([slug, name]) => `<li><a href="/category/${slug}">${name}</a></li>`).join('')}</ul>`;
  },

  category() {
    if (!signedIn()) return;
    const slug = lastSegment();
    if (!CATEGORIES[slug]) { $('main').innerHTML = '<h1>Not found</h1>'; return; }
    $('main').innerHTML = `<h1>${CATEGORIES[slug]}</h1><ul class="tiles">${PRODUCTS.filter((p) => p.category === slug)
      .map((p) => `<li><a href="/products/${p.id}">${p.name}</a> <span>${money(p.price)}</span></li>`).join('')}</ul>`;
  },

  product() {
    if (!signedIn()) return;
    const p = product(lastSegment());
    if (!p) { $('main').innerHTML = '<h1>Not found</h1>'; return; }
    $('main').innerHTML = `<h1>${p.name}</h1><p>${p.blurb}</p><p class="price">${money(p.price)}</p>
      <button type="button" id="add">Add to cart</button> <p id="added" role="status"></p>`;
    $('#add').addEventListener('click', () => {
      const cart = store.cart;
      const line = cart.find((i) => i.id === p.id);
      if (line) line.qty += 1; else cart.push({ id: p.id, qty: 1 });
      store.write('cart', cart);
      $('#added').textContent = `Added ${p.name} to your cart.`;
      header();
    });
  },

  cart() {
    if (!signedIn()) return;
    const cart = store.cart;
    $('main').innerHTML = cart.length
      ? `<h1>Your cart</h1><ul>${cart.map((i) => `<li>${product(i.id).name} × ${i.qty} — ${money(product(i.id).price * i.qty)}</li>`).join('')}</ul>
         <p class="price">Total ${money(total(cart))}</p><p><a class="button" href="/checkout">Check out</a></p>`
      : `<h1>Your cart</h1><p>Your cart is empty.</p><p><a href="/shop">Browse the shop</a></p>`;
  },

  checkout() {
    if (!signedIn()) return;
    const cart = store.cart;
    if (!cart.length) { location.replace('/cart'); return; }
    $('#summary').textContent = `${cart.reduce((n, i) => n + i.qty, 0)} item(s), ${money(Math.max(0, total(cart) - store.credit))}`;
    $('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const orders = store.orders;
      const id = 1001 + orders.length;
      orders.push({ id, items: cart, total: Math.max(0, total(cart) - store.credit), shipTo: $('#name').value, returned: false });
      store.write('orders', orders);
      store.write('cart', []);
      store.write('credit', 0);
      location.href = `/orders/${id}`;
    });
  },

  orders() {
    if (!signedIn()) return;
    const orders = store.orders;
    $('main').innerHTML = `<h1>Orders</h1>${orders.length
      ? `<ul>${orders.map((o) => `<li><a href="/orders/${o.id}">Order #${o.id}</a> — ${money(o.total)}${o.returned ? ' (return requested)' : ''}</li>`).join('')}</ul>`
      : '<p>No orders yet.</p>'}`;
  },

  order() {
    if (!signedIn()) return;
    const orders = store.orders;
    const o = orders.find((x) => x.id === Number(lastSegment()));
    if (!o) { $('main').innerHTML = '<h1>Order not found</h1>'; return; }
    $('main').innerHTML = `<h1>Order #${o.id}</h1><p role="status">Thanks${o.shipTo ? `, ${o.shipTo}` : ''} — your order is confirmed.</p>
      <ul>${o.items.map((i) => `<li>${product(i.id).name} × ${i.qty}</li>`).join('')}</ul><p class="price">Paid ${money(o.total)}</p>
      ${o.returned ? '<p id="returned">Return requested.</p>' : '<button type="button" id="return">Request a return</button> <p id="returned" role="status"></p>'}`;
    $('#return')?.addEventListener('click', () => {
      o.returned = true;
      store.write('orders', orders);
      $('#return').remove();
      $('#returned').textContent = 'Return requested.';
    });
  },

  account() {
    if (!signedIn()) return;
    $('#who').textContent = store.user.email;
    $('#balance').textContent = money(store.credit);
    $('form').addEventListener('submit', (e) => {
      e.preventDefault();
      // Gift card codes arrive by email; this one is printed on the card.
      if ($('#code').value.trim().toUpperCase() !== 'SMALL-25') {
        $('#gift-status').textContent = 'That code isn’t valid.';
        return;
      }
      store.write('credit', store.credit + 25);
      $('#balance').textContent = money(store.credit);
      $('#gift-status').textContent = 'Gift card applied: $25.00 credit.';
    });
  },
};

header();
pages[document.body.dataset.page]?.();
