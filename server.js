'use strict';
/* Madd Hatchery — Express storefront with Stripe Checkout. */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const store = require('./db');

const app = express();
const PORT = Number(process.env.PORT || 3200);
const SITE_URL = (process.env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const SHIP_FLAT_CENTS = Number(process.env.SHIP_FLAT_CENTS || 800);
// Shirts only — stickers, mugs and bottles still pay flat-rate shipping.
const APPAREL = new Set(['nickel-tee', 'madd-tee', 'tie-dye']);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || 'maddhatchery@gmail.com';
const stripe = STRIPE_SECRET_KEY ? require('stripe')(STRIPE_SECRET_KEY) : null;
const httpsImages = SITE_URL.startsWith('https://');

const money = (c) => `$${(c / 100).toFixed(2)}`;
const absUrl = (rel) => (rel && rel.startsWith('/') ? SITE_URL + rel : rel);

/* ---- Stripe webhook needs the raw body, so mount it BEFORE json parsing ---- */
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(501).json({ ok: false, message: 'Webhook not configured.' });
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook signature error: ${err.message}`);
  }
  // idempotency: skip if we've already recorded this event id
  const rec = store.recordEvent.run(event.id, event.type);
  if (rec.changes === 0) return res.json({ received: true, duplicate: true });

  if (event.type === 'checkout.session.completed') {
    try { finalizeOrder(event.data.object); } catch (e) { console.error('finalizeOrder failed:', e.message); }
  }
  res.json({ received: true });
});

app.use(express.json({ limit: '14mb' })); // base64 design images arrive via the publisher
app.use(express.urlencoded({ extended: false }));

/* One merch page. /merch.html is canonical; the two pages it replaced keep working.
 *
 * /nickel-ts.html SERVES the page rather than redirecting to it, on purpose: until
 * this change /merch.html was itself a 301 *to* /nickel-ts.html, and browsers cache
 * a 301 with no expiry. Redirecting the other way now would bounce anyone holding
 * that cached hop between the two URLs forever. Serving the same document from both
 * (with rel=canonical in the page) cannot loop. */
const MERCH_PAGE = path.join(__dirname, 'public', 'merch.html');
app.get(['/nickel-ts.html', '/nickel-ts'], (req, res) => res.sendFile(MERCH_PAGE));
app.get(['/drop.html', '/drop', '/tees.html', '/tees'], (req, res) => res.redirect(301, '/merch.html'));

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
const UPLOAD_DIR = path.join(__dirname, 'public', 'assets', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ---------------- helpers ---------------- */
const N8N_ORDER_WEBHOOK = process.env.N8N_ORDER_WEBHOOK || '';

/* ---- merch presentation ----------------------------------------------------
   Everything a card or product page needs to sell a printed thing is derived
   here, once, so every page renders merch from the same data the same way. */

// Category -> what the thing is. Anything not listed is not merch (jams, eggs…).
const KIND = { 'nickel-tee': 'tee', 'madd-tee': 'tee', 'tie-dye': 'tee', mug: 'mug', sticker: 'sticker', bottle: 'bottle' };
const LINES = { madd: 'Madd Hatchery Originals', nickel: "Nickel T's" };
const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL', 'One Size'];

// "barn-owl-bandit-tee" and "barn-owl-bandit-sticker" are one design on two products.
const designOf = (slug) => String(slug).replace(/-(tee|sticker|bottle|mug)$/, '');

// Flat print art, when the repo carries it: public/assets/img/<dir>/<design>.webp.
const ART_DIRS = ['designs', 'drop-2026'];
const artCache = new Map();
function artFor(design) {
  if (!artCache.has(design)) {
    const dir = ART_DIRS.find((d) => fs.existsSync(path.join(__dirname, 'public', 'assets', 'img', d, `${design}.webp`)));
    artCache.set(design, dir ? `/assets/img/${dir}/${design}.webp` : '');
  }
  return artCache.get(design);
}

// Brand line. Tees carry it in their category; a sticker or bottle belongs to
// whichever line its design's tee is in, and house-logo goods are the house line.
function lineOf(p, categoryBySlug) {
  if (!KIND[p.category]) return '';
  if (p.category === 'nickel-tee') return 'nickel';
  if (KIND[p.category] === 'tee') return 'madd';
  return categoryBySlug.get(`${designOf(p.slug)}-tee`) === 'nickel-tee' ? 'nickel' : 'madd';
}

/* The views of one colour, hero first.
   image_url is the hero — the side a card leads with and the picture a basket
   line carries. front_image_url / back_image_url name the sides. Rows published
   before back_image_url existed name only one side; there, a separate front
   means the hero is the back. */
function colourViews(v) {
  const hero = v.image_url || ''; const front = v.front_image_url || ''; const back = v.back_image_url || '';
  const views = [];
  if (back) views.push({ key: 'back', label: 'Back', url: back });
  if (front) views.push({ key: 'front', label: 'Front', url: front });
  if (hero && !views.some((x) => x.url === hero)) {
    const key = front && !back ? 'back' : (back && !front ? 'front' : 'main');
    views.push({ key, label: { back: 'Back', front: 'Front', main: 'Product' }[key], url: hero });
  }
  return views.sort((a, b) => (b.url === hero) - (a.url === hero));
}

// Product enriched with variants (color/size → Printify variant ids + per-color photos).
function publicProduct(p, categoryBySlug) {
  const kind = KIND[p.category] || '';
  const line = lineOf(p, categoryBySlug || new Map());
  const base = {
    id: p.id, slug: p.slug, name: p.name, category: p.category, description: p.description,
    fulfillment_type: p.fulfillment_type, quantity_available: p.quantity_available,
    kind, line, line_label: LINES[line] || '',
    // Same set the checkout uses to zero the shipping rate, so the claim cannot drift from the charge.
    free_shipping: APPAREL.has(p.category),
    art_url: kind ? artFor(designOf(p.slug)) : '',
  };
  const variants = store.listVariants(p.id);
  if (!variants.length) {
    return { ...base, has_variants: false, price_cents: p.price_cents, price_display: money(p.price_cents),
      image_url: p.image_url, in_stock: p.quantity_available > 0 };
  }
  const colors = []; const seen = new Set();
  for (const v of variants) {
    if (!v.color || seen.has(v.color)) continue;
    seen.add(v.color);
    colors.push({ name: v.color, hex: v.color_hex, image_url: v.image_url,
      front_image_url: v.front_image_url || '', back_image_url: v.back_image_url || '', views: colourViews(v) });
  }
  // Shirt sizes in wearing order; anything else ('3" × 3"', '18oz') by its number.
  const rank = (z) => { const i = SIZE_ORDER.indexOf(z); return i >= 0 ? i : SIZE_ORDER.length + (parseFloat(z) || 0); };
  const sizes = [...new Set(variants.map((v) => v.size).filter(Boolean))].sort((a, b) => rank(a) - rank(b));
  const minP = Math.min(...variants.map((v) => v.price_cents));
  const heroView = (colors[0] && colors[0].views[0] && colors[0].views[0].key) || 'main';
  return {
    ...base, has_variants: true, price_cents: minP, price_display: money(minP),
    price_from: variants.some((v) => v.price_cents !== minP),
    hero_view: heroView,
    image_url: (colors[0] && colors[0].image_url) || p.image_url, in_stock: true, colors, sizes,
    variants: variants.map((v) => ({ printify_variant_id: v.printify_variant_id, color: v.color, color_hex: v.color_hex, size: v.size, price_cents: v.price_cents, price_display: money(v.price_cents), image_url: v.image_url })),
  };
}

// The whole public catalog, each product knowing its brand line.
function publicCatalog() {
  const rows = store.listActiveProducts.all();
  const categoryBySlug = new Map(rows.map((r) => [r.slug, r.category]));
  return rows.map((r) => publicProduct(r, categoryBySlug));
}

function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((i) => ({ product_id: Number(i.product_id), printify_variant_id: i.printify_variant_id != null ? Number(i.printify_variant_id) : null, quantity: Math.max(0, parseInt(i.quantity, 10) || 0) }))
    .filter((i) => Number.isInteger(i.product_id) && i.product_id > 0 && i.quantity > 0);
}

/* Validate a cart. Variant items (color/size) resolve to a Printify variant + its price; plain items clamp to stock. */
function buildQuote(rawItems) {
  const items = normalizeItems(rawItems);
  if (!items.length) return { ok: false, message: 'Your basket is empty.', lines: [], subtotal_cents: 0 };
  const ids = [...new Set(items.map((i) => i.product_id))];
  const products = store.listActiveByIds.all(JSON.stringify(ids));
  const map = new Map(products.map((p) => [p.id, p]));
  const lines = []; const warnings = [];
  for (const item of items) {
    const p = map.get(item.product_id);
    if (!p) { warnings.push(`Item ${item.product_id} is no longer available.`); continue; }
    if (item.printify_variant_id) {
      const v = store.listVariants(p.id).find((x) => x.printify_variant_id === item.printify_variant_id);
      if (!v) { warnings.push(`${p.name}: that option is unavailable.`); continue; }
      const name = `${p.name} — ${v.color}${v.size ? ` / ${v.size}` : ''}`;
      lines.push({ product: p, variant: v, name, image_url: v.image_url || p.image_url, unit_cents: v.price_cents, quantity: item.quantity, line_total_cents: v.price_cents * item.quantity, fulfillment_type: 'ship' });
    } else {
      const qty = Math.min(item.quantity, Math.max(0, p.quantity_available));
      if (qty <= 0) { warnings.push(`${p.name} is sold out.`); continue; }
      if (qty < item.quantity) warnings.push(`${p.name} limited to ${qty} (current stock).`);
      lines.push({ product: p, variant: null, name: p.name, image_url: p.image_url, unit_cents: p.price_cents, quantity: qty, line_total_cents: p.price_cents * qty, fulfillment_type: p.fulfillment_type });
    }
  }
  const subtotal = lines.reduce((a, l) => a + l.line_total_cents, 0);
  return { ok: lines.length > 0, message: lines.length ? null : 'Nothing in stock remains in your basket.', lines, warnings, subtotal_cents: subtotal, subtotal_display: money(subtotal) };
}

const PRINTIFY_API_KEY = process.env.PRINTIFY_API_KEY || '';
const PRINTIFY_SHOP_ID = process.env.PRINTIFY_SHOP_ID || '';

/* The shipping address a buyer typed at checkout.
 *
 * Stripe moved this: newer API versions return it as
 * `collected_information.shipping_details`, while older ones put it at
 * `session.shipping_details`. Reading only the legacy path silently falls through
 * to `customer_details.address`, which under `billing_address_collection: 'auto'`
 * holds just country + postal_code — so a Printify order went out with a name, a
 * zip, and no street or city. Caught on order MH-MVMGNFEM-46D7, 2026-10-24.
 *
 * Order matters: current location first, legacy second, billing only as a last
 * resort. */
function shippingAddress(session) {
  const ci = session.collected_information || {};
  return (ci.shipping_details && ci.shipping_details.address)
      || (session.shipping_details && session.shipping_details.address)
      || (session.customer_details && session.customer_details.address)
      || {};
}

// Create a DRAFT Printify order directly (no n8n). Printify holds API-created orders
// until you "send to production" in the dashboard — that send IS your approval step.
async function createPrintifyDraftOrder(order, printifyLines, session) {
  const lines = (printifyLines || []).filter((l) => l.printify_product_id && l.variant_id);
  if (!PRINTIFY_API_KEY || !PRINTIFY_SHOP_ID) {
    if (lines.length) console.log(`ℹ️ ${order.order_number}: Printify creds not set — skipping draft order`);
    return;
  }
  if (!lines.length) {
    if ((printifyLines || []).length) console.log(`ℹ️ ${order.order_number}: items not Printify-linked — manual fulfillment`);
    return;
  }
  const a = shippingAddress(session);
  const cd = session.customer_details || {};
  const parts = (order.customer_name || cd.name || 'Madd Customer').trim().split(/\s+/);
  const first = parts.shift() || 'Madd';
  const last = parts.join(' ') || 'Customer';
  const body = {
    external_id: order.order_number,
    label: order.order_number,
    line_items: lines.map((l) => ({ product_id: l.printify_product_id, variant_id: l.variant_id, quantity: l.quantity })),
    shipping_method: 1,
    send_shipping_notification: false,
    address_to: {
      first_name: first, last_name: last,
      email: order.customer_email || cd.email || '', phone: cd.phone || '',
      country: a.country || 'US', region: a.state || '', address1: a.line1 || '',
      address2: a.line2 || '', city: a.city || '', zip: a.postal_code || '',
    },
  };
  try {
    const r = await fetch(`https://api.printify.com/v1/shops/${PRINTIFY_SHOP_ID}/orders.json`, {
      method: 'POST', headers: { Authorization: `Bearer ${PRINTIFY_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const txt = await r.text(); let j = {}; try { j = JSON.parse(txt); } catch {}
    if (r.ok && (j.id || typeof j === 'string')) {
      const pid = j.id || j;
      store.setOrderFulfillment.run(`printify:${pid} (DRAFT — approve in Printify to fulfill)`, order.id);
      console.log(`🖨️ Printify DRAFT order ${pid} for ${order.order_number} (${lines.length} line(s)) — approve to ship`);
    } else {
      console.error(`Printify order failed for ${order.order_number}: ${r.status} ${txt.slice(0, 240)}`);
    }
  } catch (e) { console.error('Printify order error:', e.message); }
}

// Ask Stripe to email the customer a receipt (no SMTP needed on our side).
async function sendStripeReceipt(order, session) {
  if (!stripe || !session.payment_intent) return;
  const email = order.customer_email || (session.customer_details && session.customer_details.email);
  if (!email) return;
  try {
    await stripe.paymentIntents.update(session.payment_intent, { receipt_email: email });
    console.log(`✉️ Stripe receipt requested for ${order.order_number} → ${email}`);
  } catch (e) { console.error('receipt email failed:', e.message); }
}

// Hand a paid order to floor2's n8n, which stages a DRAFT Printify order for approval.
async function notifyN8nDraftOrder(order, printifyLines, session) {
  if (!N8N_ORDER_WEBHOOK || !printifyLines.length) return;
  const ship = shippingAddress(session);
  try {
    await fetch(N8N_ORDER_WEBHOOK, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order_number: order.order_number, stripe_session_id: session.id,
        customer: { name: order.customer_name, email: order.customer_email,
          phone: (session.customer_details && session.customer_details.phone) || '' },
        address: ship, line_items: printifyLines, amount_total_cents: order.amount_total_cents,
      }),
    });
    console.log(`📤 n8n notified for ${order.order_number} (${printifyLines.length} POD lines → draft order)`);
  } catch (e) { console.error('n8n notify failed:', e.message); }
}

function finalizeOrder(session) {
  if (store.orderBySession.get(session.id)) return; // already finalized
  let cart = [];
  try { cart = JSON.parse((session.metadata && session.metadata.cart) || '[]'); } catch {}
  const ids = cart.map((r) => r[0]);
  const products = ids.length ? store.listActiveByIds.all(JSON.stringify(ids)) : [];
  const map = new Map(products.map((p) => [p.id, p]));
  const orderNo = 'MH-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
  const info = store.insertOrder.run(
    orderNo, session.id,
    (session.customer_details && session.customer_details.name) || '',
    (session.customer_details && session.customer_details.email) || session.customer_email || '',
    'paid', session.amount_total || 0, ''
  );
  const orderId = info.lastInsertRowid;
  const summaryParts = []; const printifyLines = [];
  for (const row of cart) {
    const [id, pvid, qty] = row;
    const p = map.get(id); if (!p) continue;
    if (pvid) {
      const v = store.listVariants(p.id).find((x) => x.printify_variant_id === pvid);
      const nm = v ? `${p.name} — ${v.color}${v.size ? ` / ${v.size}` : ''}` : p.name;
      store.insertOrderItem.run(orderId, p.id, nm, v ? v.price_cents : p.price_cents, qty, 'ship');
      printifyLines.push({ printify_product_id: p.printify_product_id || null, variant_id: pvid, quantity: qty, name: nm });
      summaryParts.push(`${qty}× ${nm}`);
    } else {
      store.insertOrderItem.run(orderId, p.id, p.name, p.price_cents, qty, p.fulfillment_type);
      store.decrementInventory.run(qty, p.id);
      summaryParts.push(`${qty}× ${p.name} (${p.fulfillment_type})`);
    }
  }
  const order = store.orderBySession.get(session.id);
  console.log(`✅ Order ${orderNo} paid: ${summaryParts.join(', ')}`);
  sendStripeReceipt(order, session);
  createPrintifyDraftOrder(order, printifyLines, session);  // direct Printify draft (no n8n dependency)
  notifyN8nDraftOrder(order, printifyLines, session);       // also fires only if N8N_ORDER_WEBHOOK is set
}

/* ---------------- API ---------------- */
app.get('/api/products', (req, res) => {
  res.json({ products: publicCatalog() });
});

// Full product (with variants) for the product detail page.
app.get('/api/product/:slug', (req, res) => {
  const p = publicCatalog().find((x) => x.slug === req.params.slug);
  if (!p) return res.status(404).json({ ok: false, message: 'Not found' });
  res.json({ ok: true, product: p });
});

app.post('/api/cart/quote', (req, res) => {
  const q = buildQuote(req.body.items);
  res.status(q.ok ? 200 : 400).json({
    ok: q.ok, message: q.message, warnings: q.warnings,
    subtotal_cents: q.subtotal_cents, subtotal_display: q.subtotal_display,
    lines: q.lines.map((l) => ({ product_id: l.product.id, slug: l.product.slug, name: l.name,
      printify_variant_id: l.variant ? l.variant.printify_variant_id : null,
      color: l.variant ? l.variant.color : null, size: l.variant ? l.variant.size : null,
      image_url: l.image_url, price_cents: l.unit_cents, price_display: money(l.unit_cents),
      fulfillment_type: l.fulfillment_type, quantity: l.quantity, line_total_display: money(l.line_total_cents) })),
  });
});

app.post('/api/checkout/session', async (req, res) => {
  const quote = buildQuote(req.body.items);
  if (!quote.ok) return res.status(400).json({ ok: false, message: quote.message, warnings: quote.warnings });
  if (!stripe) return res.status(501).json({ ok: false, message: 'Payments are not configured on this server yet. Email ' + CONTACT_EMAIL + ' to order.' });

  const line_items = quote.lines.map((l) => ({
    quantity: l.quantity,
    price_data: {
      currency: 'usd',
      unit_amount: l.unit_cents,
      product_data: {
        name: l.name,
        description: (l.product.description || '').slice(0, 280) || undefined,
        ...(httpsImages && l.image_url ? { images: [absUrl(l.image_url)] } : {}),
      },
    },
  }));
  const hasShip = quote.lines.some((l) => l.fulfillment_type === 'ship');
  // Shirts ship free (house policy, 2026-10-23). Jars and other shippable goods
  // still carry the flat rate, so the free rate only applies when every shippable
  // line in the basket is apparel.
  const shipLines = quote.lines.filter((l) => l.fulfillment_type === 'ship');
  const freeShipping = shipLines.length > 0 && shipLines.every((l) => APPAREL.has(l.product.category));
  const shipCents = freeShipping ? 0 : SHIP_FLAT_CENTS;
  const cart = quote.lines.map((l) => [l.product.id, l.variant ? l.variant.printify_variant_id : 0, l.quantity]);

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items,
      customer_creation: 'always',
      billing_address_collection: 'auto',
      phone_number_collection: { enabled: true },
      ...(hasShip ? {
        shipping_address_collection: { allowed_countries: ['US'] },
        shipping_options: [{
          shipping_rate_data: {
            type: 'fixed_amount',
            fixed_amount: { amount: shipCents, currency: 'usd' },
            display_name: freeShipping ? 'Free shipping' : 'Flat-rate shipping',
            delivery_estimate: { minimum: { unit: 'business_day', value: 3 }, maximum: { unit: 'business_day', value: 7 } },
          },
        }],
      } : {}),
      metadata: { cart: JSON.stringify(cart).slice(0, 480), fulfillment: hasShip ? 'ship' : 'pickup' },
      success_url: `${SITE_URL}/checkout-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/checkout-cancel.html`,
    });
    res.json({ ok: true, url: session.url, id: session.id });
  } catch (err) {
    console.error('Stripe session error:', err.message);
    res.status(502).json({ ok: false, message: 'Could not start checkout. Please try again.' });
  }
});

/* Order summary for the success page (reads our DB; falls back to Stripe). */
app.get('/api/checkout/status', async (req, res) => {
  const sid = String(req.query.session_id || '');
  if (!sid) return res.status(400).json({ ok: false });
  let order = store.orderBySession.get(sid);
  // Webhook may not have landed yet — finalize from the live session as a fallback.
  if (!order && stripe) {
    try {
      const s = await stripe.checkout.sessions.retrieve(sid);
      if (s && s.payment_status === 'paid') { finalizeOrder(s); order = store.orderBySession.get(sid); }
    } catch {}
  }
  if (!order) return res.json({ ok: true, status: 'pending' });
  res.json({ ok: true, status: order.status, order_number: order.order_number, total_display: money(order.amount_total_cents), email: order.customer_email });
});

/* ---------------- admin (token-guarded) ---------------- */
function adminOK(req) {
  if (!ADMIN_TOKEN) return false;
  const t = req.get('x-admin-token') || req.query.token || (req.body && req.body.token);
  return t && crypto.timingSafeEqual(Buffer.from(String(t)), Buffer.from(ADMIN_TOKEN)) ;
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

app.get('/admin', (req, res) => {
  if (!adminOK(req)) return res.status(401).type('html').send('<p style="font-family:sans-serif;padding:2rem">Unauthorized. Append <code>?token=YOUR_ADMIN_TOKEN</code>.</p>');
  const rows = store.listProducts.all().map((p) => `
    <tr>
      <td><strong>${esc(p.name)}</strong><br><small>${esc(p.slug)} · ${esc(p.category)}</small></td>
      <td>${money(p.price_cents)}</td>
      <td>${esc(p.fulfillment_type)}</td>
      <td>
        <form method="post" action="/admin/products/${p.id}" style="display:flex;gap:.4rem;align-items:center">
          <input type="hidden" name="token" value="${esc(req.query.token || '')}">
          <input type="number" name="quantity_available" value="${p.quantity_available}" min="0" style="width:80px;padding:.4rem">
          <label style="font-size:.85rem"><input type="checkbox" name="active" value="1" ${p.active ? 'checked' : ''}> active</label>
          <button>Save</button>
        </form>
      </td>
    </tr>`).join('');
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Madd Hatchery · Admin</title>
    <style>body{font-family:system-ui,sans-serif;background:#fbf6ec;color:#2c2622;margin:0;padding:2rem}
    .wrap{max-width:900px;margin:auto}table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 8px 24px rgba(0,0,0,.06)}
    td,th{padding:.8rem;border-bottom:1px solid #eee2d4;text-align:left}th{background:#f3ead8;text-transform:uppercase;font-size:.8rem}
    button{background:#e0922f;color:#fff;border:0;border-radius:8px;padding:.5rem .8rem;cursor:pointer}</style>
    <div class="wrap"><h1>🧺 Inventory Admin</h1><p>Set stock and active state.</p>
    <table><thead><tr><th>Product</th><th>Price</th><th>Fulfillment</th><th>Stock / Active</th></tr></thead><tbody>${rows}</tbody></table></div>`);
});

