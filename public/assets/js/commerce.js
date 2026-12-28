/* Madd Hatchery — storefront commerce: catalog, merch cards, the merch rack,
   the product page, cart and Stripe checkout.

   One card renders every printed product on every page (merchCard), so the
   rack, the shop grid, the homepage rail and "more from this line" can never
   drift apart again. What a card shows comes from /api/products — brand line,
   design art, and which side of a shirt carries the design — not from the page. */
(function () {
  const LS_KEY = 'mh_cart_v2';
  const money = (cents) => `$${(cents / 100).toFixed(2)}`;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  let CATALOG = [];
  let byId = new Map();
  let bySlug = new Map();

  /* ---------- cart (keyed by product+variant; stores a snapshot) ---------- */
  function readCart() { try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch { return {}; } }
  function writeCart(c) { localStorage.setItem(LS_KEY, JSON.stringify(c)); render(); }
  const keyOf = (pid, pvid) => `${pid}:${pvid || 0}`;

  function addItem(it) {
    const cart = readCart();
    const k = keyOf(it.product_id, it.pvid);
    const cur = cart[k] || { ...it, qty: 0 };
    cur.qty = Math.max(1, (cur.qty || 0) + (it.qty || 1));
    cart[k] = { ...it, qty: cur.qty };
    writeCart(cart);
    toast(`Added ${it.name}`);
    openCart();
  }
  function setQty(k, qty) {
    const cart = readCart();
    if (!cart[k]) return;
    if (qty <= 0) delete cart[k]; else cart[k].qty = qty;
    writeCart(cart);
  }
  function items() { return Object.entries(readCart()).map(([k, v]) => ({ k, ...v })); }
  function count() { return items().reduce((a, l) => a + l.qty, 0); }
  function subtotal() { return items().reduce((a, l) => a + l.price_cents * l.qty, 0); }

  function updateCount() { const el = $('[data-cart-count]'); if (!el) return; const n = count(); el.textContent = n; el.hidden = n === 0; }

  function render() {
    updateCount();
    const wrap = $('[data-cart-items]'); const foot = $('[data-cart-foot]');
    if (!wrap || !foot) return;
    const ls = items();
    if (!ls.length) {
      wrap.innerHTML = `<div class="cart-empty"><p>Your basket is empty.<br>Go fill it with something good.</p><a class="btn" href="/shop.html" style="margin-top:1rem">Shop the farm</a></div>`;
      foot.innerHTML = ''; return;
    }
    wrap.innerHTML = ls.map((l) => `
      <div class="cart-line">
        <img src="${esc(l.image_url || '/assets/v3/jars/jar_variety.png')}" alt="" loading="lazy">
        <div>
          <div class="nm">${esc(l.name)}</div>
          <div class="mt">${money(l.price_cents)}${l.color ? ` · ${esc(l.color)}${l.size ? ' / ' + esc(l.size) : ''}` : (l.fulfillment === 'pickup' ? ' · farm pickup' : '')}</div>
          <div class="qty" style="margin-top:.35rem">
            <button data-dec="${esc(l.k)}" aria-label="Decrease">−</button><span>${l.qty}</span><button data-inc="${esc(l.k)}" aria-label="Increase">+</button>
          </div>
        </div>
        <strong>${money(l.price_cents * l.qty)}</strong>
      </div>`).join('');
    const hasShip = ls.some((l) => l.fulfillment !== 'pickup');
    foot.innerHTML = `
      <div class="row"><span>Subtotal</span><span class="total">${money(subtotal())}</span></div>
      <p class="note">${hasShip ? 'Shipping is worked out at checkout — tees ship free in the US.' : 'Pickup-only basket — we\'ll arrange a time.'}</p>
      <button class="btn btn--block btn--lg" data-checkout>Checkout securely →</button>
      <p class="note center" style="margin-top:.6rem">Secure payment by Stripe</p>`;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function openCart() { document.querySelector('.drawer')?.classList.add('open'); document.querySelector('.drawer-scrim')?.classList.add('open'); document.querySelector('.drawer')?.setAttribute('aria-hidden', 'false'); }
  function closeCart() { document.querySelector('.drawer')?.classList.remove('open'); document.querySelector('.drawer-scrim')?.classList.remove('open'); document.querySelector('.drawer')?.setAttribute('aria-hidden', 'true'); }

  async function checkout(btn) {
    const its = items().map((l) => ({ product_id: l.product_id, printify_variant_id: l.pvid || undefined, quantity: l.qty }));
    if (!its.length) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Starting checkout…'; }
    try {
      const res = await fetch('/api/checkout/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: its }) });
      const data = await res.json();
      if (data.url) { window.location = data.url; return; }
      toast(data.message || 'Checkout is not available right now.');
    } catch { toast('Network error — please try again.'); }
    if (btn) { btn.disabled = false; btn.textContent = 'Checkout securely →'; }
  }

  /* ============================================================
     Merch: shared helpers
     ============================================================ */
  const KIND_LABEL = { tee: 'Tee', sticker: 'Sticker', bottle: 'Water bottle', mug: 'Mug' };
  const KIND_PLURAL = { tee: 'Tees', sticker: 'Stickers', bottle: 'Bottles', mug: 'Mugs' };
  const KIND_ORDER = ['tee', 'sticker', 'bottle', 'mug'];
  const isMerch = (p) => Boolean(p && p.kind && p.has_variants);
  // Only a shirt has a real colour axis. A sticker's "colours" are its finishes.
  const hasSwatches = (p) => p.kind === 'tee' && (p.colors || []).length > 1;
  const hexOf = (c) => (/^#[0-9a-f]{3,8}$/i.test((c && c.hex) || '') ? c.hex : '#241b28');
  const viewsOf = (c) => ((c.views && c.views.length) ? c.views : [{ key: 'main', label: 'Product', url: c.image_url }]);
  // The flat print art stands in for a shirt (it is what gets printed on one, shown
  // on that shirt's colour). A bottle or a sticker is its own picture: show the thing.
  const artOf = (p) => (p.kind === 'tee' ? p.art_url || '' : '');

  /* Catalog names carry their brand and product type ("MaddHatchery Original -
     Compost Happens Tee", "Okra Oracle Nickel-Tee") because that is what the
     print partner and the checkout need. Under a brand-line heading that is the
     same thing said three times, so a tee shows as its design name. */
  function shortName(p) {
    if (p.kind !== 'tee') return p.name;
    return p.name.replace(/^MaddHatchery Original\s*-\s*/i, '').replace(/\s+(Nickel-Tee|Tee)!?$/i, '').trim() || p.name;
  }
  // What to call the thing in a sentence: "All Jammed Up tee", "Deviled Egg Demon Sticker".
  const spoken = (p) => (p.kind === 'tee' ? `${shortName(p)} tee` : p.name);
  function pdpHref(p, colorName) {
    return `/p.html?slug=${encodeURIComponent(p.slug)}${colorName ? `&color=${encodeURIComponent(colorName)}` : ''}`;
  }
  const colourIndex = (p, name) => Math.max(0, (p.colors || []).findIndex((c) => c.name === name));
  const variantFor = (p, c, size) => p.variants.find((v) => v.color === c.name && v.size === size);

  function swatchRow(p, ci, cls) {
    return `<div class="swatches${cls ? ' ' + cls : ''}" role="group" aria-label="Shirt colour">${p.colors.map((c, i) =>
      `<button type="button" class="sw" data-sw="${i}" style="--sw:${hexOf(c)}" aria-pressed="${i === ci}" title="${esc(c.name)}"><span class="visually-hidden">${esc(c.name)}</span></button>`).join('')}</div>`;
  }

  /* ---------- the one merch card ----------
     Two layers share the media square: the print art on a backdrop of the
     chosen shirt colour, and the real mockup of the side that carries the
     design. Which one shows first is the container's data-view ("design" by
     default, "tee" to lead with the shirt); the other is one hover away. */
  function merchCard(p, prefColour) {
    const ci = colourIndex(p, prefColour);
    const c = p.colors[ci];
    const hero = viewsOf(c)[0];
    const sw = hasSwatches(p);
    const name = shortName(p);
    const kind = KIND_LABEL[p.kind] || '';
    const href = pdpHref(p, sw && ci ? c.name : '');
    const quickInline = sw || p.colors.length === 1;
    const side = hero.key === 'back' ? ', back view' : '';
    const art = artOf(p);
    return `<article class="pcard${art ? ' pcard--art' : ''}" data-pcard="${esc(p.slug)}" data-ci="${ci}">
      <div class="pcard__top" style="--tee:${hexOf(c)}">
        <a class="pcard__media" href="${href}" data-pcard-link aria-label="${esc(spoken(p))}">
          <span class="pcard__layer pcard__tee"><img src="${esc(hero.url)}" alt="${esc(spoken(p))}${sw ? ` in ${esc(c.name)}` : ''}${side}" loading="lazy" data-pcard-img></span>
          ${art ? `<span class="pcard__layer pcard__art"><img src="${esc(art)}" alt="" loading="lazy"></span>` : ''}
        </a>
        ${p.hero_view === 'back' ? '<span class="pcard__badge">Back print</span>' : ''}
        ${quickInline
          ? `<button type="button" class="pcard__quick" data-quick aria-expanded="false"><i aria-hidden="true">+</i><span>Quick add</span></button><div class="pcard__sizes" data-quick-panel hidden></div>`
          : `<a class="pcard__quick" href="${href}" data-pcard-link><i aria-hidden="true">+</i><span>Choose options</span></a>`}
      </div>
      <div class="pcard__body">
        <span class="pcard__kicker">${esc(p.line_label)}${kind ? ` · ${esc(kind)}` : ''}</span>
        <h3 class="pcard__name"><a href="${href}" data-pcard-link>${esc(name)}</a></h3>
        ${sw ? swatchRow(p, ci) : `<span class="pcard__opts">${p.colors.length > 1 ? `${p.colors.length} finishes · ` : ''}${p.sizes.length} sizes</span>`}
        <div class="pcard__meta">
          <span class="price">${p.price_from ? 'from ' : ''}${money(p.price_cents)}</span>
          <span class="pcard__note">${p.free_shipping ? 'Free US shipping' : 'Ships flat-rate'}</span>
        </div>
      </div>
    </article>`;
  }

  // Swatch click on a card: recolour it in place (no re-render, no layout jump).
  function setCardColour(card, ci) {
    const p = bySlug.get(card.dataset.pcard); if (!p || !p.colors[ci]) return;
    const c = p.colors[ci]; const hero = viewsOf(c)[0];
    card.dataset.ci = String(ci);
    $('.pcard__top', card).style.setProperty('--tee', hexOf(c));
    const img = $('[data-pcard-img]', card);
    if (img) { img.src = hero.url; img.alt = `${spoken(p)} in ${c.name}${hero.key === 'back' ? ', back view' : ''}`; }
    $$('[data-pcard-link]', card).forEach((a) => { a.href = pdpHref(p, ci ? c.name : ''); });
    $$('[data-sw]', card).forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.sw) === ci)));
    const panel = $('[data-quick-panel]', card);
    if (panel && !panel.hidden) fillQuick(card, p);
  }

  /* ---------- quick add: pick a size on the card, straight to the basket ---------- */
  function fillQuick(card, p) {
    const c = p.colors[Number(card.dataset.ci) || 0];
    const panel = $('[data-quick-panel]', card);
    panel.innerHTML = `<b><span>${hasSwatches(p) ? `${esc(c.name)} · pick a size` : 'Pick a size'}</span><button type="button" data-quick-close aria-label="Close size picker">×</button></b>${
      p.sizes.map((z) => `<button type="button" data-qsize="${esc(z)}"${variantFor(p, c, z) ? '' : ' disabled'}>${esc(z)}</button>`).join('')}`;
  }
  function closeQuick(except) {
    $$('[data-quick-panel]').forEach((panel) => {
      if (panel === except || panel.hidden) return;
      panel.hidden = true;
      panel.parentElement.querySelector('[data-quick]')?.setAttribute('aria-expanded', 'false');
    });
  }
  function toggleQuick(btn) {
    const card = btn.closest('[data-pcard]'); const p = bySlug.get(card.dataset.pcard); if (!p) return;
    const panel = $('[data-quick-panel]', card);
    const open = panel.hidden;
    closeQuick(panel);
    if (open) fillQuick(card, p);
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) panel.querySelector('[data-qsize]:not([disabled])')?.focus();
  }
  function quickAdd(btn) {
    const card = btn.closest('[data-pcard]'); const p = bySlug.get(card.dataset.pcard); if (!p) return;
    const c = p.colors[Number(card.dataset.ci) || 0];
    const v = variantFor(p, c, btn.dataset.qsize); if (!v) return;
    addVariant(p, c, v, 1);
    closeQuick();
  }
  function addVariant(p, c, v, qty) {
    addItem({ product_id: p.id, pvid: v.printify_variant_id, color: c.name, size: v.size,
      name: `${p.name} — ${c.name}${v.size ? ` / ${v.size}` : ''}`, image_url: c.image_url || p.image_url,
      price_cents: v.price_cents, fulfillment: 'ship', qty });
  }

  /* ---------- everything that is not merch (jars, eggs, chicks) ---------- */
  function productCard(p) {
    if (isMerch(p)) return merchCard(p);
    const out = !p.in_stock;
    const priceLbl = p.has_variants ? `from ${money(p.price_cents)}` : money(p.price_cents);
    const cta = p.has_variants
      ? `<a class="btn btn--block" href="/p.html?slug=${encodeURIComponent(p.slug)}">Choose options</a>`
      : `<button class="btn btn--block" data-add="${p.id}" ${out ? 'disabled' : ''}>${out ? 'Sold out' : 'Add to basket'}</button>`;
    return `<article class="card">
      <a class="card__media" href="/p.html?slug=${encodeURIComponent(p.slug)}" style="display:block">
        <img src="${esc(p.image_url || '/assets/v3/jars/jar_variety.png')}" alt="${esc(p.name)}" loading="lazy">
        <span class="card__tag card__tag--${p.fulfillment_type}">${p.fulfillment_type === 'pickup' ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6-4.4-6-9a6 6 0 0 1 12 0c0 4.6-6 9-6 9Z"/><circle cx="12" cy="11.5" r="2.2"/></svg> Farm pickup` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7z"/><circle cx="7" cy="18" r="1.6"/><circle cx="17.5" cy="18" r="1.6"/></svg> Ships`}</span>
      </a>
      <div class="card__body">
        <h3>${esc(p.name)}</h3>
        <p class="card__desc">${esc(p.description || '')}</p>
        <div class="card__foot">
          <span class="price">${priceLbl}</span>
          ${p.has_variants ? `<span class="stock">${(p.colors || []).length} colors · ${(p.sizes || []).length} sizes</span>` : `<span class="stock${out ? ' stock--out' : ''}">${out ? 'Sold out' : `${p.quantity_available} left`}</span>`}
        </div>
        ${cta}
      </div>
    </article>`;
  }

  /* ---------- shop grid (/shop.html: the whole farm stand) ---------- */
  function renderShop() {
    const grid = $('[data-shop-grid]'); if (!grid) return;
    const filterBar = $('[data-shop-filters]');
    const LABELS = { jams: 'Jams & Jellies', eggs: 'Eggs', chicks: 'Chicks', 'hatching-eggs': 'Hatching Eggs', birds: 'Grown Birds', 'nickel-tee': "Nickel T's", 'madd-tee': 'Madd Hatchery Originals', 'tie-dye': 'Tie-Dye', mug: 'Mugs', sticker: 'Stickers', bottle: 'Water Bottles' };
    const scope = (grid.dataset.shopCategories || '').split(',').map((s) => s.trim()).filter(Boolean);
    const POOL = scope.length ? CATALOG.filter((p) => scope.includes(p.category)) : CATALOG;
    const cats = scope.length ? scope.filter((c) => POOL.some((p) => p.category === c)) : [...new Set(POOL.map((p) => p.category))];
    let active = (location.hash || '').replace('#', '') || 'all';
    if (active !== 'all' && !cats.includes(active)) active = 'all';
    if (filterBar) filterBar.innerHTML = ['all', ...cats].map((c) => `<button data-filter="${esc(c)}" aria-pressed="${c === active}">${c === 'all' ? 'Everything' : esc(LABELS[c] || c)}</button>`).join('');
    const draw = () => {
      const list = active === 'all' ? POOL : POOL.filter((p) => p.category === active);
      grid.innerHTML = list.length ? list.map(productCard).join('') : '<p class="lede">Fresh designs landing soon — check back!</p>';
      if (filterBar) filterBar.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === active)));
    };
    draw();
    if (filterBar) filterBar.addEventListener('click', (e) => { const b = e.target.closest('[data-filter]'); if (!b) return; active = b.dataset.filter; history.replaceState(null, '', active === 'all' ? location.pathname : `#${active}`); draw(); });
  }

  /* ---------- featured rails ----------
     data-featured="jams" → that category; "merch" → tees from both brand lines,
     alternating, so a four-up rail never shows one line only. */
  function renderFeatured() {
    $$('[data-featured]').forEach((el) => {
      const cat = el.dataset.featured; const limit = Number(el.dataset.limit || 3);
      let list;
      if (cat === 'merch') {
        const tees = CATALOG.filter((p) => isMerch(p) && p.kind === 'tee');
        const madd = tees.filter((p) => p.line === 'madd'); const nickel = tees.filter((p) => p.line === 'nickel');
        list = [];
        for (let i = 0; list.length < limit && (madd[i] || nickel[i]); i++) {
          if (madd[i]) list.push(madd[i]);
          if (nickel[i] && list.length < limit) list.push(nickel[i]);
        }
      } else {
        list = (cat === 'all' ? CATALOG : CATALOG.filter((p) => p.category === cat)).slice(0, limit);
      }
      el.innerHTML = list.map(productCard).join('');
      const sec = el.closest('[data-featured-section]');
      if (sec) sec.hidden = !list.length;
    });
  }

  /* ============================================================
     The merch rack (/merch.html)
     One page, a lane per brand line, one toolbar over both.
     ============================================================ */
  function renderMerch() {
    const root = $('[data-merch]'); if (!root) return;
    const ALL = CATALOG.filter(isMerch);
    const lanes = $$('[data-merch-lane]', root);
    const state = { type: 'all', view: 'design', colour: '', sort: 'featured' };

    // Hashes the two retired pages used still land somewhere sensible.
    const HASH = {
      madd: ['madd', ''], nickel: ['nickel', ''],
      'farm-sarcasm': ['madd', ''], 'nickel-mashups': ['nickel', ''],
      'madd-tee': ['madd', 'tee'], 'nickel-tee': ['nickel', 'tee'],
      tee: ['', 'tee'], tees: ['', 'tee'], sticker: ['', 'sticker'], stickers: ['', 'sticker'],
      bottle: ['', 'bottle'], bottles: ['', 'bottle'], mug: ['', 'mug'], mugs: ['', 'mug'],
    };
    const kinds = KIND_ORDER.filter((k) => ALL.some((p) => p.kind === k));
    const fromHash = () => {
      const [line, type] = HASH[(location.hash || '').slice(1)] || ['', ''];
      if (type && kinds.includes(type)) state.type = type;
      return line;
    };

    // toolbar: product types present in the catalog
    const typeBar = $('[data-merch-types]', root);
    if (typeBar) typeBar.innerHTML = ['all', ...kinds].map((k) => `<button type="button" data-type="${k}">${k === 'all' ? 'Everything' : KIND_PLURAL[k]}</button>`).join('');

    // toolbar: shirt colours — the union across tees, in catalog order
    const colourBar = $('[data-merch-colours]', root);
    const palette = [];
    ALL.filter(hasSwatches).forEach((p) => p.colors.forEach((c) => { if (!palette.some((x) => x.name === c.name)) palette.push(c); }));
    if (colourBar) {
      colourBar.innerHTML = palette.map((c) => `<button type="button" class="sw" data-colour="${esc(c.name)}" style="--sw:${hexOf(c)}" title="${esc(c.name)}"><span class="visually-hidden">Show tees in ${esc(c.name)}</span></button>`).join('');
      const group = colourBar.closest('[data-merch-colour-group]');
      if (group) group.hidden = !palette.length;
    }

    // one shared tee price → say so; mixed prices → say nothing
    const teePrices = [...new Set(ALL.filter((p) => p.kind === 'tee').map((p) => p.price_cents))];
    const offer = $('[data-tee-offer]', root);
    if (offer && teePrices.length === 1 && ALL.filter((p) => p.kind === 'tee').every((p) => p.free_shipping && !p.price_from)) {
      offer.textContent = `Every tee ${money(teePrices[0])}, free US shipping.`;
      offer.hidden = false;
    }

    const SORT = {
      featured: (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind),
      name: (a, b) => shortName(a).localeCompare(shortName(b)),
      'price-asc': (a, b) => a.price_cents - b.price_cents,
      'price-desc': (a, b) => b.price_cents - a.price_cents,
    };

    function draw() {
      root.dataset.view = state.view;
      let shown = 0;
      lanes.forEach((el) => {
        const list = ALL
          .filter((p) => p.line === el.dataset.merchLane && (state.type === 'all' || p.kind === state.type))
          .sort(SORT[state.sort] || SORT.featured);   // Array.sort is stable: catalog order survives ties
        shown += list.length;
        el.innerHTML = list.map((p) => merchCard(p, state.colour)).join('');
        const sec = el.closest('[data-merch-section]');
        if (sec) {
          sec.hidden = !list.length;
          const n = $('[data-count]', sec);
          if (n) n.childNodes[0].nodeValue = String(list.length);
          const unit = $('[data-count-unit]', sec);
          if (unit) unit.textContent = state.type === 'all' ? (list.length === 1 ? 'piece' : 'pieces') : (list.length === 1 ? KIND_LABEL[state.type] : KIND_PLURAL[state.type]).toLowerCase();
        }
      });
      const empty = $('[data-merch-empty]', root);
      if (empty) empty.hidden = shown > 0;
      $$('[data-type]', root).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.type === state.type)));
      $$('[data-view-set]', root).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.viewSet === state.view)));
      $$('[data-colour]', root).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.colour === state.colour)));
    }

    const jump = (line) => { const sec = line && document.getElementById(line); if (sec && !sec.hidden) sec.scrollIntoView({ block: 'start' }); };

    root.addEventListener('click', (e) => {
      const t = e.target.closest('[data-type]');
      if (t) { state.type = t.dataset.type; history.replaceState(null, '', state.type === 'all' ? location.pathname : `#${state.type}`); return draw(); }
      const v = e.target.closest('[data-view-set]');
      if (v) { state.view = v.dataset.viewSet; return draw(); }
      const c = e.target.closest('[data-colour]');
      if (c) { state.colour = state.colour === c.dataset.colour ? '' : c.dataset.colour; return draw(); }
    });
    const sortSel = $('[data-merch-sort]', root);
    if (sortSel) sortSel.addEventListener('change', () => { state.sort = sortSel.value; draw(); });
    window.addEventListener('hashchange', () => { const line = fromHash(); draw(); jump(line); });

    const line = fromHash();
    draw();
    // Cards arrive after the browser's own anchor jump, so land on the lane again.
    if (line) requestAnimationFrame(() => jump(line));
  }

  /* ============================================================
     Product page (/p.html?slug=…&color=…)
     ============================================================ */
  // Gildan 5000 Heavy Cotton — every tee in the catalog is this blank (Printify
  // blueprint 6). Body width × length, inches, laid flat: the maker's spec.
  const TEE_GUIDE = { S: [18, 28], M: [20, 29], L: [22, 30], XL: [24, 31], '2XL': [26, 32], '3XL': [28, 33], '4XL': [30, 34], '5XL': [32, 35] };
  const ICON = {
    box: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8l9-5 9 5v8l-9 5-9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>',
    truck: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7z"/><circle cx="7" cy="18" r="1.6"/><circle cx="17.5" cy="18" r="1.6"/></svg>',
    lock: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  };

  function renderProductPage() {
    const root = $('[data-product-page]'); if (!root) return;
    const qs = new URLSearchParams(location.search);
    const p = bySlug.get(qs.get('slug') || '');
    if (!p) { root.innerHTML = '<p class="lede">Sorry, that product isn\'t available. <a href="/shop.html">Back to the shop</a>.</p>'; return; }

    if (!p.has_variants) {
      document.title = `${p.name} — Madd Hatchery`;
      root.innerHTML = `<nav class="crumbs" aria-label="Breadcrumb"><a href="/shop.html">Shop</a><span aria-hidden="true">›</span><span>${esc(p.name)}</span></nav>
        <div class="pdp">
          <div class="pdp__gallery"><div class="pdp__stage"><img src="${esc(p.image_url)}" alt="${esc(p.name)}" style="object-fit:cover"></div></div>
          <div class="pdp__info"><span class="eyebrow">Madd Hatchery</span><h1 class="pdp__title">${esc(p.name)}</h1>
            <p class="pdp__price"><span class="price">${money(p.price_cents)}</span><span class="pdp__ship">${p.fulfillment_type === 'pickup' ? 'Farm pickup' : 'Ships flat-rate'}</span></p>
            <p class="pdp__desc">${esc(p.description || '')}</p>
            <div class="pdp__buy"><button class="btn btn--lg" id="pdp-add" ${p.in_stock ? '' : 'disabled'}>${p.in_stock ? 'Add to basket' : 'Sold out'}</button></div>
          </div>
        </div>`;
      if (p.in_stock) $('#pdp-add').addEventListener('click', () => addItem({ product_id: p.id, pvid: 0, name: p.name, image_url: p.image_url, price_cents: p.price_cents, fulfillment: p.fulfillment_type, qty: 1 }));
      return;
    }

    const name = shortName(p);
    const kind = KIND_LABEL[p.kind] || '';
    const sw = hasSwatches(p);
    const st = { ci: colourIndex(p, qs.get('color')), size: p.sizes.length === 1 ? p.sizes[0] : '', qty: 1, view: '' };
    st.view = viewsOf(p.colors[st.ci])[0].key;

    document.title = `${p.kind === 'tee' ? `${name} Tee` : p.name} — ${p.line_label || 'Madd Hatchery'}`;
    const md = document.querySelector('meta[name="description"]');
    if (md && p.description) md.setAttribute('content', p.description);

    const guide = p.kind === 'tee' && p.sizes.some((z) => TEE_GUIDE[z]);
    const fabric = p.kind === 'tee' ? `<details class="acc"><summary>Fabric &amp; fit</summary><div class="acc__body"><ul>
        <li>Gildan 5000 heavy cotton tee, 5.3 oz — a classic, relaxed unisex fit</li>
        <li>100% cotton; Sport Grey is a 90/10 cotton-poly blend</li>
        <li>Crew neck, seamless body, tear-away label</li>
        ${p.hero_view === 'back' ? '<li>Design printed on the back, small Madd Hatchery mark on the chest</li>' : '<li>Design printed on the front</li>'}
      </ul></div></details>` : '';
    const shipping = `<details class="acc"><summary>Shipping</summary><div class="acc__body"><ul>
        <li>${p.free_shipping ? 'Tees ship free anywhere in the US.' : 'Ships within the US at a flat rate, added at checkout. Tees ship free.'}</li>
        <li>Printed to order by our print partner and sent straight to you.</li>
        <li>US addresses only for now.</li>
      </ul></div></details>`;

    root.innerHTML = `
      <nav class="crumbs" aria-label="Breadcrumb">
        <a href="/merch.html">Merch</a><span aria-hidden="true">›</span>
        ${p.line ? `<a href="/merch.html#${esc(p.line)}">${esc(p.line_label)}</a><span aria-hidden="true">›</span>` : ''}
        <span>${esc(name)}</span>
      </nav>
      <div class="pdp">
        <div class="pdp__gallery">
          <div class="pdp__stage" data-stage><img data-stage-img src="" alt=""><span class="pcard__badge" data-stage-flag hidden></span></div>
          <div class="pdp__thumbs" data-thumbs></div>
        </div>
        <div class="pdp__info">
          <span class="eyebrow">${esc(p.line_label || 'Madd Hatchery')}${kind ? ` · ${esc(kind)}` : ''}</span>
          <h1 class="pdp__title">${esc(name)}</h1>
          <p class="pdp__price"><span class="price" data-price></span><span class="pdp__ship">${p.free_shipping ? 'Free US shipping' : 'Ships flat-rate'}</span></p>
          <p class="pdp__desc">${esc(p.description || '')}</p>
          ${p.colors.length > 1 ? `<div class="pdp__opt">
            <div class="pdp__opt-head"><strong>${sw ? 'Colour' : 'Finish'}</strong><span data-colour-name></span></div>
            ${sw ? swatchRow(p, st.ci, 'swatches--lg')
                 : `<div class="sizes" role="group" aria-label="Finish">${p.colors.map((c, i) => `<button type="button" data-sw="${i}" aria-pressed="${i === st.ci}">${esc(c.name)}</button>`).join('')}</div>`}
          </div>` : ''}
          <div class="pdp__opt" data-size-opt>
            <div class="pdp__opt-head"><strong>Size</strong>${guide ? '<button type="button" class="linkbtn" data-guide-open>Size guide</button>' : ''}</div>
            <div class="sizes" role="group" aria-label="Size" data-sizes></div>
            <p class="pdp__hint" role="status">Pick a size first.</p>
          </div>
          <div class="pdp__buy">
            <div class="qty qty--lg"><button type="button" data-qty="-1" aria-label="Decrease quantity">−</button><span data-qty-n>1</span><button type="button" data-qty="1" aria-label="Increase quantity">+</button></div>
            <button type="button" class="btn btn--lg" data-pdp-add></button>
          </div>
          <ul class="pdp__assure">
            <li>${ICON.box}<span>Printed to order, sent straight to you</span></li>
            <li>${ICON.truck}<span>${p.free_shipping ? 'Free US shipping on every tee' : 'Flat-rate US shipping'}</span></li>
            <li>${ICON.lock}<span>Secure checkout by Stripe</span></li>
          </ul>
          <div class="pdp__acc">${fabric}${shipping}</div>
        </div>
      </div>
      <section class="pdp__more" data-more hidden>
        <div class="sec-head"><div><span class="eyebrow">Keep looking</span><h2>More from ${esc(p.line_label || 'the rack')}</h2></div>
          <a class="link-arrow" href="/merch.html${p.line ? `#${esc(p.line)}` : ''}">See the whole line ${(window.MHIcons && window.MHIcons.arrow) || ''}</a></div>
        <div class="grid grid--4" data-more-grid></div>
      </section>
      ${guide ? `<dialog class="sheet" data-guide>
        <div class="sheet__head"><h3>Tee size guide</h3><button type="button" class="drawer__close" data-guide-close aria-label="Close size guide">${(window.MHIcons && window.MHIcons.close) || '×'}</button></div>
        <div class="sheet__body">
          <table class="sizetable"><thead><tr><th scope="col">Size</th><th scope="col">Width</th><th scope="col">Length</th></tr></thead><tbody>
            ${p.sizes.filter((z) => TEE_GUIDE[z]).map((z) => `<tr><th scope="row">${esc(z)}</th><td>${TEE_GUIDE[z][0]} in</td><td>${TEE_GUIDE[z][1]} in</td></tr>`).join('')}
          </tbody></table>
          <p class="note" style="margin:1rem 0 0">Gildan 5000 heavy cotton, unisex classic fit. Measured flat: width is armpit to armpit, length is collar seam to hem. These are the maker's figures and a shirt can vary a little either way.</p>
        </div>
      </dialog>` : ''}`;

    const stage = $('[data-stage]', root); const stageImg = $('[data-stage-img]', root); const flag = $('[data-stage-flag]', root);

    function update() {
      const c = p.colors[st.ci];
      const views = viewsOf(c);
      const tabs = views.map((v) => ({ ...v })).concat(artOf(p) ? [{ key: 'art', label: 'Design', url: artOf(p) }] : []);
      const cur = tabs.find((t) => t.key === st.view) || tabs[0];
      st.view = cur.key;

      // stage
      stage.style.setProperty('--tee', hexOf(c));
      stage.classList.toggle('is-art', cur.key === 'art');
      stageImg.src = cur.url;
      stageImg.alt = cur.key === 'art' ? `${name} — the design` : `${spoken(p)}${sw ? ` in ${c.name}` : ''}${views.length > 1 ? `, ${cur.label.toLowerCase()}` : ''}`;
      flag.hidden = !(cur.key === 'back');
      flag.textContent = 'Back print';

      // thumbs
      const thumbs = $('[data-thumbs]', root);
      thumbs.innerHTML = tabs.length > 1 ? tabs.map((t) => `<button type="button" class="pdp__thumb${t.key === 'art' ? ' pdp__thumb--art' : ''}" data-view="${t.key}" aria-pressed="${t.key === cur.key}" style="--tee:${hexOf(c)}"><img src="${esc(t.url)}" alt=""><span>${esc(t.label)}</span></button>`).join('') : '';

      // options
      const cn = $('[data-colour-name]', root); if (cn) cn.textContent = c.name;
      $$('.pdp__info [data-sw]', root).forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.sw) === st.ci)));
      if (st.size && !variantFor(p, c, st.size)) st.size = '';
      $('[data-sizes]', root).innerHTML = p.sizes.map((z) => `<button type="button" data-size="${esc(z)}" aria-pressed="${z === st.size}"${variantFor(p, c, z) ? '' : ' disabled'}>${esc(z)}</button>`).join('');

      // price + call to action
      const v = st.size ? variantFor(p, c, st.size) : null;
      $('[data-price]', root).textContent = v ? money(v.price_cents) : `${p.price_from ? 'from ' : ''}${money(p.price_cents)}`;
      $('[data-qty-n]', root).textContent = st.qty;
      const add = $('[data-pdp-add]', root);
      add.textContent = v ? `Add to basket — ${money(v.price_cents * st.qty)}` : 'Select a size';
      add.classList.toggle('is-waiting', !v);

      // shareable: the colour travels with the link
      const url = pdpHref(p, st.ci ? c.name : '');
      if (location.pathname + location.search !== url) history.replaceState(null, '', url);
    }

    root.addEventListener('click', (e) => {
      const t = e.target;
      const sws = t.closest('.pdp__info [data-sw]');
      if (sws) { st.ci = Number(sws.dataset.sw); return update(); }
      const th = t.closest('[data-view]');
      if (th) { st.view = th.dataset.view; return update(); }
      const sz = t.closest('[data-size]');
      if (sz) { st.size = sz.dataset.size; $('[data-size-opt]', root).classList.remove('is-missing'); return update(); }
      const q = t.closest('[data-qty]');
      if (q) { st.qty = Math.max(1, Math.min(25, st.qty + Number(q.dataset.qty))); return update(); }
      if (t.closest('[data-guide-open]')) return $('[data-guide]', root)?.showModal();
      if (t.closest('[data-guide-close]') || t.matches('dialog[data-guide]')) return $('[data-guide]', root)?.close();
      if (t.closest('[data-pdp-add]')) {
        const c = p.colors[st.ci]; const v = st.size ? variantFor(p, c, st.size) : null;
        if (!v) {
          const opt = $('[data-size-opt]', root);
          opt.classList.remove('is-missing'); void opt.offsetWidth; opt.classList.add('is-missing');
          opt.scrollIntoView({ block: 'center', behavior: 'smooth' });
          return;
        }
        addVariant(p, c, v, st.qty);
      }
    });

    update();

    // more from the same brand line — same kind of thing first
    const more = CATALOG.filter((x) => isMerch(x) && x.slug !== p.slug && x.line === p.line)
      .sort((a, b) => (b.kind === p.kind) - (a.kind === p.kind)).slice(0, 4);
    if (more.length) {
      $('[data-more-grid]', root).innerHTML = more.map((x) => merchCard(x, hasSwatches(p) ? p.colors[st.ci].name : '')).join('');
      $('[data-more]', root).hidden = false;
    }
  }

  /* ---------- delegation, toast, boot ---------- */
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('[data-cart-open]')) return openCart();
    if (t.closest('[data-cart-close]')) return closeCart();

    // merch cards — wherever they are on the site
    const card = t.closest('[data-pcard]');
    if (card) {
      const s = t.closest('[data-sw]'); if (s) return setCardColour(card, Number(s.dataset.sw));
      const q = t.closest('[data-quick]'); if (q) return toggleQuick(q);
      const z = t.closest('[data-qsize]'); if (z) return quickAdd(z);
      if (t.closest('[data-quick-close]')) return closeQuick();
    }
    if (!t.closest('[data-quick-panel]')) closeQuick();

    const add = t.closest('[data-add]'); if (add) { const p = byId.get(Number(add.dataset.add)); if (p) addItem({ product_id: p.id, pvid: 0, name: p.name, image_url: p.image_url, price_cents: p.price_cents, fulfillment: p.fulfillment_type, qty: 1 }); return; }
    const inc = t.closest('[data-inc]'); if (inc) { const c = readCart()[inc.dataset.inc]; return setQty(inc.dataset.inc, (c ? c.qty : 0) + 1); }
    const dec = t.closest('[data-dec]'); if (dec) { const c = readCart()[dec.dataset.dec]; return setQty(dec.dataset.dec, (c ? c.qty : 0) - 1); }
    if (t.closest('[data-checkout]')) return checkout(t.closest('[data-checkout]'));
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeCart(); closeQuick(); } });

  let toastEl, toastTimer;
  function toast(msg) { if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'toast'; toastEl.setAttribute('role', 'status'); document.body.appendChild(toastEl); } toastEl.textContent = msg; toastEl.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200); }

  async function boot() {
    try { const r = await fetch('/api/products'); CATALOG = (await r.json()).products || []; } catch { CATALOG = []; }
    byId = new Map(CATALOG.map((p) => [p.id, p]));
    bySlug = new Map(CATALOG.map((p) => [p.slug, p]));
    render(); renderShop(); renderFeatured(); renderMerch(); renderProductPage();
  }
  window.MH = { addItem, openCart, closeCart, toast };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
