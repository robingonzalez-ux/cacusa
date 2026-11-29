// Navegación global (wave 3) — comportamiento del encabezado que arma .github/scripts/site_nav.py
// en TODAS las páginas (landing, tienda, fichas, categorías, colecciones, Lovers y guías).
// Sin este archivo todo sigue funcionando con links reales: el menú móvil abre con :target y el
// desplegable "Tienda" con :hover/:focus-within. Con JS:
//   - menú lateral móvil: trampa de foco (la de la tienda si existe — misma pila de overlays —, si
//     no una propia con el mismo algoritmo), Escape cierra y devuelve el foco al botón;
//   - desplegable de colecciones/categorías: botón con aria-expanded, Escape, clic afuera;
//   - contador del carrito fuera de la tienda (lee el mismo localStorage 'cacusa-cart');
//   - barra transparente del landing que se vuelve sólida al bajar;
//   - guarda la preferencia de idioma al tocar ES/EN (el link ya lleva a la URL del otro idioma).
(function () {
  'use strict';
  var root = document.documentElement;
  root.classList.add('sn-js');
  var nav = document.getElementById('siteNav');
  var drawer = document.getElementById('snDrawer');
  if (!nav) return;
  var burger = nav.querySelector('.sn-burger');
  var scrim = drawer ? drawer.nextElementSibling : null;
  var lang = (root.getAttribute('lang') || 'es').slice(0, 2) === 'en' ? 'en' : 'es';

  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (_) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (_) {} }

  // ── Idioma ──
  document.querySelectorAll('[data-sn-lang]').forEach(function (a) {
    a.addEventListener('click', function () { lsSet('cacusa-lang', a.getAttribute('data-sn-lang')); });
  });

  // ── Contador del carrito (en la tienda lo mantiene app.js: updateCartUI) ──
  function cartCount() {
    try {
      var c = JSON.parse(lsGet('cacusa-cart') || '[]');
      return Array.isArray(c) ? c.reduce(function (s, i) { return s + (Number(i && i.qty) || 1); }, 0) : 0;
    } catch (_) { return 0; }
  }
  var countEl = document.getElementById('cartCount');
  var cartBtn = document.getElementById('cartBtn');
  function paintCount() {
    if (!countEl || typeof window.updateCartUI === 'function') return;
    var n = cartCount();
    countEl.textContent = String(n);
  }
  paintCount();
  window.addEventListener('storage', function (e) { if (e.key === 'cacusa-cart') paintCount(); });
  // Etiqueta accesible con el número (el contador visible es aria-hidden)
  function labelCart() {
    if (!cartBtn || !countEl) return;
    var n = parseInt(countEl.textContent, 10) || 0;
    cartBtn.setAttribute('aria-label', (lang === 'en' ? 'Cart, ' + n + (n === 1 ? ' item' : ' items') : 'Carrito, ' + n + (n === 1 ? ' pieza' : ' piezas')));
  }
  labelCart();
  if (countEl && 'MutationObserver' in window) new MutationObserver(labelCart).observe(countEl, { childList: true, characterData: true, subtree: true });

  // ── Barra transparente del landing ──
  if (nav.classList.contains('sn--overlay')) {
    var onScroll = function () { nav.classList.toggle('sn--solid', window.scrollY > 70); };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  // ── Desplegable "Tienda" (colecciones + categorías) ──
  var dd = nav.querySelector('.sn-dd');
  var ddBtn = dd && dd.querySelector('.sn-dd-btn');
  function setDd(open) {
    if (!dd || !ddBtn) return;
    dd.classList.toggle('open', open);
    ddBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  if (dd && ddBtn) {
    ddBtn.addEventListener('click', function (e) { e.stopPropagation(); setDd(!dd.classList.contains('open')); });
    var hoverT = null;
    dd.addEventListener('mouseenter', function () { clearTimeout(hoverT); dd.classList.add('sn-hover'); });
    dd.addEventListener('mouseleave', function () { hoverT = setTimeout(function () { dd.classList.remove('sn-hover'); setDd(false); }, 160); });
    document.addEventListener('click', function (e) { if (!dd.contains(e.target)) setDd(false); });
    dd.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && dd.classList.contains('open')) { e.stopPropagation(); setDd(false); ddBtn.focus(); }
    });
    dd.addEventListener('focusout', function (e) { if (!dd.contains(e.relatedTarget)) setDd(false); });
  }

  // ── Menú lateral ──
  if (!drawer || !burger) return;
  var release = null;
  function ownTrap(el, onClose) {
    var SEL = 'a[href],button:not([disabled]),summary,input:not([disabled]),[tabindex]:not([tabindex="-1"])';
    var prev = document.activeElement;
    function items() { return Array.prototype.filter.call(el.querySelectorAll(SEL), function (x) { return x.offsetParent !== null; }); }
    function onKey(e) {
      if (e.key === 'Escape') { onClose(); return; }
      if (e.key !== 'Tab') return;
      var list = items(); if (!list.length) return;
      var first = list[0], last = list[list.length - 1];
      if (!el.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', onKey);
    var f = items()[0]; if (f) { try { f.focus({ preventScroll: true }); } catch (_) { f.focus(); } }
    return function () {
      document.removeEventListener('keydown', onKey);
      if (prev && prev.focus && prev.isConnected) { try { prev.focus({ preventScroll: true }); } catch (_) { prev.focus(); } }
    };
  }
  function isOpen() { return drawer.classList.contains('open'); }
  function openDrawer() {
    if (isOpen()) return;
    drawer.classList.add('open');
    burger.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
    void drawer.offsetWidth;
    release = typeof window.trapFocus === 'function' ? window.trapFocus(drawer, closeDrawer) : ownTrap(drawer, closeDrawer);
  }
  function closeDrawer() {
    if (!isOpen()) return;
    drawer.classList.remove('open');
    burger.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
    if (release) { var r = release; release = null; r(); }
    if (document.activeElement === document.body || drawer.contains(document.activeElement)) burger.focus();
    if (location.hash === '#snDrawer') history.replaceState(history.state, '', location.pathname + location.search);
  }
  window._closeNavDrawer = closeDrawer;
  window.cacusaOpenNav = openDrawer;
  burger.addEventListener('click', function (e) { e.preventDefault(); isOpen() ? closeDrawer() : openDrawer(); });
  var closeBtn = drawer.querySelector('.sn-d-close');
  if (closeBtn) closeBtn.addEventListener('click', function (e) { e.preventDefault(); closeDrawer(); });
  if (scrim) scrim.addEventListener('click', closeDrawer);
  // Un link del menú navega (o, en la tienda, filtra en el lugar): el menú se cierra igual.
  drawer.addEventListener('click', function (e) {
    var a = e.target.closest('a[href]');
    if (a && a !== closeBtn && !a.hasAttribute('data-sn-lang')) setTimeout(closeDrawer, 0);
  });
  // Botón de "atrás" con el menú abierto por :target (sin JS al cargar): se normaliza a .open
  if (location.hash === '#snDrawer') { history.replaceState(history.state, '', location.pathname + location.search); openDrawer(); }
  // Al pasar a escritorio con el menú abierto, se cierra.
  if (window.matchMedia) {
    var mq = window.matchMedia('(min-width: 901px)');
    var onMq = function () { if (mq.matches) closeDrawer(); };
    if (mq.addEventListener) mq.addEventListener('change', onMq); else if (mq.addListener) mq.addListener(onMq);
  }
})();