app.post('/admin/products/:id', (req, res) => {
  if (!adminOK(req)) return res.status(401).send('Unauthorized');
  const id = Number(req.params.id);
  store.setActive.run(req.body.active ? 1 : 0, id);
  store.setInventory.run(id, Math.max(0, parseInt(req.body.quantity_available, 10) || 0));
  res.redirect('/admin?token=' + encodeURIComponent(req.body.token || ''));
});

/* ---------------- publish API (token-guarded) — tee-empire "site" port ---------------- */
const ALLOWED_CATEGORIES = new Set(['nickel-tee', 'madd-tee', 'mug', 'sticker', 'bottle']);
// Shirts only — stickers, mugs and bottles still pay flat-rate shipping.
const EXT_OK = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };

// Upsert a product from tee-empire. Image arrives as base64 (image_base64 + image_ext) or a ready image_url.
app.post('/api/admin/product', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, message: 'Unauthorized' });
  const b = req.body || {};
  const slug = String(b.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug || !b.name) return res.status(400).json({ ok: false, message: 'slug and name are required' });
  // Refused before any image is written: publishing sets active=1, so without
  // this a routine catalog sync would quietly put a pulled design back on sale.
  if (store.isRetired(slug)) return res.status(409).json({ ok: false, message: `${slug} is retired (RETIRED_SLUGS in db.js)` });
  const category = ALLOWED_CATEGORIES.has(b.category) ? b.category : 'nickel-tee';

  let image_url = b.image_url || '';
  if (b.image_base64) {
    const ext = EXT_OK[String(b.image_ext || 'png').toLowerCase()] || 'png';
    try {
      const data = String(b.image_base64).replace(/^data:image\/[a-z+]+;base64,/, '');
      fs.writeFileSync(path.join(UPLOAD_DIR, `${slug}.${ext}`), Buffer.from(data, 'base64'));
      image_url = `/assets/uploads/${slug}.${ext}`;
    } catch (e) { return res.status(400).json({ ok: false, message: 'bad image_base64: ' + e.message }); }
  }
  // Per-color images (for variant products): [{name, hex, image_base64, image_ext}] → saved files
  const colorImg = {};
  if (Array.isArray(b.colors)) {
    for (const c of b.colors) {
      if (!c || !c.name) continue;
      const cslug = String(c.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const ext = EXT_OK[String(c.image_ext || 'png').toLowerCase()] || 'png';
      if (c.image_base64) {
        try {
          const data = String(c.image_base64).replace(/^data:image\/[a-z+]+;base64,/, '');
          fs.writeFileSync(path.join(UPLOAD_DIR, `${slug}--${cslug}.${ext}`), Buffer.from(data, 'base64'));
          colorImg[c.name] = `/assets/uploads/${slug}--${cslug}.${ext}`;
        } catch (e) { /* skip bad color image */ }
      }
      // Named sides. A product may send either or both; hero_view says which leads.
      for (const side of ['front', 'back']) {
        const b64 = c[`${side}_image_base64`];
        if (!b64) continue;
        try {
          const data = String(b64).replace(/^data:image\/[a-z+]+;base64,/, '');
          fs.writeFileSync(path.join(UPLOAD_DIR, `${slug}--${cslug}-${side}.${ext}`), Buffer.from(data, 'base64'));
          colorImg[`${c.name}__${side}`] = `/assets/uploads/${slug}--${cslug}-${side}.${ext}`;
        } catch (e) { /* skip a bad side image */ }
      }
      if (c.hex) colorImg[c.name + '__hex'] = c.hex;
    }
  }
  // The hero is the side that carries the design. An explicit image_base64 wins
  // (older publishers send the hero that way); otherwise hero_view picks a side.
  const heroSide = b.hero_view === 'back' ? 'back' : 'front';
  const heroOf = (name) => colorImg[name] || colorImg[`${name}__${heroSide}`]
    || colorImg[`${name}__front`] || colorImg[`${name}__back`] || '';
  if (!image_url && Array.isArray(b.colors) && b.colors[0]) image_url = heroOf(b.colors[0].name);

  const row = store.publishProduct({
    slug, name: b.name, category, description: b.description || '',
    price_cents: b.price_cents, image_url,
    fulfillment_type: 'ship', sort: b.sort, quantity: b.quantity != null ? b.quantity : 25,
  });

  // Variants: [{printify_variant_id, color, size, price_cents}] → attach per-color image + hex
  let nVariants = 0;
  if (Array.isArray(b.variants) && b.variants.length) {
    const variants = b.variants.map((v) => ({
      printify_variant_id: v.printify_variant_id, color: v.color || '', size: v.size || '',
      color_hex: colorImg[(v.color || '') + '__hex'] || v.color_hex || '',
      price_cents: v.price_cents != null ? v.price_cents : b.price_cents,
      image_url: heroOf(v.color || '') || image_url,
      front_image_url: colorImg[(v.color || '') + '__front'] || '',
      back_image_url: colorImg[(v.color || '') + '__back'] || '',
    }));
    nVariants = store.setVariants(slug, variants, b.printify_product_id);
  }
  console.log(`📦 published: [${category}] ${row.name} (${nVariants ? nVariants + ' variants' : '$' + (row.price_cents / 100).toFixed(2)})`);
  res.json({ ok: true, product: { ...row, variants: nVariants }, url: `${SITE_URL}/merch.html#${category}` });
});

