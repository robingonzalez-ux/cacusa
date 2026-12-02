/* CACUSA · Apple Pay / Google Pay / Afterpay dentro del checkout (wave 3).
 *
 * Compartido por la tienda ES y EN. Lo carga app.js (_walletsSync) SOLO cuando
 * config.payments.inlineWallets === true en data/products.json y la clienta llega al paso 2
 * del checkout — con el flag apagado este archivo ni siquiera se descarga y el checkout es
 * exactamente el de siempre (link de pago de Square). El SDK de Square
 * (web.squarecdn.com/v1/square.js) también se carga recién acá, una sola vez.
 *
 * El monto NUNCA sale de los números del navegador: se pide /quote a cacusa-square (mismo
 * cálculo que el link de pago: recargo, envío, impuesto, cupón, tarjeta de regalo) y con ESE
 * total se arma el paymentRequest. /pay/token vuelve a calcular y rechaza si no coincide.
 *
 * Cualquier falla del SDK (no carga, método no soportado, cuenta sin Apple Pay…) oculta este
 * bloque: el botón "Pagar con Square" (link de pago) sigue ahí debajo como siempre.
 * Nunca se loguea ni se guarda el token.
 */
(function () {
  'use strict';

  var SDK_URL = 'https://web.squarecdn.com/v1/square.js';
  var MERCHANT_LABEL = 'CACUSA by Taitus';

  var STR = {
    es: {
      title: 'Pago rápido',
      or: 'o elige otro método',
      processing: 'Procesando tu pago…',
      declined: 'Tu pago fue rechazado y no se cobró nada. Prueba con otra tarjeta o usa "Pagar con Square".',
      cancelled: 'Cancelaste el pago. No se cobró nada.',
      network: 'No pudimos confirmar el pago por un problema de conexión. Revisa tu conexión e intenta de nuevo — nunca se cobra dos veces.',
      sdk: 'Este método de pago no está disponible ahora. Usa "Pagar con Square" o Zelle.',
      totalChanged: 'El total se actualizó. Revísalo e intenta de nuevo.',
      inProgress: 'Este pago ya se está procesando. Espera un momento antes de intentar de nuevo.',
      generic: 'No pudimos procesar el pago. Intenta de nuevo, usa "Pagar con Square" o escríbenos por WhatsApp.',
      applePay: 'Pagar con Apple Pay',
      afterpayNote: 'Afterpay: 4 pagos sin intereses (solo EE.UU.).',
    },
    en: {
      title: 'Express checkout',
      or: 'or choose another method',
      processing: 'Processing your payment…',
      declined: 'Your payment was declined and you were not charged. Try another card or use "Pay with Square".',
      cancelled: 'Payment cancelled. You were not charged.',
      network: 'We could not confirm the payment because of a connection problem. Check your connection and try again — you will never be charged twice.',
      sdk: 'This payment method is not available right now. Use "Pay with Square" or Zelle.',
      totalChanged: 'The total was updated. Please review it and try again.',
      inProgress: 'This payment is already being processed. Please wait a moment before trying again.',
      generic: 'We could not process the payment. Try again, use "Pay with Square" or message us on WhatsApp.',
      applePay: 'Pay with Apple Pay',
      afterpayNote: 'Afterpay: 4 interest-free payments (US only).',
    },
  };

  var H = null;              // hooks que pasa app.js
  var cfgP = null;           // promesa de /pub/pay-config
  var sdkP = null;           // promesa de Square.payments(...)
  var payments = null;
  var st = {
    sig: '', quote: null, seq: 0, failed: false, busy: false,
    apple: null, gpay: null, afterpay: null,
    idemKey: '', idemFor: '',
  };
  var debounceT = null;

  function s(k) { return STR[H && H.lang === 'en' ? 'en' : 'es'][k]; }
  function $(id) { return document.getElementById(id); }

  function ensureDom() {
    if ($('coWallets')) return true;
    var step2 = $('coStep2');
    var grid = step2 && step2.querySelector('.pay-method-grid');
    if (!grid) return false;
    var anchor = grid.previousElementSibling && grid.previousElementSibling.classList.contains('co-section') ? grid.previousElementSibling : grid;
    if (!$('coWalletsStyle')) {
      var css = document.createElement('style');
      css.id = 'coWalletsStyle';
      css.textContent =
        '.co-wallets{margin:0 0 18px}' +
        '.co-wallets[hidden]{display:none}' +
        '.co-wallets-title{font-family:var(--fu);font-size:11px;font-weight:700;color:var(--ink-muted);letter-spacing:.1em;text-transform:uppercase;margin:0 0 10px}' +
        '.co-wallets-btns{display:flex;flex-direction:column;gap:10px}' +
        '.co-wallet-slot{min-height:48px;width:100%}' +
        '.co-wallet-slot[hidden]{display:none}' +
        '.co-wallet-apple{display:block;width:100%;height:48px;border:0;border-radius:8px;cursor:pointer;background:#000;color:#fff;font:600 16px/48px -apple-system,BlinkMacSystemFont,sans-serif}' +
        '@supports (-webkit-appearance:-apple-pay-button){.co-wallet-apple{-webkit-appearance:-apple-pay-button;-apple-pay-button-type:buy;-apple-pay-button-style:black;font-size:0;color:transparent}}' +
        '.co-wallet-apple:focus-visible,.co-wallet-slot:focus-within{outline:2px solid var(--pink,#C0336E);outline-offset:2px}' +
        '.co-wallets.busy .co-wallets-btns{opacity:.5;pointer-events:none}' +
        '.co-wallets-msg{font-family:var(--fu);font-size:13px;color:var(--ink-muted);margin-top:8px;min-height:0}' +
        '.co-wallets-note{font-family:var(--fu);font-size:12px;color:var(--ink-muted);margin-top:6px}' +
        '.co-wallets-or{display:flex;align-items:center;gap:10px;margin:16px 0 4px;font-family:var(--fu);font-size:12px;color:var(--ink-muted)}' +
        '.co-wallets-or:before,.co-wallets-or:after{content:"";flex:1;height:1px;background:var(--ink-light,#ddd)}';
      document.head.appendChild(css);
    }
    var box = document.createElement('div');
    box.className = 'co-wallets';
    box.id = 'coWallets';
    box.hidden = true;
    box.innerHTML =
      '<div class="co-wallets-title" id="coWalletsTitle"></div>' +
      '<div class="co-wallets-btns" role="group" aria-labelledby="coWalletsTitle">' +
        '<button type="button" class="co-wallet-apple co-wallet-slot" id="coWalletApple" hidden></button>' +
        '<div class="co-wallet-slot" id="coWalletGpay" hidden></div>' +
        '<div class="co-wallet-slot" id="coWalletAfterpay" hidden></div>' +
      '</div>' +
      '<div class="co-wallets-note" id="coWalletAfterpayNote" hidden></div>' +
      '<div class="co-wallets-msg" id="coWalletMsg" role="status" aria-live="polite"></div>' +
      '<div class="co-wallets-or" aria-hidden="true"><span id="coWalletsOr"></span></div>';
    step2.insertBefore(box, anchor);
    $('coWalletsTitle').textContent = s('title');
    $('coWalletsOr').textContent = s('or');
    var ap = $('coWalletApple');
    ap.textContent = s('applePay');
    ap.setAttribute('aria-label', s('applePay'));
    ap.setAttribute('lang', H.lang === 'en' ? 'en' : 'es');
    // Apple Pay exige que tokenize() se llame directo en el gesto del click (sin await antes).
    ap.addEventListener('click', function () { if (st.apple) pay('apple_pay', st.apple); });
    $('coWalletGpay').addEventListener('click', function () { if (st.gpay) pay('google_pay', st.gpay); });
    $('coWalletAfterpay').addEventListener('click', function () { if (st.afterpay) pay('afterpay', st.afterpay); });
    return true;
  }

  // Con el bloque "Pago rápido" visible, la tarjeta "Square / Tarjeta" y la nota de abajo ya no
  // repiten Apple Pay / Google Pay (styles.css oculta esas 2 insignias con la clase wallets-on).
  function show(on) {
    var b = $('coWallets'); if (b) b.hidden = !on;
    try { document.documentElement.classList.toggle('wallets-on', !!on); } catch (_) {}
    var n = $('squareNote');
    if (n) {
      if (n.getAttribute('data-orig') === null) n.setAttribute('data-orig', n.innerHTML);
      n.innerHTML = on ? '<span class="t-es">Pago seguro</span><span class="t-en">Secure payment</span>' : n.getAttribute('data-orig');
    }
  }
  function setMsg(t) { var m = $('coWalletMsg'); if (m) m.textContent = t || ''; }
  function setError(t) {
    if (H.errorEl) H.errorEl.textContent = t ? '! ' + t : '';
    setMsg('');
  }
  function setBusy(on) { var b = $('coWallets'); if (b) b.classList.toggle('busy', !!on); st.busy = !!on; }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = src; el.async = true;
      el.onload = function () { resolve(); };
      el.onerror = function () { reject(new Error('sdk-load')); };
      document.head.appendChild(el);
    });
  }

  function postJson(path, body) {
    return fetch(H.workerUrl + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { j = j || {}; j._status = r.status; return j; });
    });
  }

  function getConfig() {
    return fetch(H.workerUrl + '/pub/pay-config', { method: 'GET' })
      .then(function (r) { return r.ok ? r.json() : { enabled: false }; })
      .catch(function () { return { enabled: false }; });
  }

  function getPayments(cfg) {
    return loadScript(SDK_URL).then(function () {
      if (!window.Square || typeof window.Square.payments !== 'function') throw new Error('sdk-missing');
      payments = window.Square.payments(cfg.appId, cfg.locationId);
      return payments;
    });
  }

  function fail() {
    // Cualquier falla del SDK: se oculta el bloque, queda el link de pago de siempre.
    st.failed = true;
    teardown();
    show(false);
  }

  function teardown() {
    ['gpay', 'afterpay', 'apple'].forEach(function (k) {
      var inst = st[k]; st[k] = null;
      if (inst && typeof inst.destroy === 'function') { try { inst.destroy(); } catch (_) {} }
    });
    ['coWalletApple', 'coWalletGpay', 'coWalletAfterpay', 'coWalletAfterpayNote'].forEach(function (id) {
      var el = $(id); if (!el) return;
      el.hidden = true;
      if (id !== 'coWalletApple') el.innerHTML = '';
    });
  }

  function baseRequest(q) {
    var opts = {
      countryCode: 'US',
      currencyCode: 'USD',
      total: { amount: q.total, label: MERCHANT_LABEL },
      requestBillingContact: false,
      requestShippingContact: false,
    };
    // Con descuentos (cupón / tarjeta de regalo) solo se manda el total: así la suma de las
    // líneas nunca deja de coincidir con lo que cobra el servidor.
    if (!(q.discountCents > 0) && Array.isArray(q.lines)) {
      opts.lineItems = q.lines.map(function (l) { return { label: String(l.label), amount: String(l.amount) }; });
    }
    return opts;
  }

  function rebuild(q, payload) {
    teardown();
    var tasks = [];
    var c = payload.customer || {};

    // Apple Pay: solo Safari/iOS con Apple Pay disponible y el dominio verificado en Square.
    tasks.push(Promise.resolve().then(function () {
      return payments.applePay(payments.paymentRequest(baseRequest(q)));
    }).then(function (inst) { st.apple = inst; $('coWalletApple').hidden = false; }).catch(function () {}));

    // Google Pay: el SDK pinta su propio botón.
    tasks.push(Promise.resolve().then(function () {
      return payments.googlePay(payments.paymentRequest(baseRequest(q)));
    }).then(function (inst) {
      var slot = $('coWalletGpay'); slot.hidden = false;
      return inst.attach('#coWalletGpay', { buttonColor: 'black', buttonSizeMode: 'fill', buttonType: 'long' })
        .then(function () { st.gpay = inst; })
        .catch(function (e) { slot.hidden = true; try { inst.destroy(); } catch (_) {} throw e; });
    }).catch(function () {}));

    // Afterpay: solo si el servidor lo marcó elegible (EE.UU., USD, dentro del rango).
    if (q.afterpay && q.afterpay.eligible) {
      tasks.push(Promise.resolve().then(function () {
        var opts = baseRequest(q);
        // La dirección ya se pidió en el paso 1 (con ella se calcularon envío e impuesto):
        // no se le pide otra a Afterpay, se le pasa la misma.
        opts.shippingContact = {
          givenName: c.name || '', familyName: c.lastname || '',
          addressLines: [c.address || '', c.apto || ''].filter(Boolean),
          city: c.city || '', state: c.state || '', postalCode: c.zip || '', countryCode: 'US',
          email: c.email || undefined, phone: c.phone || undefined,
        };
        var req = payments.paymentRequest(opts);
        var ship = (q.lines || []).filter(function (l) { return /^(Envío|Shipping)$/.test(l.label); })[0];
        var tax = (q.lines || []).filter(function (l) { return /Tax|IVA|Impuesto/.test(l.label); });
        // Si el SDK igual dispara el evento, se devuelve una sola opción con el MISMO total
        // (Afterpay no permite cambiar el total después de crear el método).
        req.addEventListener('afterpay_shippingaddresschanged', function () {
          return { shippingOptions: [{
            id: 'cacusa-quoted', label: H.lang === 'en' ? 'Standard shipping' : 'Envío estándar',
            amount: ship ? ship.amount : '0.00',
            taxLineItems: tax.map(function (t, i) { return { id: 'tax' + i, label: t.label, amount: t.amount }; }),
            total: { amount: q.total, label: MERCHANT_LABEL },
          }] };
        });
        return payments.afterpayClearpay(req);
      }).then(function (inst) {
        var slot = $('coWalletAfterpay'); slot.hidden = false;
        return inst.attach('#coWalletAfterpay', { buttonColor: 'black', buttonType: 'buy_now_with_afterpay', finalCtaButtonType: 'buy_now', useCustomButton: false })
          .then(function () { st.afterpay = inst; var n = $('coWalletAfterpayNote'); n.textContent = s('afterpayNote'); n.hidden = false; })
          .catch(function (e) { slot.hidden = true; try { inst.destroy(); } catch (_) {} throw e; });
      }).catch(function () {}));
    }

    return Promise.all(tasks).then(function () {
      show(!!(st.apple || st.gpay || st.afterpay));
    });
  }

  function newIdemKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    var a = new Uint8Array(16); window.crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function doSync() {
    if (!H || !H.isActive()) { show(false); return; }
    if (st.failed) { show(false); return; }
    if (!ensureDom()) return;
    var payload = H.getPayload();
    var sig = JSON.stringify(payload);
    if (sig === st.sig && st.quote) { show(!!(st.apple || st.gpay || st.afterpay)); return; }
    st.sig = sig; st.quote = null;
    var seq = ++st.seq;
    if (!cfgP) cfgP = getConfig();
    cfgP.then(function (cfg) {
      if (!cfg || cfg.enabled !== true || !cfg.appId || !cfg.locationId) { fail(); return null; }
      if (!sdkP) sdkP = getPayments(cfg);
      return sdkP.then(function () { return postJson('/quote', payload); });
    }).then(function (q) {
      if (!q || seq !== st.seq) return;
      if (!q.ok || q.giftCardCoversTotal || !(q.totalCents > 0)) { teardown(); show(false); return; }
      st.quote = q;
      return rebuild(q, payload);
    }).catch(function () { if (seq === st.seq) fail(); });
  }

  function sync() {
    clearTimeout(debounceT);
    debounceT = setTimeout(doSync, 200);
  }

  function pay(method, inst) {
    if (st.busy || !st.quote) return;
    var q = st.quote;
    var payload = H.getPayload();
    if (JSON.stringify(payload) !== st.sig) { sync(); return; } // cambió algo: volver a cotizar
    // Una clave por (carrito + datos + total): un doble click o un reintento tras un corte de
    // red reusa la misma y el servidor nunca cobra dos veces. Tras un rechazo se genera otra.
    var keyFor = st.sig + '|' + q.totalCents;
    if (st.idemFor !== keyFor || !st.idemKey) { st.idemKey = newIdemKey(); st.idemFor = keyFor; }
    setBusy(true);
    setError('');
    var tokenP;
    try { tokenP = inst.tokenize(); } catch (e) { tokenP = Promise.reject(e); }
    tokenP.then(function (tr) {
      if (!tr || tr.status === 'Cancel' || tr.status === 'Abort') { setError(s('cancelled')); return; }
      if (tr.status !== 'OK' || !tr.token) { setError(s('sdk')); return; }
      setMsg(s('processing'));
      var body = Object.assign({}, payload, {
        sourceId: tr.token, idempotencyKey: st.idemKey, method: method, expectedTotalCents: q.totalCents,
      });
      return sendToken(body, 0).then(function (r) { handleResult(r); });
    }).catch(function () { setError(s('sdk')); })
      .then(function () { setBusy(false); setMsg(''); });
  }

  // Corte de red: un reintento automático con el MISMO token y la MISMA clave (Square
  // devuelve el pago ya creado, si lo hubo).
  function sendToken(body, attempt) {
    return postJson('/pay/token', body).then(function (r) {
      if (r.code === 'NETWORK' && attempt < 1) return wait(1500).then(function () { return sendToken(body, attempt + 1); });
      return r;
    }, function () {
      if (attempt < 1) return wait(1500).then(function () { return sendToken(body, attempt + 1); });
      return { code: 'NETWORK' };
    });
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function handleResult(r) {
    if (r && r.ok) {
      st.idemKey = ''; st.idemFor = '';
      st.sig = ''; st.quote = null;
      teardown(); show(false);
      H.onPaid({ numero: r.numero, total: typeof r.total === 'number' ? r.total : undefined, pending: !!(r.pending || r.orderPending) });
      return;
    }
    var code = r && r.code;
    if (code === 'DECLINED') { st.idemKey = ''; setError(s('declined')); return; }
    if (code === 'TOTAL_CHANGED') { st.idemKey = ''; setError(s('totalChanged')); st.sig = ''; st.quote = null; sync(); return; }
    if (code === 'IN_PROGRESS') { setError(s('inProgress')); return; }
    if (code === 'NETWORK') { setError(s('network')); return; }
    if (code === 'MISMATCH' && r.error) { setError(r.error); return; }
    if (code === 'PAYMENT_ERROR') { st.idemKey = ''; }
    setError(s('generic'));
  }

  window.CacusaWallets = {
    init: function (hooks) { H = hooks; },
    sync: function () { if (H) sync(); },
    hide: function () { show(false); },
  };
})();
