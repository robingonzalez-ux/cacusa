// Wave 3 — funciones de descubrimiento y confianza, COMPARTIDAS por la tienda ES y EN (lee __LANG
// de app.js). Se carga justo después de app.js (script clásico): usa sus globales (PRODUCTS, cart,
// saveCart, updateCartUI, openCart, closeModal, esc, imgInner, _relatedCardHtml, _pcardHref,
// _waLink, __LS, currentProduct). app.js la llama con window.CacusaExtras.onModal(p) al abrir una
// ficha y .onBuyState(p) al pintar el botón de compra; todo con chequeos de null, porque las
// ~200 páginas físicas pueden traer el HTML anterior hasta que CI las regenere.
//   1. Vista previa del grabado (piezas personalized:true).
//   2. "Vistos recientemente" (localStorage, máx. 8) en la tienda y en la ficha.
//   3. "Completa el look": combo automático de 2–3 piezas de categorías complementarias con el
//      mismo tono de metal, con botón "Agregar el look" (respeta stock).
//   4. "Avísame cuando vuelva" en piezas agotadas (POST /stock/notify del Worker cacusa-admin);
//      si el endpoint no existe todavía (401/404/405) se esconde y queda un link a WhatsApp.
(function () {
  'use strict';
  var EN = typeof __LANG !== 'undefined' && __LANG === 'en';
  var NOTIFY_URL = (typeof ADMIN_WORKER_URL !== 'undefined' ? ADMIN_WORKER_URL : 'https://cacusa-admin.facturacioncacusa.workers.dev') + '/stock/notify';
  var RECENT_KEY = 'cacusa-recent', RECENT_MAX = 8;
  function tx(es, en) { return EN ? en : es; }
  function $(id) { return document.getElementById(id); }
  function prods() { return typeof PRODUCTS !== 'undefined' && Array.isArray(PRODUCTS) ? PRODUCTS : []; }
  function byId(id) { var s = String(id); return prods().find(function (p) { return String(p.id) === s; }) || null; }
  function nameOf(p) { return (EN && p.name_en) ? p.name_en : p.name; }
  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (_) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (_) {} }
  function ssGet(k) { try { return window.sessionStorage.getItem(k); } catch (_) { return null; } }
  function ssSet(k, v) { try { window.sessionStorage.setItem(k, v); } catch (_) {} }
  function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
  function money(n) { return '$' + (+n || 0).toFixed(2); }

  // ── 1. Vista previa del grabado ──────────────────────────────────────────────────────────
  // Texto sobre la foto (en el punto focal de la pieza), con la fuente script de la marca
  // (Pinyon Script, servida por el propio sitio) y un degradado dorado/rosado sutil.
  var engraveEl = null;
  function engraveNode() {
    var main = $('galleryMain');
    if (!main) return null;
    if (!engraveEl || !engraveEl.isConnected) {
      engraveEl = el('div', 'engrave-prev');
      engraveEl.setAttribute('aria-hidden', 'true');
      main.appendChild(engraveEl);
    }
    return engraveEl;
  }
  function engraveNote() {
    var field = $('modalPersonField');
    if (!field) return null;
    var n = $('engraveNote');
    if (!n) {
      n = el('p', 'engrave-note');
      n.id = 'engraveNote';
      n.textContent = tx('Vista previa aproximada; te confirmamos por WhatsApp', 'Approximate preview; we\'ll confirm on WhatsApp');
      var hint = $('modalPersonHint');
      if (hint) hint.parentNode.insertBefore(n, hint); else field.appendChild(n);
      var mini = el('div', 'engrave-mini');
      mini.id = 'engraveMini';
      mini.setAttribute('aria-hidden', 'true');
      mini.appendChild(el('span', 'engrave-prev engrave-prev--mini'));
      n.parentNode.insertBefore(mini, n);
    }
    return n;
  }
  function paintEngrave() {
    var p = typeof currentProduct !== 'undefined' ? currentProduct : null;
    var inp = $('modalPersonText');
    var node = engraveNode(), note = engraveNote();
    if (!node) return;
    var txt = inp ? String(inp.value || '').trim() : '';
    var on = !!(p && p.personalized && txt);
    node.textContent = on ? txt : '';
    node.hidden = !on;
    if (note) note.hidden = !on;
    var mini = $('engraveMini');
    if (mini) {
      mini.hidden = !on;
      if (on) {
        var img = (typeof getProductImages === 'function' ? getProductImages(p)[0] : p.imageUrl) || '';
        mini.style.backgroundImage = img ? 'url("' + String(img).replace(/["\\\n]/g, '') + '")' : '';
        mini.style.backgroundPosition = (isFinite(+p.focalX) ? +p.focalX : 50) + '% ' + (isFinite(+p.focalY) ? +p.focalY : 50) + '%';
        mini.firstChild.textContent = txt;
      }
    }
    if (!on) return;
    var fx = Number(p.focalX), fy = Number(p.focalY);
    fx = isFinite(fx) ? Math.max(20, Math.min(80, fx)) : 50;
    fy = isFinite(fy) ? Math.max(25, Math.min(80, fy)) : 55;
    node.style.left = fx + '%';
    node.style.top = fy + '%';
    node.style.fontSize = (txt.length > 14 ? 26 : txt.length > 8 ? 32 : 40) + 'px';
  }
  (function () {
    var inp = $('modalPersonText');
    if (inp) inp.addEventListener('input', paintEngrave);
  })();

  // ── 2. Vistos recientemente ──────────────────────────────────────────────────────────────
  function recentIds() {
    try { var a = JSON.parse(lsGet(RECENT_KEY) || '[]'); return Array.isArray(a) ? a.map(String).slice(0, RECENT_MAX) : []; } catch (_) { return []; }
  }
  function pushRecent(p) {
    var ids = recentIds().filter(function (x) { return x !== String(p.id); });
    ids.unshift(String(p.id));
    lsSet(RECENT_KEY, JSON.stringify(ids.slice(0, RECENT_MAX)));
  }
  function recentProducts(excludeId) {
    return recentIds().filter(function (x) { return x !== String(excludeId); }).map(byId).filter(Boolean);
  }
  function cardHtml(p) {
    if (typeof _relatedCardHtml === 'function') return _relatedCardHtml(p);
    return '<a class="related-card" href="' + esc(_pcardHref(p)) + '"><div class="related-card-body"><div class="related-card-name">' + esc(nameOf(p)) + '</div><div class="related-card-price">' + money(p.price) + '</div></div></a>';
  }
  function rowHtml(title, list, id) {
    return '<h2 class="x-row-h" id="' + id + 'H">' + esc(title) + '</h2><div class="related-grid x-row-grid">' + list.map(cardHtml).join('') + '</div>';
  }
  function renderStoreRecent() {
    var wrap = document.querySelector('.store-grid-wrap');
    if (!wrap || !prods().length) return;
    var sec = $('recentRow');
    var list = recentProducts(window.__CACUSA_STATIC_PRODUCT_ID || null);
    if (!list.length) { if (sec) sec.hidden = true; return; }
    if (!sec) {
      sec = el('section', 'store-body x-row');
      sec.id = 'recentRow';
      sec.setAttribute('aria-labelledby', 'recentRowH');
      wrap.parentNode.insertBefore(sec, wrap.nextSibling);
    }
    sec.innerHTML = rowHtml(tx('Vistos recientemente', 'Recently viewed'), list, 'recentRow');
    sec.hidden = false;
  }
  function renderModalRecent(p) {
    var box = document.querySelector('#modal-overlay .modal-box');
    if (!box) return;
    var sec = $('modalRecent');
    if (!sec) {
      sec = el('div', 'x-row x-row--modal');
      sec.id = 'modalRecent';
      sec.setAttribute('role', 'region');
      sec.setAttribute('aria-labelledby', 'modalRecentH');
      box.appendChild(sec);
    }
    var list = recentProducts(p.id);
    sec.hidden = !list.length;
    sec.innerHTML = list.length ? rowHtml(tx('Vistos recientemente', 'Recently viewed'), list.slice(0, 4), 'modalRecent') : '';
  }

  // ── 3. Completa el look ──────────────────────────────────────────────────────────────────
  var COMPLEMENT = {
    anillos: ['aretes', 'cadenas', 'pulseras'], cadenas: ['aretes', 'pulseras', 'anillos'], aretes: ['cadenas', 'anillos', 'pulseras'],
    pulseras: ['anillos', 'cadenas', 'aretes'], 'ear cuff': ['cadenas', 'anillos', 'pulseras'], 'hand chain': ['aretes', 'cadenas', 'anillos'],
    hombres: ['hombres', 'cadenas', 'pulseras'], parejas: ['parejas', 'cadenas', 'pulseras'], juegos: ['anillos', 'pulseras', 'aretes']
  };
  // Tono del metal: dorado / plateado; null = no se sabe (combina con cualquiera).
  function tone(p) {
    var t = ((p.material || '') + ' ' + (p.name || '') + ' ' + (p.desc || p.description || '')).toLowerCase();
    var gold = /\boro\b|gold|dorad|18k/.test(t), silver = /plata|rodio|plateado|silver|rhodium/.test(t);
    if (gold && !silver) return 'gold';
    if (silver && !gold) return 'silver';
    if (/baño de oro|gold filled|oro/.test(String(p.material || '').toLowerCase())) return 'gold';
    return null;
  }
  function lookFor(p) {
    var cat = String(p.cat || p.category || '').toLowerCase();
    var cats = COMPLEMENT[cat] || ['cadenas', 'aretes', 'anillos'];
    var tp = tone(p), used = {}, out = [];
    used[String(p.id)] = 1;
    (typeof cart !== 'undefined' ? cart : []).forEach(function (i) { used[String(i.id)] = 1; });
    var price = +p.price || 0;
    cats.forEach(function (c) {
      if (out.length >= 3) return;
      var best = prods().filter(function (x) {
        return x.available !== false && !used[String(x.id)] && String(x.cat || x.category || '').toLowerCase() === c &&
          x.imageUrl && (!tp || !tone(x) || tone(x) === tp);
      }).sort(function (a, b) {
        var ba = typeof _isBestseller === 'function' ? _isBestseller(b) - _isBestseller(a) : 0;
        return (tone(b) === tp) - (tone(a) === tp) || ba || (Math.abs(+a.price - price) - Math.abs(+b.price - price));
      })[0];
      if (best) { out.push(best); used[String(best.id)] = 1; }
    });
    return out;
  }
  function renderLook(p) {
    // Junto a la compra (antes de los acordeones), en la columna de la ficha.
    var anchor = $('modalAccs') || $('relatedProducts');
    var sec = $('modalLook');
    // Si el panel ya armó un combo real con esta pieza, ese manda (sección de combos de siempre).
    var hasCombo = typeof COMBOS !== 'undefined' && COMBOS.some(function (c) { return (c.items || []).map(String).indexOf(String(p.id)) !== -1; });
    var items = hasCombo ? [] : lookFor(p);
    if (!anchor || items.length < 2) { if (sec) { sec.hidden = true; sec.innerHTML = ''; } return; }
    if (!sec) {
      sec = el('div', 'x-look');
      sec.id = 'modalLook';
      sec.setAttribute('role', 'region');
      sec.setAttribute('aria-labelledby', 'modalLookH');
      anchor.parentNode.insertBefore(sec, anchor);
    }
    var all = (p.available !== false ? [p] : []).concat(items);
    var total = all.reduce(function (s, x) { return s + (+x.price || 0); }, 0);
    sec.hidden = false;
    sec.innerHTML = '<h2 class="x-row-h" id="modalLookH">' + tx('Completa el look', 'Complete the look') + '</h2>' +
      '<div class="x-look-list">' + items.map(function (x) {
        return '<a class="x-look-item" href="' + esc(_pcardHref(x)) + '" data-id="' + esc(x.id) + '">' +
          '<span class="x-look-img">' + imgInner(x, x.name, { sizes: '96px' }) + '</span>' +
          '<span class="x-look-name">' + esc(nameOf(x)) + '</span><span class="x-look-price">' + money(x.price) + '</span></a>';
      }).join('') + '</div>' +
      '<div class="x-look-foot"><span class="x-look-total">' + tx('Total del look: ', 'Look total: ') + '<strong>' + money(total) + '</strong> · ' +
      all.length + ' ' + tx('piezas', 'pieces') + '</span>' +
      '<button type="button" class="x-look-btn" id="modalLookBtn">' + tx('Agregar el look', 'Add the look') + '</button></div>';
    sec.querySelectorAll('.x-look-item').forEach(function (a) {
      a.addEventListener('click', function (e) {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        openModal(byId(a.getAttribute('data-id')).id);
      });
    });
    $('modalLookBtn').addEventListener('click', function () { addLook(p, items, this); });
  }
  function addLook(p, items, btn) {
    if (btn.classList.contains('added')) return;
    var list = (p.available !== false ? [p] : []).concat(items).filter(function (x) { return x && x.available !== false; });
    if (!list.length) return;
    var person = '';
    var inp = $('modalPersonText');
    if (p.personalized && inp && typeof _sanitizePersonText === 'function') person = _sanitizePersonText(inp.value).clean.trim().slice(0, 20);
    var now = Date.now();
    list.forEach(function (x, i) {
      var pz = x === p ? person : '';
      var material = x.material || '';
      var line = cart.find(function (it) { return !it.isCombo && it.id === x.id && (it.personalization || '') === pz && (it.material || '') === material; });
      if (line) line.qty = Math.min(typeof MAX_QTY !== 'undefined' ? MAX_QTY : 10, (line.qty || 1) + 1);
      else cart.push(Object.assign({}, x, { personalization: pz, material: material, cartId: now + i, qty: 1 }));
    });
    saveCart(); updateCartUI();
    btn.textContent = tx('✓ Look agregado', '✓ Look added');
    btn.classList.add('added');
    setTimeout(function () { closeModal(); openCart(); }, 800);
  }

  // ── 4. Avísame cuando vuelva ─────────────────────────────────────────────────────────────
  var BIS_OFF = 'cacusa-bis-off';
  function waAsk(p) {
    var t = tx('Hola, ¿va a volver a estar disponible: ', 'Hi! Will this be back in stock: ') + nameOf(p) + '?';
    return typeof _waLink === 'function' ? _waLink(t) : 'https://wa.me/17867375336?text=' + encodeURIComponent(t);
  }
  function waHtml(p) {
    return '<a class="bis-wa" href="' + esc(waAsk(p)) + '" target="_blank" rel="noopener">' + tx('Pregúntanos por WhatsApp', 'Ask us on WhatsApp') + '</a>';
  }
  function bisBox() {
    var bar = $('modalBuybar');
    if (!bar) return null;
    var box = $('modalBis');
    if (!box) {
      box = el('div', 'bis');
      box.id = 'modalBis';
      bar.parentNode.insertBefore(box, bar.nextSibling);
    }
    return box;
  }
  function renderBis(p) {
    var box = bisBox();
    if (!box) return;
    var bar = $('modalBuybar'), qtyEl = document.querySelector('#modal-overlay .modal-qty');
    var soldOut = p && p.available === false;
    if (bar) bar.hidden = soldOut;
    if (qtyEl) qtyEl.hidden = soldOut;
    if (!soldOut) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    if (ssGet(BIS_OFF)) {
      box.innerHTML = '<p class="bis-h">' + tx('Esta pieza está agotada.', 'This piece is sold out.') + '</p>' + waHtml(p);
      return;
    }
    var priv = '/privacidad.html';
    box.innerHTML =
      '<form class="bis-form" novalidate>' +
      '<p class="bis-h" id="bisH">' + tx('Agotada por ahora — ¿te avisamos cuando vuelva?', 'Sold out for now — want us to let you know when it\'s back?') + '</p>' +
      '<label class="sr-only" for="bisEmail">' + tx('Tu correo', 'Your email') + '</label>' +
      '<div class="bis-row"><input class="bis-input" id="bisEmail" type="email" inputmode="email" autocomplete="email" maxlength="80" required aria-describedby="bisConsent bisMsg" placeholder="' + tx('tu@correo.com', 'you@email.com') + '">' +
      '<button type="submit" class="bis-btn">' + tx('Avísame cuando vuelva', 'Notify me when it\'s back') + '</button></div>' +
      '<p class="bis-consent" id="bisConsent">' + tx('Usaremos tu correo solo para avisarte cuando esta pieza vuelva a estar disponible. ', 'We\'ll only use your email to let you know when this piece is back in stock. ') +
      '<a href="' + priv + '" target="_blank" rel="noopener">' + tx('Política de privacidad', 'Privacy policy') + '</a></p>' +
      '<p class="bis-msg" id="bisMsg" role="status" aria-live="polite"></p></form>';
    var form = box.querySelector('form'), msg = $('bisMsg'), inp = $('bisEmail'), btn = box.querySelector('.bis-btn');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var email = String(inp.value || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        msg.textContent = tx('Escribe un correo válido.', 'Please enter a valid email.');
        inp.setAttribute('aria-invalid', 'true'); inp.focus(); return;
      }
      inp.removeAttribute('aria-invalid');
      btn.disabled = true;
      msg.textContent = tx('Enviando…', 'Sending…');
      var ctl = 'AbortController' in window ? new AbortController() : null;
      var to = setTimeout(function () { if (ctl) ctl.abort(); }, 8000);
      fetch(NOTIFY_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: String(p.id), email: email, lang: EN ? 'en' : 'es' }), signal: ctl ? ctl.signal : undefined })
        .then(function (r) {
          clearTimeout(to);
          if (r.status === 401 || r.status === 404 || r.status === 405) {
            // Endpoint todavía no desplegado: se esconde la función en esta sesión.
            ssSet(BIS_OFF, '1');
            box.innerHTML = '<p class="bis-h">' + tx('Esta pieza está agotada.', 'This piece is sold out.') + '</p>' + waHtml(p);
            return null;
          }
          if (r.status === 429) { msg.textContent = tx('Recibimos varios pedidos seguidos. Prueba de nuevo en unos minutos.', 'Too many requests. Please try again in a few minutes.'); btn.disabled = false; return null; }
          return r.json().catch(function () { return {}; }).then(function (d) {
            if (r.ok && d && d.ok === true) {
              form.innerHTML = '<p class="bis-ok" role="status">' + tx('✓ Listo: te escribiremos a ', '✓ Done: we\'ll email ') + esc(email) + tx(' cuando vuelva.', ' when it\'s back.') + '</p>';
            } else {
              msg.innerHTML = esc(tx('No pudimos guardar tu aviso. ', 'We couldn\'t save your alert. ')) + waHtml(p);
              btn.disabled = false;
            }
          });
        })
        .catch(function () {
          clearTimeout(to);
          msg.innerHTML = esc(tx('No pudimos conectar. ', 'We couldn\'t connect. ')) + waHtml(p);
          btn.disabled = false;
        });
    });
  }

  // ── Ganchos ──────────────────────────────────────────────────────────────────────────────
  var api = window.CacusaExtras = {
    onModal: function (p) {
      if (!p) return;
      try { paintEngrave(); } catch (_) {}
      try { renderBis(p); } catch (_) {}
      try { renderLook(p); } catch (_) {}
      try { renderModalRecent(p); } catch (_) {}
      try { pushRecent(p); renderStoreRecent(); } catch (_) {}
    },
    onBuyState: function (p) { try { renderBis(p); } catch (_) {} },
    onGrid: function () { try { renderStoreRecent(); } catch (_) {} },
    _tone: tone, _lookFor: lookFor
  };
  // La tienda puede haber abierto una ficha antes de que cargara este archivo (?p= / página física).
  function boot() {
    renderStoreRecent();
    var m = $('modal-overlay');
    if (m && m.classList.contains('open') && typeof currentProduct !== 'undefined' && currentProduct) api.onModal(currentProduct);
  }
  if (prods().length) boot(); else window.addEventListener('load', boot);
})();