// Retire (hide) a product by slug.
app.post('/api/admin/retire', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, message: 'Unauthorized' });
  const slug = String((req.body || {}).slug || '').trim();
  if (!slug) return res.status(400).json({ ok: false, message: 'slug required' });
  const r = store.retireBySlug.run(slug);
  res.json({ ok: true, retired: r.changes });
});

/* ---- newsletter: "The Hatch List" ----
   Stored locally in SQLite so the signup form on the site is real rather than
   decorative. Export with: GET /api/admin/subscribers.csv?token=ADMIN_TOKEN */
app.post('/api/subscribe', (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const source = String((req.body || {}).source || '').slice(0, 120);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ ok: false, message: 'Please enter a valid email address.' });
  }
  try {
    store.addSubscriber.run(email, source);   // INSERT OR IGNORE — repeat signups are a no-op
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false, message: 'Could not save that right now.' });
  }
});

app.get('/api/admin/subscribers.csv', (req, res) => {
  if (!adminOK(req)) return res.status(401).type('text/plain').send('Unauthorized');
  const rows = store.listSubscribers.all();
  const csv = ['email,source,created_at']
    .concat(rows.map((r) => [r.email, r.source, r.created_at].map((v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(',')))
    .join('\n');
  res.type('text/csv').attachment('hatch-list.csv').send(csv);
});

app.get('/healthz', (req, res) => res.json({ ok: true, stripe: Boolean(stripe), products: store.listActiveProducts.all().length, subscribers: store.listSubscribers.all().length }));

app.listen(PORT, () => {
  console.log(`🐓 Madd Hatchery on http://localhost:${PORT}  (stripe: ${stripe ? 'live' : 'OFF'}, site: ${SITE_URL})`);
});
