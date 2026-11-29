// Medidor de talla de anillo (wave 3) — guia-tallas.html y en/guia-tallas.html (generada).
// Dos formas: (1) en pantalla: se calibra con una tarjeta de crédito (85,6 mm de ancho, estándar
// ISO/IEC 7810 ID-1) y se ajusta un círculo al diámetro interior de un anillo que ya le queda bien;
// (2) escribiendo la circunferencia del dedo (o el diámetro) en mm. El resultado sale de la MISMA
// tabla de la página (#ringTable: talla US, diámetro, circunferencia, talla Ecuador): la fila de
// circunferencia más cercana. Sin datos duplicados en el JS.
(function () {
  'use strict';
  var root = document.getElementById('ringSizer');
  var table = document.getElementById('ringTable');
  if (!root || !table) return;
  var en = (document.documentElement.lang || 'es').slice(0, 2) === 'en';
  var CARD_MM = 85.6;
  var T = en ? {
    res: 'Your size: US {us} · Ecuador {ec}', between: 'You fall between US {a} and {b}: we suggest the larger one ({b}), or message us on WhatsApp.',
    out: 'That measurement is outside our table (US 5 to 9). Message us on WhatsApp and we\'ll help you.',
    diam: 'Inner diameter: {d} mm · circumference: {c} mm', invalid: 'Enter a measurement in millimeters (e.g. 54).'
  } : {
    res: 'Tu talla: US {us} · Ecuador {ec}', between: 'Quedas entre US {a} y {b}: te sugerimos la mayor ({b}), o escríbenos por WhatsApp.',
    out: 'Esa medida queda fuera de nuestra tabla (US 5 a 9). Escríbenos por WhatsApp y te ayudamos.',
    diam: 'Diámetro interior: {d} mm · circunferencia: {c} mm', invalid: 'Escribe una medida en milímetros (por ej. 54).'
  };
  function fmt(s, o) { return s.replace(/\{(\w+)\}/g, function (_, k) { return o[k]; }); }
  function num(s) { return parseFloat(String(s).replace(',', '.')); }
  var rows = Array.prototype.map.call(table.tBodies[0].rows, function (tr) {
    var c = tr.cells;
    return { us: c[0].textContent.trim(), diam: num(c[1].textContent), circ: num(c[2].textContent), ec: c[3] ? c[3].textContent.trim() : '—' };
  }).filter(function (r) { return isFinite(r.circ); });

  // Talla para una circunferencia (mm). Exportada para pruebas.
  function sizeFor(circ) {
    if (!isFinite(circ) || circ <= 0) return null;
    var first = rows[0], last = rows[rows.length - 1];
    var step = rows.length > 1 ? (rows[1].circ - rows[0].circ) : 1.3;
    if (circ < first.circ - step / 2 || circ > last.circ + step / 2) return { out: true, circ: circ };
    var best = rows[0];
    rows.forEach(function (r) { if (Math.abs(r.circ - circ) < Math.abs(best.circ - circ)) best = r; });
    var i = rows.indexOf(best);
    var other = circ > best.circ ? rows[i + 1] : rows[i - 1];
    var between = other && Math.abs(circ - best.circ) > step * 0.35 && Math.abs(circ - other.circ) > step * 0.35;
    return { row: best, other: between ? other : null, circ: circ };
  }
  window.cacusaRingSize = sizeFor;

  var out = root.querySelector('.rs-out');
  function show(circ, diamShown) {
    var r = sizeFor(circ);
    if (!r) { out.textContent = T.invalid; return; }
    var lines = [];
    if (r.out) lines.push(T.out);
    else {
      lines.push(fmt(T.res, { us: r.row.us, ec: r.row.ec }));
      if (r.other) {
        var a = r.row.circ < r.other.circ ? r.row : r.other, b = a === r.row ? r.other : r.row;
        lines.push(fmt(T.between, { a: a.us, b: b.us }));
      }
    }
    lines.push(fmt(T.diam, { d: (diamShown || circ / Math.PI).toFixed(1), c: circ.toFixed(1) }));
    out.innerHTML = '';
    lines.forEach(function (l, i) { var p = document.createElement(i === 0 ? 'strong' : 'p'); p.textContent = l; out.appendChild(p); });
  }

  // ── Modo en pantalla ──
  var card = root.querySelector('.rs-card'), cardIn = root.querySelector('#rsCard');
  var ring = root.querySelector('.rs-ring'), ringIn = root.querySelector('#rsRing');
  function lsGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
  var saved = num(lsGet('cacusa-ring-card-px'));
  if (isFinite(saved) && saved >= 160 && saved <= 560) cardIn.value = saved;
  function pxPerMm() { return +cardIn.value / CARD_MM; }
  function paintScreen() {
    card.style.width = cardIn.value + 'px';
    card.style.height = (+cardIn.value * 53.98 / CARD_MM) + 'px';
    var d = +ringIn.value / 10;                // mm (el slider va en décimas de mm)
    var px = d * pxPerMm();
    ring.style.width = ring.style.height = px + 'px';
    ringIn.setAttribute('aria-valuetext', d.toFixed(1) + ' mm');
    show(d * Math.PI, d);
  }
  cardIn.addEventListener('input', function () { lsSet('cacusa-ring-card-px', cardIn.value); paintScreen(); });
  ringIn.addEventListener('input', paintScreen);

  // ── Modo medida ──
  var form = root.querySelector('.rs-form'), mmIn = root.querySelector('#rsMm'), kind = root.querySelector('#rsKind');
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var v = num(mmIn.value);
    if (!isFinite(v) || v <= 0) { out.textContent = T.invalid; return; }
    if (kind.value === 'diam') show(v * Math.PI, v); else show(v);
  });

  // ── Pestañas ──
  var tabs = root.querySelectorAll('[role="tab"]');
  function select(tab) {
    tabs.forEach(function (t) {
      var on = t === tab;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    });
    if (tab.id === 'rsTabScreen') paintScreen(); else out.textContent = '';
  }
  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () { select(t); });
    t.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      var n = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      n.focus(); select(n);
    });
  });
  root.hidden = false;
  // El rectángulo nunca puede ser más ancho que su caja (si no, se deformaría): el tope del
  // control es el ancho disponible.
  var stage = card.parentNode;
  function fitMax() {
    var w = Math.floor(stage.clientWidth) || 560;
    cardIn.max = String(Math.max(160, Math.min(560, w)));
    if (+cardIn.value > +cardIn.max) cardIn.value = cardIn.max;
  }
  fitMax();
  window.addEventListener('resize', function () { fitMax(); paintScreen(); });
  var noJs = document.getElementById('ringSizerNoJs');
  if (noJs) noJs.hidden = true;
  select(tabs[0]);
})();
