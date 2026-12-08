// Browser test: drives the real frontend in headless Chrome against the running stack.
//   GATEWAY_URL=http://localhost:8080 node --test ui.test.js
// Needs `npm i -D playwright && npx playwright install chromium` (or set CHROME_PATH / PW_CHANNEL=chrome).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const GW = process.env.GATEWAY_URL || 'http://localhost:8080';
const SHOTS = process.env.SCREENSHOT_DIR;
let browser;
let page;
const errors = [];

before(async () => {
  browser = await chromium.launch({
    channel: process.env.PW_CHANNEL || undefined,
    executablePath: process.env.CHROME_PATH || undefined,
  });
  page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
});
after(async () => browser && browser.close());

const shot = (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
const stockOf = async (name) => page.locator('.product', { hasText: name }).locator('.stock').innerText();

test('customer journey: register → shop → order → notifications → cancel → logout', async () => {
  await page.goto(GW);
  await page.waitForSelector('#status .dot.up');
  assert.equal(await page.locator('#status .dot.up').count(), 5, 'status bar shows 5 healthy components');

  // Register
  await page.click('#showRegister');
  const email = `ui-${Date.now()}@test.local`;
  await page.fill('input[name=name]', 'Menna UI');
  await page.fill('input[name=email]', email);
  await page.fill('input[name=password]', 'secret123');
  await page.click('#authSubmit');
  await page.waitForSelector('#shopView:not([hidden]) .product');
  assert.match(await page.innerText('#whoami'), /Menna UI \(customer\)/);
  assert.equal(await page.locator('#adminTab').isHidden(), true, 'customers do not see admin tab');
  await shot('1-shop');

  // Add to cart and order
  const name = 'Wireless Mouse';
  const before = parseInt(await stockOf(name), 10);
  const card = page.locator('.product', { hasText: name });
  await card.locator('.add').click();
  await card.locator('.add').click();
  await page.locator('.product', { hasText: 'USB-C Hub' }).locator('.add').click();
  assert.match(await page.innerText('#cartItems'), /Wireless Mouse × 2/);
  assert.equal(await page.innerText('#cartTotal'), '$115.00');
  await page.click('#checkoutBtn');
  await page.waitForFunction(() => /placed|stock|error/i.test(document.querySelector('#toast').textContent));
  const toastText = await page.innerText('#toast');
  assert.match(toastText, /Order #\d+ placed — \$115\.00/);
  const orderId = toastText.match(/#(\d+)/)[1];
  await page.waitForFunction((n) => {
    const el = [...document.querySelectorAll('.product')].find((p) => p.textContent.includes(n));
    return el && el.querySelector('.stock').textContent;
  }, name);
  assert.equal(parseInt(await stockOf(name), 10), before - 2, 'stock updated in UI after order (cache invalidated)');
  assert.match(await page.innerText('#cartItems'), /Cart is empty/);
  await shot('2-after-order');

  // Notifications badge (async via Redis Streams)
  await page.waitForFunction(() => Number(document.querySelector('#unread').textContent) >= 2, null, { timeout: 10000 });
  await page.click('.tab[data-view=notifications]');
  await page.waitForSelector('#notifications li.unread');
  const notes = await page.innerText('#notifications');
  assert.match(notes, /Welcome, Menna UI!/);
  assert.match(notes, new RegExp(`Order #${orderId} confirmed: 3 item\\(s\\), total \\$115\\.00`));
  await shot('3-notifications');
  await page.click('#readAllBtn');
  await page.waitForFunction(() => document.querySelector('#unread').hidden);

  // Orders tab + cancel
  await page.click('.tab[data-view=orders]');
  await page.waitForSelector('.order');
  assert.match(await page.innerText('.order'), new RegExp(`Order #${orderId}[\\s\\S]*confirmed`));
  await page.click(`.cancel[data-id="${orderId}"]`);
  await page.waitForSelector('.pill.cancelled');
  await shot('4-orders-cancelled');
  await page.click('.tab[data-view=shop]');
  await page.waitForFunction(([n, s]) => {
    const el = [...document.querySelectorAll('.product')].find((p) => p.textContent.includes(n));
    return el && parseInt(el.querySelector('.stock').textContent, 10) === s;
  }, [name, before]);

  // Logout
  await page.click('#logoutBtn');
  await page.waitForSelector('#authView:not([hidden])');
  assert.equal(await page.evaluate(() => localStorage.getItem('token')), null);
});

test('admin journey: add product → visible in shop', async () => {
  await page.fill('input[name=email]', 'admin@shop.local');
  await page.fill('input[name=password]', 'admin123');
  await page.click('#authSubmit');
  await page.waitForSelector('#adminTab:not([hidden])');
  await page.click('#adminTab');
  await page.waitForSelector('#users li');
  assert.match(await page.innerText('#users'), /admin@shop\.local/);
  const pname = `UI Lamp ${Date.now()}`;
  await page.fill('#productForm input[name=name]', pname);
  await page.fill('#productForm input[name=description]', 'Added from the browser test');
  await page.fill('#productForm input[name=price]', '19.99');
  await page.fill('#productForm input[name=stock]', '7');
  await page.click('#productForm button');
  await page.waitForFunction((n) => document.querySelector('#toast').textContent.includes(n), pname);
  await shot('5-admin');
  await page.click('.tab[data-view=shop]');
  const card = page.locator('.product', { hasText: pname });
  await card.waitFor();
  assert.match(await card.innerText(), /\$19\.99[\s\S]*7 in stock/);
});

test('a wrong password shows an error, no JS errors anywhere', async () => {
  await page.click('#logoutBtn');
  await page.fill('input[name=email]', 'admin@shop.local');
  await page.fill('input[name=password]', 'wrong-password');
  await page.click('#authSubmit');
  await page.waitForSelector('.toast.error:not([hidden])');
  assert.match(await page.innerText('#toast'), /invalid email or password/);
  assert.deepEqual(errors.filter((e) => !/401|Failed to load resource/.test(e)), []);
});
