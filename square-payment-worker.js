/**
 * CACUSA Square Payment Worker
 * Cloudflare Worker — creates Square Payment Links securely, and verifies real
 * payment completion via webhook (en vez de confiar en el navegador del cliente).
 *
 * Environment variables (Secrets in CF Dashboard):
 *   SQUARE_ACCESS_TOKEN          — Production Access Token from Square Developer Portal
 *   SQUARE_LOCATION_ID           — Location ID from Square Dashboard → Settings → Locations
 *   SQUARE_WEBHOOK_SIGNATURE_KEY — Square Dashboard → Webhooks → tu endpoint → Signature key
 *   ORDER_INGEST_KEY             — secret compartido con cacusa-admin: le prueba a ese Worker
 *                                   que este pedido viene de un pago YA confirmado por Square,
 *                                   no de una petición del navegador del cliente.
 *   SQUARE_APP_ID                — (wave 3, variable de TEXTO, valor público) Application ID de
 *                                   Square Developer → tu app → Credentials (Production,
 *                                   empieza con "sq0idp-"). Solo lo usa GET /pub/pay-config.
 *                                   Sin esta variable, Apple Pay/Google Pay/Afterpay dentro
 *                                   del checkout quedan apagados aunque el flag esté en true.
 *
 * KV Namespace (Bindings) — el mismo CACUSA_KV que usa cacusa-admin:
 *   CACUSA_KV — guarda el pedido pendiente mientras el cliente paga, y las tarjetas
 *               de regalo / cupones (solo lectura desde acá).
 *
 * Rutas:
 *   POST /              → crea el Payment Link (flujo existente, sin cambios para el cliente)
 *   POST /webhook        → recibe la confirmación de pago de Square (firmada con HMAC).
 *                          Este es el ÚNICO lugar que crea el pedido "de verdad" en el admin,
 *                          quema el cupón y redime la tarjeta de regalo — el regreso del
 *                          navegador a ?paid=1 ya NO hace nada de eso, solo muestra un mensaje.
 *                          (Wave 3: /pay/token también registra, con el mismo paso
 *                          finalizePaidOrder(); el webhook no duplica nada.)
 *   GET  /pub/pay-config → (wave 3) appId/locationId públicos para el SDK, o {enabled:false}
 *   POST /quote          → (wave 3) total autoritativo + líneas para Apple Pay/Google Pay/Afterpay
 *   POST /pay/token      → (wave 3) cobra el token del SDK con CreatePayment y crea el pedido
 *                          Las 3 rutas: Origin exacto, rate-limit por IP en la DO, y apagadas
 *                          salvo config.payments.inlineWallets === true en data/products.json.
 *
 * Envío internacional (7 dic): fuera de EE.UU. y Ecuador el envío es el precio real de USPS
 *   (International Prices v3) que calcula cacusa-admin en /internal/intl-ship-quote (este Worker
 *   no tiene secretos de USPS; se autentica con ORDER_INGEST_KEY por el Service Binding). Lo usan
 *   igual el link de pago, /quote y /pay/token (priceCart). Sin envío gratis desde el umbral, sin
 *   cupón freeship y sin impuesto (exportación: taxRuleFor() no cobra fuera de US/EC). Si USPS no
 *   responde: error INTL_SHIP_UNAVAILABLE y la tienda cae a "coordinar por WhatsApp".
 *
 * Precio con tarjeta e impuesto (decisiones de Robin, 30 nov):
 *   - cardPrice(): base × 1.04 redondeado al dólar entero (misma copia en la tienda y en
 *     cacusa-admin).
 *   - El impuesto (IVA 15% Ecuador / sales tax por estado-ZIP) ya NO es una línea de la orden:
 *     va en `taxes` (ADDITIVE, por línea) y Square lo registra como impuesto cobrado. El total
 *     lo calcula orderTaxPlan() igual que Square y se confirma con CalculateOrder; /pay/token
 *     ahora crea la orden (CreateOrder) y ata el pago con order_id.
 *   - config.tax.collectStates (opcional) limita el sales tax de EE.UU. a esos estados.
 *   El token de Square necesita el permiso ORDERS_WRITE (ya lo usa el link de pago).
 *
 * Por qué existe este cambio:
 *   Antes, Square redirigía siempre a la misma URL fija (?paid=1) sin importar si el pago
 *   se completó o no, y el propio navegador del cliente decidía crear el pedido y quemar el
 *   cupón/tarjeta de regalo con solo ver ese parámetro en la URL — cualquiera podía escribir
 *   esa URL directamente sin haber pagado. Ahora Square le avisa a este Worker por webhook
 *   (firmado, no falsificable) cuándo el pago se completó de verdad, y solo entonces se
 *   registra el pedido.
 *
 * Setup del webhook:
 *   1. Square Dashboard → Developers → Webhooks → Add endpoint
 *      URL: https://cacusa-square.<tu-subdominio>.workers.dev/webhook
 *      Evento: payment.updated
 *   2. Copiar el "Signature key" de esa pantalla → guardar como SQUARE_WEBHOOK_SIGNATURE_KEY
 *   3. Generar un valor random largo para ORDER_INGEST_KEY y ponerlo también en cacusa-admin
 *      (mismo nombre de secret, mismo valor en los dos Workers)
 */

// Tasas de impuesto estatal base USA (AK, DE, MT, NH, OR = 0%, no incluidos)
const US_STATE_TAX = {
  AL:0.04,  AZ:0.056,  AR:0.065,  CA:0.0725, CO:0.029,  CT:0.0635,
  FL:0.07,  GA:0.04,   HI:0.04,   ID:0.06,   IL:0.0625, IN:0.07,
  IA:0.06,  KS:0.065,  KY:0.06,   LA:0.0445, ME:0.055,  MD:0.06,
  MA:0.0625,MI:0.06,   MN:0.06875,MS:0.07,   MO:0.04225,NE:0.055,
  NV:0.0685,NJ:0.06625,NM:0.05,   NY:0.04,   NC:0.0475, ND:0.05,
  OH:0.0575,OK:0.045,  PA:0.06,   RI:0.07,   SC:0.06,   SD:0.045,
  TN:0.07,  TX:0.0625, UT:0.0485, VT:0.06,   VA:0.053,  WA:0.065,
  WV:0.06,  WI:0.05,   WY:0.04,   DC:0.06
};
// Tasa combinada (estado+local) por prefijo ZIP — principales metros de USA
const ZIP_TAX = {
  // FLORIDA (base 6% + surtax condado)
  '320':0.075,'321':0.070,'322':0.075,'323':0.075,'324':0.075,'325':0.075,
  '326':0.065,'327':0.065,'328':0.065,'329':0.070,
  '330':0.070,'331':0.070,'332':0.070,'333':0.070,'334':0.070,
  '335':0.075,'336':0.075,'337':0.070,'338':0.070,'339':0.065,
  '340':0.075,'341':0.070,'342':0.070,
  '344':0.065,'345':0.070,'346':0.070,'347':0.070,'348':0.070,'349':0.070,
  // NEW YORK
  '100':0.08875,'101':0.08875,'102':0.08875,'103':0.08875,'104':0.08875,
  '110':0.08875,'111':0.08875,'113':0.08875,'114':0.08875,'116':0.08875,
  '105':0.08375,'106':0.08375,'107':0.08750,'108':0.08625,'109':0.08625,
  '115':0.08625,'117':0.08625,'118':0.08625,'119':0.08625,
  '120':0.080,'121':0.080,'122':0.080,'123':0.080,'124':0.080,'125':0.080,
  '126':0.080,'127':0.080,'128':0.080,'129':0.080,'130':0.080,'131':0.080,
  '132':0.080,'133':0.080,'134':0.080,'135':0.080,'136':0.080,'137':0.080,
  '138':0.080,'139':0.080,'140':0.080,'141':0.080,'142':0.080,'143':0.080,
  '144':0.080,'145':0.080,'146':0.080,'147':0.080,'148':0.080,'149':0.080,
  // CALIFORNIA
  '900':0.0950,'901':0.1025,'902':0.1000,'903':0.1025,'904':0.1025,
  '905':0.1025,'906':0.1025,'907':0.1025,'908':0.1025,
  '910':0.0950,'911':0.1025,'912':0.1025,'913':0.0975,'914':0.0975,
  '915':0.0950,'916':0.0875,'917':0.0950,'918':0.0825,
  '919':0.0775,'920':0.0775,'921':0.0775,'922':0.0775,'923':0.0775,'924':0.0775,
  '925':0.0975,'926':0.0775,'927':0.0775,'928':0.0775,
  '930':0.0775,'931':0.0775,'932':0.0775,'933':0.0775,'934':0.0775,'935':0.0775,
  '940':0.0863,'941':0.0863,'942':0.0863,'943':0.0913,
  '944':0.0925,'945':0.1025,'946':0.1025,'947':0.1025,'948':0.0925,'949':0.0875,
  '950':0.0925,'951':0.0925,'952':0.0925,
  '953':0.0725,'954':0.0725,'955':0.0725,'956':0.0725,'957':0.0725,
  '958':0.0725,'959':0.0725,'960':0.0725,'961':0.0725,
  // ILLINOIS
  '606':0.1025,'607':0.1025,'608':0.1025,
  '600':0.0800,'601':0.0800,'602':0.0800,'603':0.0800,'604':0.0800,'605':0.0875,
  '609':0.0725,'610':0.0725,'611':0.0725,'612':0.0725,'613':0.0725,'614':0.0725,
  '615':0.0725,'616':0.0725,'617':0.0725,'618':0.0725,'619':0.0725,
  '620':0.0725,'621':0.0725,'622':0.0725,'623':0.0725,'624':0.0725,
  '625':0.0725,'626':0.0725,'627':0.0725,'628':0.0725,'629':0.0725,
  // TEXAS
  '750':0.0825,'751':0.0825,'752':0.0825,'753':0.0825,'754':0.0825,
  '755':0.0825,'756':0.0825,'757':0.0825,'758':0.0825,'759':0.0825,
  '760':0.0825,'761':0.0825,'762':0.0825,'763':0.0825,'764':0.0825,
  '765':0.0825,'766':0.0825,'767':0.0825,'768':0.0825,'769':0.0825,
  '770':0.0825,'771':0.0825,'772':0.0825,'773':0.0825,'774':0.0825,
  '775':0.0825,'776':0.0825,'777':0.0825,'778':0.0825,'779':0.0825,
  '780':0.0825,'781':0.0825,'782':0.0825,'783':0.0825,'784':0.0825,
  '785':0.0825,'786':0.0825,'787':0.0825,'788':0.0825,'789':0.0825,
  '790':0.0825,'791':0.0825,'792':0.0825,'793':0.0825,'794':0.0825,
  '795':0.0825,'796':0.0825,'797':0.0825,'798':0.0825,'799':0.0825,
  // WASHINGTON
  '980':0.1025,'981':0.1025,'982':0.1025,
  '983':0.0890,'984':0.0890,'985':0.0890,'986':0.0890,
  '988':0.0890,'989':0.0890,'990':0.0890,'991':0.0890,'992':0.0890,
  '993':0.0860,'994':0.0860,
  // COLORADO
  '800':0.0888,'801':0.0861,'802':0.0881,'803':0.0630,'804':0.0630,'805':0.0815,
  // LOUISIANA
  '700':0.0995,'701':0.0995,'702':0.0995,'703':0.0995,'704':0.0995,
  '705':0.0945,'706':0.0945,'707':0.0945,'708':0.0945,
  '710':0.0945,'711':0.0945,'712':0.0945,'713':0.0945,'714':0.0945,
  // TENNESSEE
  '370':0.0975,'371':0.0975,'372':0.0975,'373':0.0975,'374':0.0975,
  '375':0.0975,'376':0.0975,'377':0.0975,'378':0.0975,'379':0.0975,
  '380':0.0975,'381':0.0975,'382':0.0975,'383':0.0975,'384':0.0975,'385':0.0975,
  // GEORGIA
  '300':0.0875,'301':0.0875,'302':0.0875,'303':0.0875,'304':0.0875,'305':0.0875,
  '306':0.0800,'307':0.0800,'308':0.0800,'309':0.0800,'310':0.0800,'311':0.0800,
  '312':0.0800,'313':0.0800,'314':0.0800,'315':0.0800,'316':0.0800,'317':0.0800,
  '318':0.0800,'319':0.0800,
  // NEVADA
  '889':0.08375,'890':0.08375,'891':0.08375,
  '893':0.0773,'894':0.0773,'895':0.0773,'896':0.0773,'897':0.0773,'898':0.0773,
  // ARIZONA
  '850':0.0860,'851':0.0860,'852':0.0860,'853':0.0860,'854':0.0860,'855':0.0860,
  '856':0.0870,'857':0.0870,'859':0.0560,'860':0.0560,'865':0.0861,
  // ALABAMA
  '350':0.100,'351':0.100,'352':0.100,'353':0.100,'354':0.100,'355':0.100,
  '356':0.080,'357':0.090,'358':0.080,'359':0.090,
  '360':0.100,'361':0.100,'362':0.080,'363':0.080,'364':0.080,
  '365':0.090,'366':0.090,'367':0.080,'368':0.080,'369':0.080,
  // OKLAHOMA
  '730':0.085,'731':0.085,'734':0.085,'735':0.085,'736':0.085,
  '737':0.085,'738':0.085,'739':0.085,
  '740':0.0865,'741':0.0865,'743':0.0865,
  '744':0.085,'745':0.085,'746':0.085,'747':0.085,'748':0.085,'749':0.085,
  // MISSOURI
  '630':0.0924,'631':0.0924,'632':0.0924,
  '633':0.0575,'634':0.0575,'635':0.0575,'636':0.0575,'637':0.0575,'638':0.0575,'639':0.0575,
  '640':0.0860,'641':0.0860,
  '644':0.0575,'645':0.0575,'646':0.0575,'647':0.0575,'648':0.0575,'649':0.0575,
  '650':0.0723,'651':0.0723,
  '652':0.0575,'653':0.0575,'654':0.0575,'655':0.0575,'656':0.0575,'657':0.0575,'658':0.0575
};
function getTaxRate(state, zip) {
  if (!state) return null;
  if (zip && zip.length >= 3) {
    const r = ZIP_TAX[zip.substring(0, 3)];
    if (r != null) return r;
  }
  return US_STATE_TAX[state] || null;
}

// ── Precio con tarjeta + impuesto: COPIA COMPARTIDA (decisiones de Robin, 30 nov) ──────────
// Idéntica en ui_kits/store/app.js, en/ui_kits/store/app.js, square-payment-worker.js y
// admin-worker.js (cardPrice también en el panel y card_price() en los generadores de CI).
// Si se cambia una, se cambian todas: si no, el total que ve la clienta, el que cobra Square
// y el que valida el Worker dejan de coincidir (y el Worker rechaza o recalcula el pedido).

// cardPrice(): precio con tarjeta = base × 1.04 redondeado al DÓLAR ENTERO, mitad hacia arriba
// (22.88 → 23, 20.80 → 21, 29.12 → 29, 130.00 → 130). Se calcula en centavos enteros porque en
// coma flotante 18.75 × 1.04 (= 19.50 justo, el borde) y 21.5 × 1.04 (= 22.360000000000003)
// son trampas. Zelle/transferencia paga el precio base; una promo activa nunca lleva recargo.
function cardPrice(base) {
  const cents = Math.round(Number(base) * 100);
  if (!Number.isFinite(cents) || cents <= 0) return 0;
  return Math.floor((cents * 104 + 5000) / 10000);
}

// Impuesto como lo calcula Square (Orders API, impuesto ADDITIVE en porcentaje): por línea,
// sobre el monto de la línea DESPUÉS de sus descuentos, redondeo bancario (mitad al par) al
// centavo, y el impuesto total es la suma de las líneas. Los descuentos (cupón, tarjeta de
// regalo) van ANTES del impuesto, como los aplica Square. Para que el reparto de un descuento
// entre líneas no dependa del de Square, cada línea lleva su propia parte (applied_discounts
// por línea en la orden de Square): así este cálculo y el de Square son el mismo.
// Tasas en millonésimas enteras (0.08875 → 88750): nada se multiplica en coma flotante.
const EC_IVA_MICROS = 150000; // IVA Ecuador 15%
function taxRateMicros(rate) {
  const m = Math.round(Number(rate) * 1e6);
  return Number.isFinite(m) && m > 0 ? m : 0;
}
function taxPercentString(micros) { return String(+(micros / 10000).toFixed(4)); }
function roundHalfEvenDiv(n, d) {
  const q = Math.floor(n / d), r = n - q * d;
  if (r * 2 > d) return q + 1;
  if (r * 2 < d) return q;
  return q % 2 === 0 ? q : q + 1;
}
// Reparte `cents` entre las líneas en proporción a su monto: piso para cada una y los centavos
// que sobran, de a uno, a las de mayor resto (a igual resto, la primera). Nunca más que la línea.
function apportionCents(lineCents, cents) {
  const total = lineCents.reduce((s, c) => s + c, 0);
  const out = lineCents.map(() => 0);
  if (!(cents > 0) || !(total > 0)) return out;
  const amt = Math.min(cents, total);
  const rest = lineCents.map((c, i) => { const n = c * amt; out[i] = Math.floor(n / total); return { i, r: n - out[i] * total }; });
  let left = amt - out.reduce((s, c) => s + c, 0);
  rest.sort((a, b) => (b.r - a.r) || (a.i - b.i));
  for (let k = 0; left > 0 && k < rest.length; k++) {
    if (out[rest[k].i] < lineCents[rest[k].i]) { out[rest[k].i]++; left--; }
  }
  return out;
}
// Regla de impuesto para un destino: Ecuador IVA 15% siempre; EE.UU. por ZIP/estado
// (getTaxRate) y, si config.tax.collectStates es una lista, SOLO en esos estados (lo decide el
// contador; sin la lista, todos los estados, como siempre). null = no se cobra impuesto.
function taxRuleFor(country, state, zip, collectStates) {
  const cc = String(country || '').toUpperCase();
  if (cc === 'EC') return { micros: EC_IVA_MICROS, name: 'IVA Ecuador', label: 'IVA Ecuador (15%)' };
  if (cc !== 'US') return null;
  const st = String(state || '').toUpperCase();
  if (!st) return null;
  if (Array.isArray(collectStates) && !collectStates.some(s => String(s).toUpperCase() === st)) return null;
  const micros = taxRateMicros(getTaxRate(st, String(zip || '')));
  if (!micros) return null;
  return { micros, name: 'Sales Tax ' + st, label: 'Sales Tax ' + st + ' (' + taxPercentString(micros) + '%)' };
}
// Cupón sobre el monto ANTES de impuesto (productos + envío): porcentaje redondeado al centavo
// (mitad hacia arriba) o monto fijo, con tope. 'freeship' no descuenta acá: anula el envío.
function couponCentsFor(type, amount, preTaxCents) {
  if (!(preTaxCents > 0)) return 0;
  if (type === 'percent') return Math.min(preTaxCents, Math.round(preTaxCents * (Number(amount) || 0) / 100));
  if (type === 'fixed') return Math.min(preTaxCents, Math.max(0, Math.round((Number(amount) || 0) * 100)));
  return 0;
}
// Plan del pedido. lineCents: una entrada por UNIDAD (la tienda expande las cantidades) y el
// envío al final; couponCents/giftCents: descuentos ya calculados (la tarjeta de regalo cubre
// como mucho lo que queda después del cupón); rule: taxRuleFor(...) o null; taxable: opcional,
// un booleano por línea (sin él, todas pagan impuesto — productos Y envío, como siempre).
function orderTaxPlan(lineCents, couponCents, giftCents, rule, taxable) {
  const sum = a => a.reduce((s, c) => s + c, 0);
  const cpShares = apportionCents(lineCents, couponCents);
  const afterCp = lineCents.map((c, i) => c - cpShares[i]);
  const gcShares = apportionCents(afterCp, giftCents);
  const taxes = afterCp.map((c, i) => (rule && rule.micros && (!taxable || taxable[i])
    ? roundHalfEvenDiv((c - gcShares[i]) * rule.micros, 1e6) : 0));
  const grossCents = sum(lineCents), cp = sum(cpShares), gc = sum(gcShares), taxCents = sum(taxes);
  return { cpShares, gcShares, taxes, grossCents, couponCents: cp, giftCents: gc, taxCents, totalCents: grossCents - cp - gc + taxCents };
}

// Envío (decisión de Robin, 2 dic): casilla "No cobrar envío" por producto (`noShipping: true` en
// data/products.json, se marca en el panel). El envío es $0 si TODAS las líneas del carrito son
// productos con noShipping; basta UNA línea que cobre envío (o un combo) para que se cobre como
// siempre: tarifa fija, gratis desde el umbral (se evalúa sobre el carrito entero, con el precio
// con tarjeta). El flag solo puede bajar el envío a 0, nunca subirlo. allNoShip lo calcula cada
// lado desde el CATÁLOGO (los Workers nunca lo leen del navegador). Mismo cálculo en
// ui_kits/store/app.js, en/ui_kits/store/app.js, square-payment-worker.js y admin-worker.js.
function shippingAmount(cost, freeThreshold, cardSubtotal, allNoShip) {
  if (allNoShip) return 0;
  return cardSubtotal >= freeThreshold ? 0 : cost;
}
// ── fin de la copia compartida ───────────────────────────────────────────────────────────

// Envío con impuesto: hoy SÍ (productos + envío, el comportamiento de siempre). En la orden de
// Square el envío es una línea más y el impuesto se aplica línea por línea (scope LINE_ITEM +
// applied_taxes), así que pasarlo a false lo saca del impuesto en Square Y en este cálculo a la
// vez. Misma constante en admin-worker.js y en la tienda (app.js).
const SHIPPING_TAXABLE = true;

const SQUARE_API      = 'https://connect.squareup.com/v2/online-checkout/payment-links';
const SQUARE_ORDERS_API = 'https://connect.squareup.com/v2/orders';
const SQUARE_VERSION  = '2025-05-21';
const REDIRECT_URL    = 'https://cacusabytaitus.com/ui_kits/store/?paid=1';
// Auditoría (12 oct): las clientas de la tienda en inglés volvían a la tienda en español
// después de pagar. La tienda EN maneja el mismo ?paid=1.
const REDIRECT_URL_EN = 'https://cacusabytaitus.com/en/ui_kits/store/?paid=1';
const CATALOG_URL     = 'https://cacusabytaitus.com/data/products.json';
const ADMIN_WORKER_URL = 'https://cacusa-admin.facturacioncacusa.workers.dev';
// Auditoría externa (22 sep, S05): este valor decía "2 horas" desde siempre, y un
// comentario más abajo (junto a SQPROC_TTL_SECONDS) afirmaba que ya se había
// "extendido a un margen seguro" — pero nunca se tocó ESTE valor, así que la
// afirmación era falsa. El problema real: `pending.order` (dirección/carrito
// completos) solo vive acá — si el registro expira ANTES de que el pago se termine
// de procesar (Square documenta reintentos de webhook hasta ~24h tras un fallo), esos
// datos se pierden para siempre; el marcador aparte `sqproc:<referenceId>` (ver más
// abajo) resuelve "¿ya se procesó?" pero no "¿dónde estaban los datos?". Ahora sí se
// extiende de verdad — 30 días es un margen generoso sobre cualquier ventana de
// reintento real documentada por Square, y el costo de KV para esto es insignificante.
const PENDING_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 días

// Cloudflare bloquea que un Worker le haga fetch() a otro Worker de la misma cuenta usando
// su URL *.workers.dev (error 1042, "This request could not be routed"). El Service Binding
// ADMIN_WORKER (Cloudflare → cacusa-square → Settings → Bindings → Add → Service binding →
// apunta a cacusa-admin) enruta la llamada directo entre Workers sin pasar por ese límite.
// Si el binding todavía no está configurado, cae de vuelta al fetch() normal — que es
// justamente el que dispara el 1042, así que hasta configurarlo estas llamadas siguen fallando.
function adminFetch(env, path, options) {
  const url = `${ADMIN_WORKER_URL}${path}`;
  return env.ADMIN_WORKER ? env.ADMIN_WORKER.fetch(url, options) : fetch(url, options);
}

// Aviso push a Tita/Robin vía cacusa-admin (mismo patrón que lovers-webhook-worker.js).
// Best-effort: nunca rompe el webhook si falla.
async function notifyAdminPush(title, body, env) {
  if (!env.ORDER_INGEST_KEY) return;
  try {
    const r = await adminFetch(env, '/push/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
      body: JSON.stringify({ title, body, url: 'https://admin.cacusabytaitus.com/', tag: 'cacusa-order', urgency: 'high' }),
    });
    if (!r.ok) console.error('push/notify falló:', r.status);
  } catch (e) {
    console.error('push/notify error:', e.message);
  }
}

// ── Catalog fetch & price validation ─────────────────────────────────────────
async function fetchCatalog() {
  const r = await fetch(CATALOG_URL, { cf: { cacheTtl: 60 } });
  if (!r.ok) throw new Error('No se pudo obtener el catálogo de productos');
  const data = await r.json();
  const products = Array.isArray(data) ? data : (data.products || []);
  const shipping  = data.config?.shipping || { freeThreshold: 90, cost: 10 };
  const combos    = Array.isArray(data.combos) ? data.combos : [];
  // Wave 3: config.payments.inlineWallets (Apple Pay / Google Pay / Afterpay dentro del
  // checkout). Vive en el mismo catálogo para que el mismo interruptor apague la tienda Y
  // las rutas /quote y /pay/token de este Worker.
  const payments  = (data.config && typeof data.config.payments === 'object' && data.config.payments) || {};
  // Decisión de Robin (30 nov): config.tax.collectStates (lista de estados de EE.UU.) limita el
  // sales tax a esos estados cuando el contador lo decida. Sin la lista: todos, como siempre.
  const collectStates = (data.config && data.config.tax && Array.isArray(data.config.tax.collectStates))
    ? data.config.tax.collectStates : null;
  return { products, shipping, combos, payments, collectStates };
}

// data/products.json solo trae el precio base — el recargo del 4% (que la tienda le resta
// de vuelta a quien paga por Zelle/transferencia) se aplica en el navegador leyendo esta
// misma ruta (ver ui_kits/store/index.html). Hay que replicarlo acá con la fórmula idéntica:
// si no, Square cobra el precio base mientras el checkout con tarjeta mostró el precio con
// recargo, y el total no coincide con lo que la clienta vio.
// Nota: NO se puede autenticar esta llamada fijando el header Origin — es un header
// "prohibido" del estándar Fetch y el fetch() de un Worker lo ignora — por eso se usa el
// mismo ORDER_INGEST_KEY que ya usan forwardOrderToAdmin/burnCouponViaAdmin/etc. más abajo.
async function fetchSurcharges(env) {
  try {
    const r = await adminFetch(env, '/pub/surcharges', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
      body: '{}'
    });
    if (!r.ok) {
      // Antes esto se tragaba en silencio — sin este log, un 403/500 de cacusa-admin era
      // indistinguible de "no hay recargos configurados". Con esto queda visible en
      // Cloudflare → cacusa-square → Logs (Begin log stream) en el momento del checkout.
      console.error('pub/surcharges respondió', r.status, await r.text().catch(() => ''));
      return {};
    }
    const data = await r.json();
    return (data && typeof data.surcharges === 'object' && data.surcharges) || {};
  } catch (e) {
    console.error('No se pudieron obtener los recargos:', e.message);
    return {};
  }
}

// Auditoría (20 sep, F11): duplicada de resolveBasePrice() en admin-worker.js (sin
// módulos compartidos entre Workers) — replicar cualquier cambio en las 2 copias.
function resolveBasePrice(prod) {
  if (prod.promo && prod.promo.price) {
    const ended = prod.promo.endsAt && new Date(prod.promo.endsAt) < new Date();
    if (!ended) return +prod.promo.price;
  }
  return prod.price;
}

// Auditoría externa (22 sep, S08 — recargo sobre precio de promo): promo.price ya ES
// el precio final mostrado a la clienta — aplicarle el 4% de recargo encima cobraba de
// más sin que lo viera venir. Duplicada de la misma función en admin-worker.js.
function isPromoActive(prod) {
  if (!(prod.promo && prod.promo.price)) return false;
  const ended = prod.promo.endsAt && new Date(prod.promo.endsAt) < new Date();
  return !ended;
}

// Validates and returns the canonical price for each cart item.
// Returns { validatedItems, serverShipping } or throws on invalid items.
function validateItems(items, products, combos, shipping, surcharges = {}, idioma) {
  const productMap = new Map(products.map(p => [String(p.id), p]));
  const comboMap   = new Map(combos.map(c => [String(c.id), c]));

  // 2 dic: por línea, ¿el producto del CATÁLOGO trae noShipping? (nunca el campo del navegador).
  const lineNoShip = [];
  const validatedItems = items.map((item, idx) => {
    if (item.isCombo) {
      lineNoShip.push(false); // un combo cobra envío
      // Validate combo: look up by id, use catalog price
      const combo = comboMap.get(String(item.id));
      if (!combo) {
        throw new Error(`Combo no encontrado en el catálogo (id: ${item.id})`);
      }
      // Auditoría (20 sep, F11): antes no se chequeaba disponibilidad de combos (solo
      // de productos sueltos) — inofensivo hoy (el catálogo real no tiene ningún combo),
      // cierra el hueco para cuando se agregue el primero.
      if (combo.available === false) {
        throw new Error(`Combo no disponible: ${combo.name || item.id}`);
      }
      return { ...item, name: combo.name, price: combo.price };
    }

    // Regular product: look up by id
    const prod = productMap.get(String(item.id));
    if (!prod) {
      throw new Error(`Producto no encontrado en el catálogo (id: ${item.id}, pos: ${idx})`);
    }
    if (prod.available === false) {
      throw new Error(`Producto no disponible: ${prod.name || item.id}`);
    }
    // Auditoría (20 sep, F11): antes siempre cobraba prod.price, ignorando una promo
    // activa que la tienda SÍ le muestra a la clienta — sobrecobro real si se
    // reactivara una promoción.
    const basePrice = resolveBasePrice(prod);
    // Mismo cálculo que aplica la tienda en el navegador cuando el producto tiene recargo
    // (pago con tarjeta = precio con recargo; el descuento de Zelle no aplica en este flujo).
    // Auditoría (22 sep, S08): nunca recargar un precio que ya viene de una promo activa.
    // Decisión de Robin (30 nov): precio con tarjeta redondeado al dólar entero (cardPrice).
    const price = (!isPromoActive(prod) && surcharges[String(prod.id)] === true)
      ? cardPrice(basePrice)
      : basePrice;
    // Auditoría externa (22 sep, S03): el nombre siempre sale del catálogo real, nunca
    // del que manda el cliente — antes se conservaba `item.name` tal cual.
    const name = (idioma === 'en' && prod.name_en) ? prod.name_en : prod.name;
    lineNoShip.push(prod.noShipping === true);
    return { ...item, name, price };
  });

  // Recalculate shipping from canonical subtotal — ignore client-sent value
  const subtotal      = validatedItems.reduce((s, i) => s + i.price, 0);
  // 2 dic: si TODAS las líneas son noShipping el envío es $0 (shippingAmount, copia compartida).
  const allNoShip = lineNoShip.length > 0 && lineNoShip.every(Boolean);
  const serverShipping = shippingAmount(shipping.cost, shipping.freeThreshold, subtotal, allNoShip);

  return { validatedItems, serverShipping, allNoShip };
}

// ── Gift cards / cupones (KV compartido con cacusa-admin) ────────────────────
// gcPeekCents() solo "espía" el saldo (lectura) para calcular el precio en Square.
// La reserva/deducción real pasa por GiftCardLedger (Durable Object, ver más abajo).
function gcKey(code) { return 'gc:' + String(code || '').toUpperCase().replace(/[^A-Z0-9-]/g, ''); }
async function gcPeekCents(env, code) {
  if (!env.CACUSA_KV) return 0;
  const raw = await env.CACUSA_KV.get(gcKey(code));
  if (!raw) return 0;
  let card; try { card = JSON.parse(raw); } catch { return 0; }
  if (!card || card.active === false || !(card.balance > 0)) return 0;
  return Math.round(card.balance * 100);
}

// ── Durable Object GiftCardLedger — misma clase que admin-worker.js ──────────
// Auditoría de integridad (19 sep, F03-a/F06): antes esto solo "espiaba" el saldo al
// crear el link de pago (gcPeekCents, lectura) y la deducción real ocurría recién en
// el webhook — 2 sesiones podían ver el mismo saldo disponible y ambas prometer
// usarlo (2 links de pago por el mismo monto de la misma tarjeta). El binding
// GIFT_CARD_LEDGER es un Durable Object namespace CRUZADO hacia la clase que exporta
// admin-worker.js (mismo concepto que un Service Binding, pero de Durable Object) —
// serializa las reservas de UNA tarjeta sin importar desde qué Worker se llame,
// porque ambos apuntan al mismo namespace/clase. Sin el binding (todavía no
// desplegado con wrangler, ver CLAUDE.md) cae al comportamiento de siempre: reservar
// no hace nada acá, y la deducción real ocurre en gcCommit() vía el viejo
// /giftcard/redeem de cacusa-admin — nunca rompe el sitio mientras falte ese paso.
function giftCardLedgerStub(env, code) {
  if (!env.GIFT_CARD_LEDGER) return null;
  const id = env.GIFT_CARD_LEDGER.idFromName(gcKey(code));
  return env.GIFT_CARD_LEDGER.get(id);
}
async function gcReserve(env, code, amountCents, orderRef) {
  const stub = giftCardLedgerStub(env, code);
  if (!stub) return { applied: amountCents / 100 }; // camino viejo: ver comentario arriba
  const r = await stub.fetch('https://gift-card-ledger.internal/reserve', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, orderRef, amountCents }),
  });
  return await r.json();
}
// Auditoría externa (22 sep, S02): antes esto nunca miraba `r.ok`/el body — un commit
// que la DO rechazara (409, la reserva ya no existe) se trataba igual que un éxito
// silencioso. Ahora lanza si la DO devuelve un error real — dentro de handleWebhook()
// esto propaga al try/catch que ya responde 500 (Square reintenta), en vez de marcar
// `pending.processed = true` sobre un commit que en realidad nunca se confirmó.
async function gcCommit(env, code, orderRef, amountCents) {
  const stub = giftCardLedgerStub(env, code);
  if (!stub) { await redeemGiftCardViaAdmin(code, amountCents, env); return; }
  const r = await stub.fetch('https://gift-card-ledger.internal/commit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, orderRef }),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(`gcCommit falló (${r.status}): ${d.error || 'sin detalle'}`);
  }
}
// 22 oct (auditoría): si la reserva ya no existe (venció a las 2 h — el link de Square no vence —
// o se liberó), el commit da 409 y antes el webhook respondía 500 para siempre con el pedido ya
// creado. Ahora se vuelve a reservar con la MISMA referencia y se confirma lo que alcance; si el
// saldo ya no alcanza (se gastó en otra compra), se avisa a Tita/Robin y no se bloquea el webhook.
async function gcCommitOrRecover(env, pending, referenceId) {
  const gc = pending.giftCard;
  try { await gcCommit(env, gc.code, gc.reservationRef, gc.amountCents); return; }
  catch (e) { if (!/\(409\)/.test(String(e && e.message))) throw e; }
  const again = await gcReserve(env, gc.code, gc.amountCents, gc.reservationRef);
  const got = Math.round((Number(again && again.applied) || 0) * 100);
  if (got > 0) await gcCommit(env, gc.code, gc.reservationRef, got);
  const faltante = gc.amountCents - got;
  if (faltante > 0) {
    pending.gcFaltanteCents = faltante;
    await notifyAdminPush('CACUSA · Tarjeta de regalo sin descontar',
      `⚠ Pedido pagado con tarjeta de regalo ${gc.code}: faltó descontar $${(faltante / 100).toFixed(2)} (el saldo ya no alcanzaba). Revisa el pedido ${pending.adminOrderId || referenceId}.`, env).catch(() => {});
  }
}
async function gcRelease(env, code, orderRef) {
  const stub = giftCardLedgerStub(env, code);
  if (!stub) return; // camino viejo: nunca se reservó nada que liberar
  const r = await stub.fetch('https://gift-card-ledger.internal/release', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, orderRef }),
  });
  if (!r.ok) throw new Error(`gcRelease falló (${r.status})`);
}

function couponKey(code) { return 'coupon:' + String(code || '').toUpperCase().replace(/[^A-Z0-9_-]/g, ''); }
// Devuelve el cupón solo si está vigente, o null. Antes esta validación vivía duplicada
// dentro de couponPeekCents; se extrajo porque el envío gratis necesita consultar el tipo
// del cupón antes de armar la línea de envío.
//
// email: obligatorio de pasar cuando el cupón tiene restrictToEmail (welcome10) — esta es
// una copia independiente de couponIsValid() de admin-worker.js (Workers separados, sin
// binding de servicio para esto), y hasta este fix nunca revisaba ese campo: cualquiera
// con el código de bienvenida de OTRA clienta podía cobrarlo pagando con tarjeta vía
// Square, aunque /coupon/validate en admin-worker.js sí lo hubiera rechazado — el pago
// con tarjeta no pasa por esa ruta, arma el link de pago directo desde acá.
// Copia de samePhone() de admin-worker.js — compara por los últimos 7 dígitos porque
// la misma clienta escribe su número con o sin código de país según el formulario.
function samePhone(a, b) {
  const da = String(a || '').replace(/\D/g, '');
  const db = String(b || '').replace(/\D/g, '');
  return da.length >= 7 && db.length >= 7 && da.slice(-7) === db.slice(-7);
}
async function couponLoadValid(env, code, email, phone) {
  if (!env.CACUSA_KV) return null;
  const raw = await env.CACUSA_KV.get(couponKey(code));
  if (!raw) return null;
  let c; try { c = JSON.parse(raw); } catch { return null; }
  if (!c || !c.active) return null;
  if (c.expiresAt && new Date(c.expiresAt + 'T23:59:59') < new Date()) return null;
  if (c.maxUses != null && c.usedCount >= c.maxUses) return null;
  if (c.restrictToEmail && (!email || String(email).toLowerCase() !== c.restrictToEmail.toLowerCase())) return null;
  // restrictToPhone ata el cupón de envío gratis a la suscriptora que lo pidió. Importa
  // sobre todo ACÁ: este Worker es el único punto donde el envío se anula de verdad, así
  // que sin esta línea cualquiera con el código ENVIO… de otra persona viaja gratis.
  if (c.restrictToPhone && !samePhone(phone, c.restrictToPhone)) return null;
  // Barrido de seguridad (19 sep): admin-worker.js ya revisa cpused:*/refmonth:* antes de
  // validar un cupón (anti-reuso + tope mensual de referidos) — esta copia nunca lo hacía,
  // así que un cupón ya usado (o un referido con el cupo del mes ya gastado) que Admin
  // rechazaría se aceptaba igual pagando con tarjeta, porque ese pago nunca pasa por
  // /coupon/validate en admin-worker.js. Mismo guard repeatableByDesign que ya existe allá:
  // saltarlo para cupones pensados para que la MISMA persona los reuse (restrictToEmail, o
  // el de envío gratis) — si no, se repite el bug ya corregido el 16 sep para ese caso.
  const repeatableByDesign = !!(c.restrictToEmail || c.kind === 'lovers-shipping');
  if (!repeatableByDesign) {
    const rawPhone = String(phone || '').replace(/\D/g, '');
    if (rawPhone.length >= 7 && await env.CACUSA_KV.get(`cpused:ph:${rawPhone}:${code}`)) return null;
    if (email && await env.CACUSA_KV.get(`cpused:em:${String(email).toLowerCase().trim()}:${code}`)) return null;
  }
  if (c.kind === 'referral') {
    const ym = new Date().toISOString().slice(0, 7);
    if (await env.CACUSA_KV.get(`refmonth:${code}:${ym}`)) return null;
  }
  return c;
}

async function couponPeekCents(env, code, totalCents, email, phone) {
  const c = await couponLoadValid(env, code, email, phone);
  if (!c) return 0;
  // 'freeship' no descuenta dinero del subtotal: su efecto es anular el envío, y eso
  // se resuelve antes, sobre serverShipping. Explícito para que nunca haga las dos cosas.
  if (c.type === 'freeship') return 0;
  // 30 nov: el cupón se aplica ANTES del impuesto (como lo aplica Square) sobre productos +
  // envío — couponCentsFor() de la copia compartida, igual que la tienda y admin-worker.js.
  return couponCentsFor(c.type === 'percent' ? 'percent' : 'fixed', c.amount, totalCents);
}

// ── Firma de webhooks de Square (idéntico al de lovers-webhook-worker.js) ────
// Comparación en tiempo constante — evita filtrar por timing cuánto de la firma coincidió.
function safeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySquareSignature(request, rawBody, sigKey) {
  const sigHeader = request.headers.get('x-square-hmacsha256-signature');
  if (!sigHeader || !sigKey) return false;
  const url = new URL(request.url).href;
  const payload = url + rawBody;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(sigKey),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const expected = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return safeEqual(expected, sigHeader);
}

// Auditoría de integridad (19 sep, F05): antes, si Square respondía un error real acá
// (503, etc.), esta función devolvía null — indistinguible de "la orden no tiene
// reference_id". El caller trataba ambos casos igual: responder 200 a Square sin
// haber guardado nada, así que un error transitorio de Square nunca se reintentaba.
// Ahora lanza una excepción real, que el try/catch de handleWebhook() ya atrapa y
// convierte en 500 (Square sí reintenta un 500).
async function fetchSquareOrder(orderId, token) {
  const r = await fetch(`${SQUARE_ORDERS_API}/${orderId}`, {
    headers: { 'Authorization': `Bearer ${token}`, 'Square-Version': SQUARE_VERSION }
  });
  if (!r.ok) throw new Error(`Square Orders API respondió ${r.status} al recuperar ${orderId}`);
  const d = await r.json();
  return d.order || null;
}

// Reenvía el pedido ya confirmado a cacusa-admin — llamada servidor-a-servidor,
// autenticada con ORDER_INGEST_KEY (no con el Origin del navegador, que acá no aplica).
// Auditoría externa (22 sep, S08d): antes esto descartaba la respuesta de admin más
// allá de chequear `.ok` — devuelve ahora el id REAL que admin-worker.js le asignó al
// pedido (o el ya existente, si esto es un reintento con la misma idempotencyKey), para
// que burnCouponViaAdmin() pueda atar el consumo del cupón a ESE pedido en vez de
// mandarlo sin ningún orderId (ver más abajo).
async function forwardOrderToAdmin(order, env) {
  const r = await adminFetch(env, '/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
    body: JSON.stringify({ order })
  });
  if (!r.ok) throw new Error('admin /order respondió ' + r.status);
  const d = await r.json().catch(() => ({}));
  return d.id != null ? d.id : null;
}

// Nota: estas dos NO se tragan el error — si fallan, el webhook debe devolver 500 para que
// Square reintente (ver handleWebhook). Un fallo silencioso acá dejaría el cupón/tarjeta de
// regalo sin quemarse aunque el pedido ya se haya creado.
// Auditoría externa (22 sep, S08d): antes se mandaba sin `orderId` — admin-worker.js
// (handleCouponBurnPublic, camino `trusted`) solo activa su dedupe `burned:<orderId>:
// <code>` cuando `body.orderId` viene presente; sin él, un reintento de este mismo
// webhook (Square puede redisparar `payment.updated` varias veces) volvía a incrementar
// usedCount cada vez, sin ninguna protección por pedido. `orderId` es el id REAL que
// admin-worker.js le asignó al pedido de este pago (ver forwardOrderToAdmin() arriba).
async function burnCouponViaAdmin(code, phone, email, env, orderId) {
  if (!code) return;
  const r = await adminFetch(env, '/coupon/burn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
    body: JSON.stringify({ code, phone, email, orderId })
  });
  if (!r.ok) throw new Error('admin /coupon/burn respondió ' + r.status);
}

// Camino de respaldo de gcCommit() mientras el binding de Durable Object no esté
// configurado (ver GiftCardLedger más arriba) — mismo llamado de siempre a
// /giftcard/redeem en cacusa-admin.
async function redeemGiftCardViaAdmin(code, amountCents, env) {
  if (!code || !(amountCents > 0)) return;
  const r = await adminFetch(env, '/giftcard/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
    body: JSON.stringify({ code, amount: amountCents / 100 })
  });
  if (!r.ok) throw new Error('admin /giftcard/redeem respondió ' + r.status);
  // Auditoría de integridad (19 sep, F06): antes solo se chequeaba el status HTTP — un
  // 200 con `{applied: 0}` (tarjeta inexistente, inactiva, o sin saldo — casos legítimos
  // de gcRedeem() en admin-worker.js) marcaba igual `pending.processed = true` sin que
  // el descuento prometido se hubiera aplicado de verdad. Ahora se compara el monto
  // REALMENTE aplicado contra lo esperado.
  const result = await r.json().catch(() => ({}));
  const appliedCents = Math.round((Number(result.applied) || 0) * 100);
  if (appliedCents < amountCents) {
    throw new Error(`gift card aplicó $${(appliedCents / 100).toFixed(2)} en vez de $${(amountCents / 100).toFixed(2)} esperados`);
  }
}

// Auditoría de integridad (19 sep, F05): antes, si un reintento tardío de Square
// llegaba después de que `pending_order:<referenceId>` ya hubiera expirado, no había
// forma de distinguir "esto ya se procesó hace rato" de "esto se perdió de verdad".
// Este marcador aparte resuelve esa ambigüedad: si no está `pending_order` pero SÍ está
// `sqproc`, ya se procesó, nada que hacer.
// 12 oct: 400 días (antes 7, más corto que pending_order). Square vuelve a mandar
// payment.updated cuando hay un reembolso, aunque sea semanas después: sin el marcador,
// ese aviso de un pago ya procesado respondía 500 y Square lo reintentaba.
const SQPROC_TTL_SECONDS = 400 * 24 * 60 * 60;

// Reembolsos (wave 1): Square manda payment.updated (status sigue COMPLETED) con refunded_money
// cuando se reembolsa un pago — antes se ignoraba. Ahora se avisa a cacusa-admin para que el pedido
// quede "reembolsado" (total) o con el monto reembolsado (parcial) y no cuente como venta cobrada.
// Best-effort: si cacusa-admin todavía no tiene la ruta (Worker viejo) o falla, se avisa por push
// una vez para marcarlo a mano; nunca se responde 500 por esto (Square reintentaría para siempre).
async function reportRefundToAdmin(env, orderId, refundedCents, paidCents) {
  if (orderId == null || !/^\d{1,20}$/.test(String(orderId)) || !env.ORDER_INGEST_KEY) return false;
  try {
    const r = await adminFetch(env, '/internal/order/refund', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
      body: JSON.stringify({ id: String(orderId), refundedCents, paidCents }),
    });
    if (!r.ok) console.error('admin /internal/order/refund respondió', r.status);
    return r.ok;
  } catch (e) { console.error('reembolso → admin falló:', e.message); return false; }
}
function paymentRefundCents(payment) {
  const n = Number(payment && payment.refunded_money && payment.refunded_money.amount);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

// ── Registrar un pago YA confirmado (webhook y /pay/token comparten este paso) ──
// Wave 3: extraído tal cual de handleWebhook() para que el cobro dentro del checkout
// (/pay/token) y el webhook de Square sigan EXACTAMENTE el mismo camino: si los dos
// llegan a la vez para el mismo pago, el pedido lleva idempotencyKey: referenceId (la
// DO OrderIdempotency de cacusa-admin devuelve el mismo id), el cupón se quema con
// dedupe por orderId y gcCommit es idempotente. Lanza si algo falla: el webhook responde
// 500 (Square reintenta) y /pay/token deja el registro sin `processed` para el webhook.
async function finalizePaidOrder(env, kvKey, pending, referenceId) {
  // El pedido se reenvía una sola vez (orderForwarded evita duplicarlo si Square reintenta
  // el webhook porque el paso del cupón/tarjeta de regalo falló después). Esos dos pasos sí
  // se reintentan hasta que funcionen — nunca deben quedar "olvidados" en silencio.
  if (!pending.orderForwarded) {
    // Auditoría externa (22 sep, S08d): persistir el id real devuelto por admin en
    // `pending.adminOrderId` — así, si esta rama nunca vuelve a correr (orderForwarded
    // ya en true en un reintento posterior) pero SÍ hace falta reintentar el burn del
    // cupón, `burnCouponViaAdmin()` de abajo sigue teniendo el orderId correcto.
    pending.adminOrderId = await forwardOrderToAdmin(pending.order, env);
    pending.orderForwarded = true;
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS });
  }
  if (pending.coupon) await burnCouponViaAdmin(pending.coupon.code, pending.coupon.phone, pending.coupon.email, env, pending.adminOrderId);
  if (pending.giftCard && !pending.gcSettled) {
    await gcCommitOrRecover(env, pending, referenceId);
    pending.gcSettled = true;
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS });
  }

  pending.processed = true;
  await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS });
  await env.CACUSA_KV.put(`sqproc:${referenceId}`, pending.adminOrderId != null ? String(pending.adminOrderId) : '1', { expirationTtl: SQPROC_TTL_SECONDS });
  return pending;
}

// ── Webhook: Square confirma que el pago se completó ─────────────────────────
async function handleWebhook(request, env) {
  const rawBody = await request.text();
  const valid = await verifySquareSignature(request, rawBody, env.SQUARE_WEBHOOK_SIGNATURE_KEY);
  if (!valid) {
    console.warn('Invalid Square webhook signature');
    return new Response('Unauthorized', { status: 401 });
  }

  let event;
  try { event = JSON.parse(rawBody); } catch { return new Response('Bad Request', { status: 400 }); }

  if (event.type !== 'payment.updated') return new Response('OK', { status: 200 });

  const payment = event.data?.object?.payment;
  // Wave 3: los pagos de Apple Pay / Google Pay / Afterpay dentro del checkout (/pay/token)
  // se crean con CreatePayment, que lleva el reference_id en el PAGO (no en una orden de
  // Payment Link). Se acepta un pago sin order_id solo si trae un reference_id nuestro.
  const payRef = payment && typeof payment.reference_id === 'string' && /^[0-9a-f]{32}$/.test(payment.reference_id)
    ? payment.reference_id : '';
  if (!payment || (!payment.order_id && !payRef)) {
    return new Response('OK', { status: 200 });
  }

  if (!env.CACUSA_KV) {
    console.error('CACUSA_KV no configurado en cacusa-square');
    return new Response('Internal Error', { status: 500 });
  }

  if (payment.status !== 'COMPLETED') {
    // Auditoría de integridad (19 sep, F03-a/F06): si el pago falló/se canceló, liberar
    // de inmediato cualquier reserva de gift card en vez de esperar a que la alarm() de
    // la DO la libere sola a las 2h (esa alarm sigue siendo la red de seguridad si esto
    // mismo falla — ver catch abajo).
    // 22 oct (auditoría): solo CANCELED. Un FAILED es un intento rechazado (tarjeta declinada) y
    // la clienta puede reintentar en el MISMO link: liberar ahí dejaba el saldo libre y el pago
    // posterior terminaba en un commit imposible (409) → webhook en 500 para siempre.
    if (payment.status === 'CANCELED') {
      try {
        const squareOrder = payment.order_id ? await fetchSquareOrder(payment.order_id, env.SQUARE_ACCESS_TOKEN) : null;
        const referenceId = squareOrder?.reference_id || payRef;
        if (referenceId) {
          const raw = await env.CACUSA_KV.get(`pending_order:${referenceId}`);
          if (raw) {
            const pending = JSON.parse(raw);
            if (pending.giftCard && pending.giftCard.reservationRef && !pending.processed) {
              await gcRelease(env, pending.giftCard.code, pending.giftCard.reservationRef);
            }
          }
        }
      } catch (e) { console.error('No se pudo liberar la reserva de gift card:', e.message); }
    }
    return new Response('OK', { status: 200 }); // otros estados (APPROVED, etc.) — nada más que hacer
  }

  try {
    const squareOrder = payment.order_id ? await fetchSquareOrder(payment.order_id, env.SQUARE_ACCESS_TOKEN) : null;
    // Orden del Payment Link primero (flujo de siempre); si no, el reference_id del pago
    // (CreatePayment de /pay/token — Square puede crear una orden automática sin el nuestro).
    const referenceId = squareOrder?.reference_id || payRef;
    if (!referenceId) {
      console.warn('payment.updated sin reference_id recuperable, order_id:', payment.order_id);
      return new Response('OK', { status: 200 });
    }
    // Auditoría (12 oct): este webhook recibe TODOS los pagos de la cuenta. Los links de
    // la tienda usan un reference_id propio (32 hex, ver handleCreatePaymentLink); los
    // demás (facturas de Cacusa Lovers con reference_id 'lovers', ventas del POS, links
    // hechos a mano en Square) no son pedidos de este Worker — antes caían en "pedido
    // pendiente perdido" y respondían 500, así que Square reintentaba cada uno.
    if (!/^[0-9a-f]{32}$/.test(referenceId)) return new Response('OK', { status: 200 });

    const kvKey = `pending_order:${referenceId}`;
    const raw = await env.CACUSA_KV.get(kvKey);
    if (!raw) {
      // Auditoría de integridad (19 sep, F05): antes esto siempre respondía 200. Ahora
      // se distingue "ya se procesó hace rato, el registro corto (pending_order) ya
      // expiró" (nada que hacer, 200 está bien) de "se perdió de verdad" (Square SÍ
      // reintenta hasta 24h — con el sqproc: durable de más abajo, hay margen real
      // para notarlo en vez de responder 200 a ciegas).
      const wasProcessed = await env.CACUSA_KV.get(`sqproc:${referenceId}`);
      if (wasProcessed) {
        // Desde wave 1 el marcador guarda el id del pedido en cacusa-admin (antes '1'): así un
        // reembolso que llega después de los 30 días de pending_order igual se puede marcar.
        const refunded = paymentRefundCents(payment);
        if (refunded > 0 && /^\d+$/.test(wasProcessed)) await reportRefundToAdmin(env, wasProcessed, refunded, payment.amount_money?.amount);
        return new Response('OK', { status: 200 });
      }
      console.warn('No se encontró pedido pendiente ni marcador de procesado para reference_id:', referenceId);
      return new Response('Internal Error', { status: 500 });
    }
    const pending = JSON.parse(raw);
    if (pending.processed) {
      // Ya procesado: o es un reintento de Square (nada que hacer) o es el aviso de un reembolso.
      const refunded = paymentRefundCents(payment);
      if (refunded > 0 && pending.refundReported !== refunded && pending.refundNotified !== refunded) {
        if (await reportRefundToAdmin(env, pending.adminOrderId, refunded, payment.amount_money?.amount)) {
          pending.refundReported = refunded;
        } else {
          pending.refundNotified = refunded;
          await notifyAdminPush('CACUSA · Reembolso en Square',
            `Square reembolsó $${(refunded / 100).toFixed(2)} de un pago de la tienda (pedido ${pending.adminOrderId || referenceId}). Márcalo como reembolsado en el panel.`, env);
        }
        await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS });
      }
      return new Response('OK', { status: 200 });
    }

    // Auditoría externa (22 sep, S05): antes esto confiaba en `payment.status ===
    // 'COMPLETED'` sin comparar NADA del monto/moneda/ubicación reales contra lo que
    // se esperaba al crear el Payment Link — un webhook con la firma válida (viene
    // de Square de verdad) pero con datos que no coinciden con este pago específico
    // (ej. un `order_id` de otra location, o un monto distinto por algún problema del
    // lado de Square) se procesaba igual, sin ninguna señal de alerta. `payment.
    // amount_money` es el monto REAL cobrado por Square para este pago puntual —
    // se compara contra `pending.order.total` (calculado server-side al crear el
    // link, nunca lo que mandó el cliente) antes de reenviar nada a admin-worker.js.
    const expectedCents = Math.round((Number(pending.order?.total) || 0) * 100);
    const paidCents = payment.amount_money?.amount;
    const paidCurrency = payment.amount_money?.currency;
    const orderLocationId = squareOrder ? squareOrder.location_id : payment.location_id;
    if (paidCents !== expectedCents || paidCurrency !== 'USD' || orderLocationId !== env.SQUARE_LOCATION_ID) {
      // No es algo que un reintento del mismo webhook vaya a "arreglar solo" —
      // responder 200 evita que Square lo siga reintentando para siempre, pero
      // NUNCA se reenvía el pedido a admin con un monto/ubicación que no coincide.
      // Queda en los Real-time Logs de Cloudflare para revisión manual (mismo
      // criterio que otras anomalías de este archivo, ej. una liberación de gift
      // card que falla) — no hay hoy un canal de push desde este Worker en
      // particular hacia Tita/Robin, a diferencia de admin-worker.js.
      console.error('Reconciliación de pago falló — no coincide con lo esperado', {
        referenceId, expectedCents, paidCents, paidCurrency,
        expectedLocation: env.SQUARE_LOCATION_ID, orderLocationId,
      });
      // 12 oct: antes quedaba solo en los logs — un pago real cobrado y sin pedido en el
      // panel pasaba desapercibido. Aviso una sola vez por pago (marcador en KV).
      const avisoKey = `sqmismatch:${referenceId}`;
      if (!(await env.CACUSA_KV.get(avisoKey))) {
        await env.CACUSA_KV.put(avisoKey, '1', { expirationTtl: 30 * 24 * 60 * 60 });
        await notifyAdminPush('CACUSA · Pago con tarjeta sin registrar',
          `⚠ Square cobró $${((Number(paidCents) || 0) / 100).toFixed(2)} pero no coincide con el pedido esperado ($${(expectedCents / 100).toFixed(2)}) — revisalo en Square y cárgalo a mano`, env);
      }
      return new Response('OK', { status: 200 });
    }

    await finalizePaidOrder(env, kvKey, pending, referenceId);
    return new Response('OK', { status: 200 });
  } catch (e) {
    console.error('Webhook handling error:', e.message);
    // 500 para que Square reintente — el pedido real todavía no se creó
    return new Response('Internal Error', { status: 500 });
  }
}

// ── Crear el Payment Link ─────────────────────────────────────────────────────
// Topes de largo de los campos de la clienta antes de guardarlos en KV/Square.
const CUSTOMER_FIELD_MAX = {
  name: 100, lastname: 100, email: 120, phone: 30, address: 200, apto: 200,
  city: 200, state: 200, zip: 200, country: 200, notes: 500, idioma: 5,
};
// ── Envío internacional (7 dic) ─────────────────────────────────────────────────
// Destinos que NO son internacionales para este flujo (misma lista que INTL_NOT_INTL en
// cacusa-admin): EE.UU. y territorios con correo doméstico, y Ecuador (envío propio).
const INTL_NOT_INTL = new Set(['US', 'EC', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'FM', 'MH', 'PW']);
function isIntlCountry(cc) { return /^[A-Z]{2}$/.test(String(cc || '')) && !INTL_NOT_INTL.has(String(cc)); }
const INTL_SHIP_UNAVAILABLE_MSG = 'No pudimos calcular el envío internacional ahora. Coordina tu pedido por WhatsApp.';
// Precio de USPS para (país, piezas, valor): lo calcula cacusa-admin (tiene las credenciales y la
// caché de KV). null si no hay precio (USPS caído, país/paquete no admitido, sin binding…).
async function fetchIntlShipping(env, country, pieces, valueCents, lines) {
  if (!env.ORDER_INGEST_KEY) return null;
  try {
    const r = await adminFetch(env, '/internal/intl-ship-quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
      body: JSON.stringify({ country, pieces, valueCents, lines }),
    });
    if (!r.ok) { console.error('intl-ship-quote respondió', r.status); return null; }
    const d = await r.json().catch(() => null);
    if (!d || d.ok !== true || !Number.isInteger(d.cents) || d.cents <= 0 || d.cents > 100000) return null;
    return d;
  } catch (e) {
    console.error('intl-ship-quote error:', e.message);
    return null;
  }
}

function capCustomer(c) {
  if (!c || typeof c !== 'object') return c;
  const out = { ...c };
  for (const [k, max] of Object.entries(CUSTOMER_FIELD_MAX)) {
    if (out[k] != null) out[k] = String(out[k]).slice(0, max);
  }
  return out;
}

// Rate limit sin gastar escrituras de KV (plan gratis): contador en una instancia de la
// DO GiftCardLedger por name:key (ruta /rl). durable (12 oct): guardado en el storage
// SQLite de la DO, así no vuelve a 0 cuando la instancia se descarta por inactividad
// (una cacusa-admin vieja ignora el flag y sigue en memoria, como antes).
// No usa la Cache API: en *.workers.dev no tiene efecto. Ante error, no bloquea.
async function rateLimit(env, name, key, max, windowSec) {
  try {
    if (!env || !env.GIFT_CARD_LEDGER) return true;
    const id = env.GIFT_CARD_LEDGER.idFromName(`rl:${name}:${String(key)}`);
    const r = await env.GIFT_CARD_LEDGER.get(id).fetch('https://gc/rl', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ max, windowSec, durable: true }),
    });
    const d = await r.json();
    return d.allowed !== false;
  } catch (e) {
    console.error('rateLimit falló:', e.message);
    return true;
  }
}

// ── Precio del carrito (fuente única) ────────────────────────────────────────
// Wave 3: antes todo esto vivía dentro de handleCreatePaymentLink(). Se extrajo SIN cambiar
// el cálculo para que el link de pago, /quote (Apple Pay / Google Pay / Afterpay) y
// /pay/token cobren exactamente lo mismo: precio con tarjeta (cardPrice, si aplica, nunca
// sobre una promo), envío gratis desde el umbral, cupón freeship, IVA 15% Ecuador o sales
// tax por estado/ZIP sobre productos + envío. Devuelve { error, status } o el contexto.
// 30 nov: el impuesto ya no se suma acá como línea — lo calcula planCart() (después de los
// descuentos, como Square) y va en el campo `taxes` de la orden.
async function priceCart(body, env) {
  const items = body && body.items;
  const customer = capCustomer(body && body.customer);
  const isEcuador = (customer?.country || '') === 'EC';
  const isIntl = isIntlCountry(customer?.country);

  if (!items || !Array.isArray(items) || items.length === 0) {
    return { error: 'El carrito está vacío', status: 400 };
  }
  // 31 dic: `items` trae una entrada por UNIDAD. Hasta 100 unidades por pieza (decisión de Robin;
  // mismo número que MAX_QTY en la tienda y ORDER_MAX_QTY_PER_LINE en cacusa-admin), 200 en total
  // y 50 líneas distintas (cacusa-admin guarda 50 por pedido: una más se perdería en silencio).
  const cartErr = cartSizeError(items, customer?.idioma);
  if (cartErr) return { error: cartErr, status: 400 };
  // Auditoría (20 sep, F14): antes se podía generar un Payment Link con `customer`
  // vacío/sin país — sin ningún dato para calcular impuesto de forma coherente ni
  // para coordinar la entrega. `state`/`zip` solo hacen falta fuera de Ecuador (son
  // los que calculan el sales tax real, ver getTaxRate más abajo).
  if (!customer?.country) {
    return { error: 'Falta el país del cliente', status: 400 };
  }
  // 7 dic: un país que no es EE.UU., Ecuador ni un código ISO internacional válido se rechaza
  // (antes la tienda nunca mandaba otro país a este Worker). Internacional: estado/código postal
  // opcionales (no hay impuesto que calcular con ellos).
  if (!isEcuador && !isIntl && customer.country !== 'US') {
    return { error: 'País no válido', status: 400 };
  }
  if (customer.country === 'US' && (!customer?.state || !customer?.zip)) {
    return { error: 'Falta el estado/ZIP del cliente', status: 400 };
  }
  if (isIntl && (!String(customer.address || '').trim() || !String(customer.city || '').trim())) {
    return { error: 'Falta la dirección o la ciudad de envío', status: 400 };
  }
  if (!env.SQUARE_ACCESS_TOKEN || !env.SQUARE_LOCATION_ID) {
    return { error: 'Worker no configurado — faltan credenciales Square', status: 500 };
  }
  // Auditoría de integridad (19 sep, F05): antes se podía generar un link de pago real
  // sin ningún binding de KV — el pago quedaba sin ningún pending_order donde aterrizar
  // después, así que el webhook nunca podría completar el pedido. Ahora se exige el
  // binding ANTES de llamar a Square, con el mismo criterio que ya tiene el webhook.
  if (!env.CACUSA_KV) {
    return { error: 'Worker no configurado — falta el binding de KV', status: 500 };
  }

  // ── Server-side price validation ────────────────────────────────────────
  let validatedItems, serverShipping, allNoShip = false, payments = {}, collectStates = null;
  try {
    const [catalog, surcharges] = await Promise.all([
      fetchCatalog(),
      fetchSurcharges(env),
    ]);
    payments = catalog.payments || {};
    collectStates = catalog.collectStates || null;
    ({ validatedItems, serverShipping, allNoShip } = validateItems(items, catalog.products, catalog.combos, catalog.shipping, surcharges, customer?.idioma));
  } catch (e) {
    console.error('Catalog/validation error:', e.message);
    return { error: 'No se pudo validar el carrito: ' + e.message, status: 400 };
  }

  // ── Líneas del pedido (precios ya validados contra el catálogo) ──────────
  // Una línea por unidad (la tienda expande las cantidades) y el envío al final. El impuesto
  // ya NO es una línea más (antes "Sales Tax FL (7%)" se registraba en Square como la venta de
  // un artículo): ahora va en el campo `taxes` de la orden y Square lo registra como impuesto
  // cobrado — ver buildSquareOrder() y planCart() más abajo.
  const lines = validatedItems.map(item => {
    const name = item.personalization
      ? `${item.name} — "${item.personalization}"`
      : item.name;
    return { name: name.substring(0, 500), note: item.material || undefined, cents: Math.round(item.price * 100) };
  });
  // Auditoría (20 sep, F10): subtotal real de los productos, ANTES de sumar envío/impuesto.
  const itemsCents = lines.reduce((s, l) => s + l.cents, 0);

  // ── Envío internacional (7 dic): precio real de USPS, nunca el del navegador ──
  // Sin envío gratis desde el umbral (solo EE.UU.) y sin cupón freeship. Piezas = líneas (una por
  // unidad, igual que la tienda) y valor = subtotal con tarjeta: la tienda pide la MISMA cotización
  // con los mismos 2 números, por eso lo que vio la clienta y lo que se cobra coinciden.
  // Carrito todo "No cobrar envío": $0, sin cotizar (como en el resto de países).
  let intlShip = null;
  if (isIntl && !allNoShip) {
    // 23 dic: productos distintos = líneas de aduana (la UE cobra por línea). Misma cuenta que
    // _intlLines() de la tienda; dos unidades o dos textos del mismo producto son una línea.
    const intlLines = new Set(validatedItems.map(i => (i.isCombo ? 'c' : 'p') + String(i.id))).size;
    intlShip = await fetchIntlShipping(env, customer.country, validatedItems.length, itemsCents, intlLines);
    if (!intlShip) return { error: INTL_SHIP_UNAVAILABLE_MSG, status: 503, code: 'INTL_SHIP_UNAVAILABLE' };
    serverShipping = intlShip.cents / 100;
    // Si la tienda mandó el envío que mostró, y el de ahora es otro, no se cobra: vuelve a mostrar.
    const shown = body.expectedShippingCents;
    if (Number.isInteger(shown) && shown !== intlShip.cents) {
      return { error: customer?.idioma === 'en' ? 'The shipping cost changed. Please review it and try again.' : 'El costo de envío cambió. Revísalo e intenta de nuevo.',
        status: 409, code: 'SHIPPING_CHANGED', shippingCents: intlShip.cents };
    }
  } else if (isIntl) {
    serverShipping = 0;
  }

  // ── Cupón de envío gratis (beneficio de Cacusa Lovers) ────────────────
  // Va ANTES de armar la línea de envío. El envío se recalcula siempre en el servidor
  // ignorando lo que mande el cliente, así que este es el único punto donde el cupón
  // puede anularlo de verdad: si esto no estuviera, la tienda mostraría "envío gratis"
  // y Square igual cobraría los $10 — la clienta pagaría más de lo que vio.
  if (serverShipping > 0 && !isIntl) {
    const cpEarly = (body.couponCode || '').toString().trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (cpEarly) {
      const c = await couponLoadValid(env, cpEarly, customer?.email, customer?.phone);
      if (c && c.type === 'freeship') serverShipping = 0;
    }
  }

  // ── Línea de envío (calculada en el servidor) ─────────────────────────
  if (serverShipping > 0) {
    lines.push({ name: intlShip ? `Envío internacional estimado (${intlShip.service})`.slice(0, 500) : 'Envío', cents: Math.round(serverShipping * 100), shipping: true });
  }

  // ── Impuesto: IVA 15% Ecuador o sales tax por estado/ZIP (config.tax.collectStates) ──
  // Mismas tablas de siempre (US_STATE_TAX/ZIP_TAX). Fuera de EE.UU./Ecuador no se cobra.
  const taxRule = taxRuleFor(isEcuador ? 'EC' : customer?.country, customer?.state, customer?.zip, collectStates);

  const preTaxCents = lines.reduce((s, l) => s + l.cents, 0);
  const gcCode = (body.giftCardCode || '').toString().trim().toUpperCase();
  const cpCode = (body.couponCode || '').toString().trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  return {
    customer, isEcuador, isIntl, intlShip, validatedItems, serverShipping, lines, taxRule,
    taxable: lines.map(l => !l.shipping || SHIPPING_TAXABLE),
    itemsCents, preTaxCents, gcCode, cpCode, payments,
    // Se completan en planCart() con los descuentos ya decididos:
    taxCents: 0, taxLabel: taxRule ? taxRule.label : '',
  };
}

// ── Cupón de descuento (solo descuento en Square — el burn real ocurre al confirmar) ──
// 30 nov: se calcula sobre productos + envío ANTES de impuesto y ANTES de la tarjeta de regalo
// (antes era sobre el total con impuesto menos la tarjeta). Para un cupón de porcentaje el total
// final es el mismo: (1 − p)·(1 + t)·base.
async function couponDiscountCents(env, ctx) {
  if (!ctx.cpCode) return 0;
  return await couponPeekCents(env, ctx.cpCode, ctx.preTaxCents, ctx.customer?.email, ctx.customer?.phone);
}

// Lo que queda por cubrir (antes de impuesto) después del cupón: hasta ahí llega la tarjeta de
// regalo. Si el saldo alcanza, cubre el pedido entero (sin base, no hay impuesto).
function giftCoverableCents(ctx, cpDiscountCents) {
  return Math.max(0, ctx.preTaxCents - cpDiscountCents);
}

// ── Orden de Square con impuesto de verdad (decisión de Robin, 30 nov) ────────
// - taxes: UN impuesto ADDITIVE en porcentaje ("Sales Tax FL" / "IVA Ecuador"), scope LINE_ITEM
//   y aplicado explícitamente a cada línea que paga impuesto (applied_taxes) — hoy todas,
//   envío incluido (SHIPPING_TAXABLE). Square calcula, registra y reporta el impuesto.
// - Descuentos (cupón / tarjeta de regalo): FIXED_AMOUNT con scope LINE_ITEM, uno por línea con
//   la parte que le toca según apportionCents(). Si fueran scope ORDER, Square haría su propio
//   reparto entre líneas (con su propio redondeo) antes de calcular el impuesto por línea, y el
//   total podía diferir en un centavo del nuestro → el webhook rechaza un monto que no coincide.
//   Así, cada línea tiene un monto ya decidido y Square solo redondea el impuesto de cada una
//   (mitad al par), exactamente como orderTaxPlan().
function buildSquareOrder(ctx, plan, env, referenceId, customerNote) {
  const taxUid = 'tax-1';
  const line_items = ctx.lines.map((l, i) => {
    const li = { uid: 'li-' + i, name: l.name, quantity: '1', base_price_money: { amount: l.cents, currency: 'USD' } };
    if (l.note) li.note = l.note;
    const ad = [];
    if (plan.cpShares[i] > 0) ad.push({ uid: 'li-' + i + '-cp', discount_uid: 'cp-' + i });
    if (plan.gcShares[i] > 0) ad.push({ uid: 'li-' + i + '-gc', discount_uid: 'gc-' + i });
    if (ad.length) li.applied_discounts = ad;
    if (ctx.taxRule && ctx.taxable[i]) li.applied_taxes = [{ uid: 'li-' + i + '-tax', tax_uid: taxUid }];
    return li;
  });
  const discounts = [];
  plan.cpShares.forEach((c, i) => { if (c > 0) discounts.push({ uid: 'cp-' + i, name: `Cupón ${ctx.cpCode}`, type: 'FIXED_AMOUNT', amount_money: { amount: c, currency: 'USD' }, scope: 'LINE_ITEM' }); });
  plan.gcShares.forEach((c, i) => { if (c > 0) discounts.push({ uid: 'gc-' + i, name: 'Tarjeta de regalo', type: 'FIXED_AMOUNT', amount_money: { amount: c, currency: 'USD' }, scope: 'LINE_ITEM' }); });
  const order = { location_id: env.SQUARE_LOCATION_ID, reference_id: referenceId, line_items };
  if (ctx.taxRule) {
    order.taxes = [{ uid: taxUid, name: ctx.taxRule.name, type: 'ADDITIVE', percentage: taxPercentString(ctx.taxRule.micros), scope: 'LINE_ITEM' }];
  }
  if (discounts.length) order.discounts = discounts;
  if (customerNote) order.customer_note = String(customerNote).substring(0, 500);
  return order;
}

// CalculateOrder de Square (no crea nada): el total que Square cobraría por esta orden.
// Red de seguridad sobre orderTaxPlan(): si alguna vez difieren, manda el de Square (es el que
// se cobra) y queda en el log. Si Square no responde, se usa el cálculo propio. Nunca loguea
// datos de la clienta (solo montos).
const SQUARE_CALCULATE_API = 'https://connect.squareup.com/v2/orders/calculate';
async function squareCalculate(env, order) {
  try {
    const r = await fetch(SQUARE_CALCULATE_API, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.SQUARE_ACCESS_TOKEN}`, 'Content-Type': 'application/json', 'Square-Version': SQUARE_VERSION },
      body: JSON.stringify({ order }),
    });
    const d = await r.json().catch(() => ({}));
    const o = d && d.order;
    if (!r.ok || !o || !o.total_money || !Number.isInteger(o.total_money.amount)) {
      console.error('CalculateOrder falló', r.status, (Array.isArray(d && d.errors) ? d.errors : []).map(e => e && e.code).join(','));
      return null;
    }
    return { totalCents: o.total_money.amount, taxCents: (o.total_tax_money && o.total_tax_money.amount) || 0 };
  } catch (e) {
    console.error('CalculateOrder: error de red', e && e.message);
    return null;
  }
}

// Plan final del cobro: descuentos ya decididos → impuesto por línea → orden de Square → total.
// Lo usan el link de pago, /quote y /pay/token, así los 3 cobran lo mismo, centavo a centavo.
async function planCart(env, ctx, gcCents, cpCents, opts = {}) {
  const plan = orderTaxPlan(ctx.lines.map(l => l.cents), cpCents, gcCents, ctx.taxRule, ctx.taxable);
  const order = buildSquareOrder(ctx, plan, env, opts.referenceId, opts.customerNote);
  let netCents = plan.totalCents, taxCents = plan.taxCents;
  if (netCents > 0 && opts.verify !== false) {
    const sq = await squareCalculate(env, order);
    if (sq && (sq.totalCents !== netCents || sq.taxCents !== taxCents)) {
      console.error('CalculateOrder difiere del cálculo local — se usa el de Square', { local: netCents, square: sq.totalCents, localTax: taxCents, squareTax: sq.taxCents });
      netCents = sq.totalCents; taxCents = sq.taxCents;
    }
  }
  ctx.taxCents = taxCents;
  return { plan, order, netCents, taxCents };
}

// Número de pedido — mismo formato que generateOrderNum() en la tienda, para que se vea
// igual que los pedidos por WhatsApp/Zelle en el admin (ej. CA-260906-1234).
function newOrderNum() {
  return 'CA-' + new Date().toISOString().slice(2, 10).replace(/-/g, '') + '-'
    + String(1000 + Math.floor(Math.random() * 9000));
}

// 31 dic: el pedido guarda una línea por pieza con su cantidad (igual que Zelle/WhatsApp), no una
// por unidad: cacusa-admin conserva como mucho 50 líneas y las demás se perderían sin aviso.
function unitKey(i) { return JSON.stringify([!!i.isCombo, String(i.id), i.personalization || '']); }
function groupUnits(items) {
  const by = new Map();
  for (const i of items) {
    const k = unitKey(i), g = by.get(k);
    if (g) g.qty++;
    else by.set(k, { id: i.id, name: i.name, price: i.price, qty: 1, personalization: i.personalization || undefined });
  }
  return [...by.values()];
}
const CART_MAX_QTY_PER_LINE = 100, CART_MAX_UNITS = 200, CART_MAX_LINES = 50;
function cartSizeError(items, idioma) {
  const en = idioma === 'en';
  if (items.length > CART_MAX_UNITS) return en ? `Card orders can have up to ${CART_MAX_UNITS} units. For a larger order, message us on WhatsApp.` : `Con tarjeta puedes comprar hasta ${CART_MAX_UNITS} unidades. Para un pedido más grande, escríbenos por WhatsApp.`;
  const by = new Map();
  for (const i of items) { if (!i || typeof i !== 'object') return en ? 'Invalid cart' : 'Carrito inválido'; const k = unitKey(i); by.set(k, (by.get(k) || 0) + 1); }
  if (by.size > CART_MAX_LINES) return en ? 'The cart has too many different pieces' : 'El carrito tiene demasiadas piezas distintas';
  for (const n of by.values()) if (n > CART_MAX_QTY_PER_LINE) return en ? `Up to ${CART_MAX_QTY_PER_LINE} units per piece` : `Máximo ${CART_MAX_QTY_PER_LINE} unidades por pieza`;
  return '';
}

// Registro pendiente (`pending_order:<referenceId>`) — misma forma para el link de pago y
// para /pay/token, así finalizePaidOrder()/el webhook lo procesan igual.
function buildPendingOrder(ctx, o) {
  const customer = ctx.customer;
  // Igual que hace la tienda para WhatsApp/Zelle: las notas del cliente + qué cupón/tarjeta de
  // regalo se usó van al campo `notas` del pedido, que es lo que el admin muestra en la tarjeta.
  const orderNotesParts = [
    o.methodNote || '',
    customer?.notes || '',
    o.gcDiscountCents > 0 ? `GC:${ctx.gcCode}(-$${(o.gcDiscountCents / 100).toFixed(2)})` : '',
    o.cpDiscountCents > 0 ? `CP:${ctx.cpCode}(-$${(o.cpDiscountCents / 100).toFixed(2)})` : '',
  ].filter(Boolean);
  return {
    order: {
      numero: o.orderNum,
      cliente: {
        nombre:    customer?.name || '',
        apellido:  customer?.lastname || '',
        telefono:  customer?.phone || '',
        email:     customer?.email || '',
        direccion: customer?.address || '',
        // Auditoría (20 sep, F10): faltaba por completo — el admin nunca veía el
        // apartamento/unidad de un pedido pagado con tarjeta.
        apto:      customer?.apto || '',
        ciudad:    customer?.city || '',
        estado:    customer?.state || '',
        zip:       customer?.zip || '',
        pais:      customer?.country || '',
        // Nuevo (22 sep) — en qué idioma compró (tienda ES o EN), para que los correos
        // transaccionales de admin-worker.js salgan en el idioma correcto.
        idioma:    customer?.idioma === 'en' ? 'en' : 'es',
        notas:     customer?.notes || '',
      },
      productos: groupUnits(ctx.validatedItems),
      // Auditoría (20 sep, F10): antes solo se mandaba `total` — el admin quedaba con
      // subtotal/envío/impuesto en 0 para TODO pedido pagado con tarjeta.
      subtotal: +(ctx.itemsCents / 100).toFixed(2),
      envio:    +(ctx.serverShipping || 0).toFixed(2),
      impuesto: +(ctx.taxCents / 100).toFixed(2),
      total: +(o.netCents / 100).toFixed(2),
      // 'Tarjeta' + camino trusted (ORDER_INGEST_KEY) = pagoEstado 'recibido' en cacusa-admin.
      pago:  'Tarjeta',
      estado: 'Nuevo',
      notas: orderNotesParts.join(' | ').slice(0, 500) || undefined,
      // Auditoría (20 sep, F12): antes nunca se mandaba para pedidos de Square — el
      // admin no tenía forma de saber qué cupón se usó, y /coupon/burn (público)
      // rechaza cualquier pedido sin cuponAplicado === code.
      cuponAplicado: ctx.cpCode || undefined,
      // 7 dic: envío internacional cotizado con USPS (cacusa-admin lo guarda en el pedido para que
      // Robin haga la guía en Click-N-Ship con el mismo servicio). Solo datos del servidor.
      envioIntl: ctx.intlShip ? {
        country: ctx.intlShip.country, mailClass: ctx.intlShip.mailClass, service: ctx.intlShip.service,
        amount: ctx.intlShip.amount, package: ctx.intlShip.package, pieces: ctx.intlShip.pieces, quotedAt: ctx.intlShip.quotedAt,
      } : undefined,
      // Cierra la carrera real documentada en la ronda anterior (22 sep): el guard
      // `orderForwarded` (chequear-y-luego-escribir, no atómico) puede dejar pasar 2
      // entregas casi simultáneas del mismo webhook de Square (o, desde wave 3, el
      // webhook y /pay/token a la vez), y las 2 terminan llamando forwardOrderToAdmin()
      // con este MISMO objeto. `referenceId` es determinístico por pago (mismo valor que
      // `idempotency_key` de Square) — admin-worker.js (OrderIdempotency + idem:<key>)
      // devuelve el mismo pedido en vez de crear uno nuevo.
      idempotencyKey: o.referenceId,
    },
    giftCard: o.gcDiscountCents > 0 ? { code: ctx.gcCode, amountCents: o.gcDiscountCents, reservationRef: o.gcReservationRef } : null,
    // Auditoría (20 sep, F12): antes solo se guardaba si el descuento era > 0 en dinero —
    // un cupón `freeship` (descuento $0 por diseño, ver couponPeekCents) nunca se
    // quemaba/registraba uso por este camino. Ahora depende de si HAY un código de
    // cupón, no de cuánto descontó.
    coupon:   ctx.cpCode ? { code: ctx.cpCode, amountCents: o.cpDiscountCents, phone: customer?.phone || '', email: customer?.email || '' } : null,
    createdAt: new Date().toISOString(),
    processed: false,
  };
}

// Escribe el registro pendiente sin pisar uno ya procesado (F07, ver comentario abajo).
// Devuelve el registro existente si ya estaba procesado (y no escribe nada), o null.
async function putPendingUnlessProcessed(env, referenceId, pendingOrder) {
  // Auditoría de integridad (19 sep, F07): volver a generar el mismo checkout con una
  // dirección distinta pisaba en silencio el registro anterior — incluido uno que ya
  // estuviera `processed: true` (pago YA confirmado), reseteándolo a `processed: false`.
  // Ahora, si ya existe un registro procesado bajo esta key, no se pisa.
  const existingPendingRaw = await env.CACUSA_KV.get(`pending_order:${referenceId}`);
  let existingPending = null;
  if (existingPendingRaw) { try { existingPending = JSON.parse(existingPendingRaw); } catch (_) {} }
  if (!existingPending || !existingPending.processed) {
    await env.CACUSA_KV.put(`pending_order:${referenceId}`, JSON.stringify(pendingOrder), { expirationTtl: PENDING_TTL_SECONDS });
    return null;
  }
  return existingPending;
}

async function sha256Hex(s) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function handleCreatePaymentLink(body, env, allowed) {
  const ctx = await priceCart(body, env);
  if (ctx.error) return jsonError(ctx.error, ctx.status, allowed, priceErrorExtra(ctx));
  const { customer, validatedItems, gcCode, cpCode } = ctx;

  // ── Cupón de descuento (solo descuento en Square — el burn real ocurre en el webhook) ──
  // 30 nov: va primero (antes de impuesto y de la tarjeta de regalo), ver couponDiscountCents().
  const cpDiscountCents = await couponDiscountCents(env, ctx);

  // ── Gift card ──────────────────────────────────────────────────────────────
  let gcDiscountCents = 0;
  let gcReservationRef = null;
  if (gcCode) {
    const coverable = giftCoverableCents(ctx, cpDiscountCents);
    const balCents   = await gcPeekCents(env, gcCode);
    if (balCents > 0) {
      if (balCents >= coverable) {
        // La tarjeta cubre todo — no hay cargo con tarjeta, no pasa por Square ni por el
        // webhook (la tienda arma el pedido directo contra /order en cacusa-admin, que
        // ya reserva/confirma el gift card de forma atómica — ver handleOrder()). No se
        // reserva nada acá: sería una reserva que nadie de este lado confirma ni libera.
        return new Response(JSON.stringify({ giftCardCoversTotal: true }), {
          status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(allowed) }
        });
      }
      // Auditoría de integridad (19 sep, F03-a/F06): antes esto solo "espiaba" el saldo
      // (lectura) — la deducción real ocurría recién en el webhook, sin ninguna reserva
      // de por medio, así que 2 sesiones podían ver el mismo saldo disponible y ambas
      // prometer usarlo. Ahora se reserva atómicamente (GiftCardLedger, ver más arriba)
      // en el momento de crear el link — si el pago nunca se completa, se libera sola
      // (alarm de la DO a las 2h) o al primer webhook de FAILED/CANCELED.
      gcReservationRef = crypto.randomUUID();
      const reserved = await gcReserve(env, gcCode, balCents, gcReservationRef);
      gcDiscountCents = Math.min(coverable, Math.round((Number(reserved.applied) || 0) * 100));
      if (gcDiscountCents <= 0) gcReservationRef = null;
    }
  }

  // ── Build customer note ────────────────────────────────────────────────
  const parts = [];
  if (customer?.name)    parts.push(`Cliente: ${customer.name}`);
  if (customer?.phone)   parts.push(`WA: ${customer.phone}`);
  if (customer?.country) parts.push(`País: ${customer.country}`);
  if (customer?.city)    parts.push(`Ciudad: ${customer.city}`);
  if (customer?.address) parts.push(`Dir: ${customer.address}`);
  if (customer?.notes)   parts.push(`Notas: ${customer.notes}`);
  if (gcDiscountCents > 0) parts.push(`GiftCard: ${gcCode} (-$${(gcDiscountCents / 100).toFixed(2)})`);
  if (cpDiscountCents > 0) parts.push(`Cupón: ${cpCode} (-$${(cpDiscountCents / 100).toFixed(2)})`);
  const customerNote = parts.join(' | ');

  // ── Total autoritativo: descuentos por línea + impuesto de Square (ver planCart) ──
  // El reference_id se deriva del total, así que la orden se arma 2 veces: primero para el
  // total (CalculateOrder), después con el reference_id ya calculado.
  const priced = await planCart(env, ctx, gcDiscountCents, cpDiscountCents, { customerNote });
  const netCents = Math.max(0, priced.netCents);

  // ── reference_id propio — así el webhook puede encontrar este pedido después ──
  // Derivado (no aleatorio) del contenido real del carrito + cliente + el total ya con
  // descuentos aplicados + una ventana de 5 minutos: un doble-click accidental del mismo
  // pedido (mismo carrito, mismo cliente, mismo total neto) cae en el mismo hash, así que
  // Square reutiliza el mismo Payment Link en vez de crear uno nuevo. Si el cliente cambia
  // algo que afecte el total (agrega/quita un cupón o gift card, cambia el carrito), el hash
  // cambia también, así que sigue tratándose como un pedido distinto — no solo dedupe por
  // carrito, dedupe por lo que realmente se le va a cobrar.
  const dedupBucket = Math.floor(Date.now() / (5 * 60 * 1000));
  const dedupInput = JSON.stringify({
    items: validatedItems.map(i => [i.id, i.price, i.personalization || '']),
    email: (customer?.email || '').toLowerCase().trim(),
    phone: (customer?.phone || '').trim(),
    netCents,
    bucket: dedupBucket,
  });
  const referenceId = (await sha256Hex(dedupInput)).slice(0, 32);
  const pendingOrder = buildPendingOrder(ctx, {
    orderNum: newOrderNum(), referenceId, netCents,
    gcDiscountCents, gcReservationRef, cpDiscountCents,
  });
  // Auditoría de integridad (19 sep, F07): ver putPendingUnlessProcessed(). Square igual
  // maneja la idempotencia real (mismo idempotency_key = referenceId), así que la llamada
  // de abajo sigue normal, solo sin tocar el registro local ya confirmado.
  const alreadyProcessed = await putPendingUnlessProcessed(env, referenceId, pendingOrder);
  if (alreadyProcessed && gcReservationRef) {
    // Esta reserva nueva quedaría huérfana (el pedido ya se confirmó con otra reserva
    // anterior) — liberarla de inmediato en vez de esperar a que expire sola.
    await gcRelease(env, gcCode, gcReservationRef).catch(e => console.error('gcRelease falló:', e.message));
  }

  // ── Square API call ────────────────────────────────────────────────────
  const payload = {
    idempotency_key: referenceId,
    checkout_options: {
      redirect_url: customer?.idioma === 'en' ? REDIRECT_URL_EN : REDIRECT_URL,
      ask_for_shipping_address: false,
      accepted_payment_methods: {
        apple_pay: true,
        google_pay: true,
        cash_app_pay: false
      }
    },
    order: { ...priced.order, reference_id: referenceId },
  };

  if (customer?.name) {
    const nameParts = (customer.name + ' ' + (customer.lastname || '')).trim().split(' ');
    payload.pre_populated_data = { buyer_name: nameParts.join(' ') };
  }

  let squareResp, squareData;
  try {
    squareResp = await fetch(SQUARE_API, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'Square-Version': SQUARE_VERSION
      },
      body: JSON.stringify(payload)
    });
    squareData = await squareResp.json();
  } catch (err) {
    console.error('Square fetch error:', err);
    return jsonError('Error de conexión con Square', 502, allowed);
  }

  if (!squareResp.ok) {
    // Nunca devolver el detalle de Square a la clienta — solo al log.
    console.error('Square error:', squareData?.errors?.[0]?.detail || '', JSON.stringify(squareData));
    return jsonError('No se pudo generar el link de pago. Intenta de nuevo o escríbenos por WhatsApp.', 502, allowed);
  }

  const checkoutUrl = squareData.payment_link?.url;
  if (!checkoutUrl) {
    return jsonError('Square no devolvió URL de pago', 502, allowed);
  }

  return new Response(JSON.stringify({ checkoutUrl }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(allowed) }
  });
}

// ── Wave 3: Apple Pay / Google Pay / Afterpay dentro del checkout ─────────────
// Apagado por defecto: solo funciona con config.payments.inlineWallets === true en
// data/products.json Y con SQUARE_APP_ID configurado. Sin eso, /pub/pay-config responde
// {enabled:false} y /quote y /pay/token se niegan (403) — la tienda sigue con el link de
// pago de siempre.
//
// Flujo: la tienda pide /quote (total autoritativo calculado con priceCart(), el mismo que
// usa el link de pago) → arma el paymentRequest del SDK con ESE total → el SDK devuelve un
// token → /pay/token recalcula, compara con lo cotizado, reserva la tarjeta de regalo si
// hay, guarda el mismo pending_order que el link de pago y llama a CreatePayment con
// idempotency_key = reference_id. Si Square lo cobra, finalizePaidOrder() (el mismo paso
// del webhook) crea el pedido en cacusa-admin. El webhook payment.updated de este pago
// encuentra el registro ya `processed` (marcador sqproc) y no duplica nada; si /pay/token
// se cayó a mitad de camino, el webhook termina el trabajo con el mismo registro.
//
// Nunca se loguea el token (sourceId), el verificationToken ni datos de la tarjeta.
const SQUARE_PAYMENTS_API = 'https://connect.squareup.com/v2/payments';
const WALLET_METHOD_LABEL = { apple_pay: 'Apple Pay', google_pay: 'Google Pay', afterpay: 'Afterpay' };
// Límites de Afterpay en EE.UU. (USD). Configurables en config.payments.afterpayMin/Max
// (dólares) por si Square cambia el rango de la cuenta; el SDK igual se niega a mostrar el
// botón fuera del rango real de la cuenta.
const AFTERPAY_DEFAULT_MIN_CENTS = 100;
const AFTERPAY_DEFAULT_MAX_CENTS = 200000;
// Códigos de Square que significan "el banco/emisor rechazó el cobro" (no un error nuestro).
const SQUARE_DECLINE_CODES = new Set([
  'CARD_DECLINED', 'GENERIC_DECLINE', 'INSUFFICIENT_FUNDS', 'CVV_FAILURE', 'VERIFY_CVV_FAILURE',
  'ADDRESS_VERIFICATION_FAILURE', 'VERIFY_AVS_FAILURE', 'INVALID_EXPIRATION', 'BAD_EXPIRATION',
  'EXPIRATION_FAILURE', 'CARD_EXPIRED', 'CARD_DECLINED_CALL_ISSUER', 'CARD_DECLINED_VERIFICATION_REQUIRED',
  'TRANSACTION_LIMIT', 'PAYMENT_LIMIT_EXCEEDED', 'INVALID_ACCOUNT', 'PAN_FAILURE', 'CARD_NOT_SUPPORTED',
  'INVALID_CARD', 'INVALID_CARD_DATA', 'CARD_TOKEN_EXPIRED', 'CARD_TOKEN_USED', 'AMOUNT_TOO_HIGH',
  'INVALID_PIN', 'ALLOWABLE_PIN_TRIES_EXCEEDED', 'BUYER_REFUSED_PAYMENT',
]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function walletsEnabled(payments, env) {
  return !!(payments && payments.inlineWallets === true
    && env.SQUARE_APP_ID && env.SQUARE_LOCATION_ID && env.SQUARE_ACCESS_TOKEN);
}
function afterpayLimitsCents(payments) {
  const toCents = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : d; };
  return {
    minCents: toCents(payments && payments.afterpayMin, AFTERPAY_DEFAULT_MIN_CENTS),
    maxCents: toCents(payments && payments.afterpayMax, AFTERPAY_DEFAULT_MAX_CENTS),
  };
}
// Afterpay: solo EE.UU., USD, dentro del rango, y apagable aparte (config.payments.afterpay === false).
function isAfterpayEligible(ctx, netCents) {
  const p = ctx.payments || {};
  if (p.afterpay === false) return false;
  if ((ctx.customer?.country || '') !== 'US') return false;
  const { minCents, maxCents } = afterpayLimitsCents(p);
  return netCents >= minCents && netCents <= maxCents;
}

// Origen exacto de la tienda (CORS ya lo limita en el navegador; esto lo exige también del
// lado del servidor para las rutas nuevas, que no tienen otra autenticación).
function originAllowed(request, allowed) {
  return (request.headers.get('Origin') || '') === allowed;
}

function jsonOk(data, origin, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) }
  });
}

// Cotización autoritativa: priceCart() + cupón + tarjeta de regalo (espiada, como el link de
// pago antes de reservar) + planCart() (impuesto como Square). Nunca reserva ni escribe nada.
async function quoteCart(body, env) {
  const ctx = await priceCart(body, env);
  if (ctx.error) return ctx;
  const cpDiscountCents = await couponDiscountCents(env, ctx);
  let gcExpectedCents = 0;
  if (ctx.gcCode) {
    const coverable = giftCoverableCents(ctx, cpDiscountCents);
    const balCents = await gcPeekCents(env, ctx.gcCode);
    if (balCents > 0 && balCents >= coverable) return { ctx, giftCardCoversTotal: true };
    // Igual que el link de pago: se reserva el saldo completo (menor que lo que queda).
    gcExpectedCents = Math.max(0, balCents);
  }
  const priced = await planCart(env, ctx, gcExpectedCents, cpDiscountCents);
  const netCents = Math.max(0, priced.netCents);
  return { ctx, gcExpectedCents, cpDiscountCents, netCents, priced, giftCardCoversTotal: false };
}

// GET /pub/pay-config — valores PÚBLICOS para Square.payments(appId, locationId).
async function handlePayConfig(env, allowed) {
  let payments = {};
  try { payments = (await fetchCatalog()).payments || {}; } catch (_) { return jsonOk({ enabled: false }, allowed); }
  if (!walletsEnabled(payments, env)) return jsonOk({ enabled: false }, allowed);
  return jsonOk({ enabled: true, appId: env.SQUARE_APP_ID, locationId: env.SQUARE_LOCATION_ID }, allowed);
}

// POST /quote — total autoritativo + líneas para el paymentRequest del SDK.
async function handleQuote(body, env, allowed) {
  const q = await quoteCart(body, env);
  if (q.error) return jsonError(q.error, q.status, allowed, priceErrorExtra(q));
  if (!walletsEnabled(q.ctx.payments, env)) return jsonError('Pago no disponible', 403, allowed);
  if (q.giftCardCoversTotal) return jsonOk({ ok: true, giftCardCoversTotal: true }, allowed);
  const en = q.ctx.customer?.idioma === 'en';
  const money = c => (c / 100).toFixed(2);
  const lines = [{ label: 'Subtotal', amount: money(q.ctx.itemsCents) }];
  lines.push({ label: q.ctx.intlShip ? (en ? 'Estimated international shipping' : 'Envío internacional estimado') : (en ? 'Shipping' : 'Envío'), amount: money(Math.round((q.ctx.serverShipping || 0) * 100)) });
  if (q.ctx.taxCents > 0) lines.push({ label: q.ctx.taxLabel || (en ? 'Tax' : 'Impuesto'), amount: money(q.ctx.taxCents) });
  const discountCents = q.gcExpectedCents + q.cpDiscountCents;
  const ap = afterpayLimitsCents(q.ctx.payments);
  return jsonOk({
    ok: true,
    currency: 'USD',
    totalCents: q.netCents,
    total: money(q.netCents),
    lines,
    discountCents,
    discount: money(discountCents),
    // 30 nov: impuesto ya calculado como Square (por línea, después de descuentos) — la tienda
    // lo puede mostrar tal cual.
    taxCents: q.ctx.taxCents,
    afterpay: { eligible: isAfterpayEligible(q.ctx, q.netCents), minCents: ap.minCents, maxCents: ap.maxCents },
  }, allowed);
}

function walletSuccess(pending, allowed, extra = {}) {
  return jsonOk({
    ok: true,
    orderId: pending.adminOrderId != null ? String(pending.adminOrderId) : undefined,
    numero: pending.order?.numero,
    total: pending.order?.total,
    ...extra,
  }, allowed);
}

// POST /pay/token — cobra el token del SDK y crea el pedido (idempotente).
async function handlePayToken(body, env, allowed) {
  const sourceId = typeof body.sourceId === 'string' ? body.sourceId : '';
  const idemKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '';
  const method = typeof body.method === 'string' ? body.method : '';
  const verificationToken = typeof body.verificationToken === 'string' ? body.verificationToken : '';
  const expectedTotalCents = body.expectedTotalCents;
  if (!/^[\w:+\-.=\/]{8,2048}$/.test(sourceId)) return jsonError('Pago inválido', 400, allowed);
  if (!/^[A-Za-z0-9-]{16,64}$/.test(idemKey)) return jsonError('Pago inválido', 400, allowed);
  if (!WALLET_METHOD_LABEL[method]) return jsonError('Método de pago inválido', 400, allowed);
  if (verificationToken && !/^[\w:+\-.=\/]{1,4096}$/.test(verificationToken)) return jsonError('Pago inválido', 400, allowed);
  if (!Number.isInteger(expectedTotalCents)) return jsonError('Falta el total cotizado', 400, allowed);

  const q = await quoteCart(body, env);
  if (q.error) return jsonError(q.error, q.status, allowed, priceErrorExtra(q));
  const ctx = q.ctx;
  if (!walletsEnabled(ctx.payments, env)) return jsonError('Pago no disponible', 403, allowed);
  if (q.giftCardCoversTotal || !(q.netCents > 0)) {
    return jsonError(ctx.customer?.idioma === 'en'
      ? 'Your gift card covers the full total — please finish via WhatsApp'
      : 'Tu tarjeta de regalo cubre el total — finaliza por WhatsApp', 400, allowed);
  }
  // El token se generó para el total que mostró la hoja de Apple Pay / Google Pay /
  // Afterpay. Si el servidor ya no calcula lo mismo (cambió un precio, el recargo, el
  // saldo de la tarjeta de regalo…), NUNCA se cobra otro monto: la tienda vuelve a cotizar.
  if (expectedTotalCents !== q.netCents) {
    return jsonOk({ ok: false, code: 'TOTAL_CHANGED', totalCents: q.netCents,
      error: ctx.customer?.idioma === 'en' ? 'The total changed. Please review it and try again.' : 'El total cambió. Revísalo e intenta de nuevo.' }, allowed, 409);
  }
  if (method === 'afterpay' && !isAfterpayEligible(ctx, q.netCents)) {
    return jsonError('Afterpay no está disponible para este pedido', 400, allowed);
  }

  const customer = ctx.customer;
  // reference_id = idempotency_key de Square: misma clave de la tienda + mismo contenido +
  // mismo total → mismo pago. Un doble click o un reintento tras un corte de red nunca cobra
  // 2 veces (Square devuelve el mismo pago, o IDEMPOTENCY_KEY_REUSED con otro token).
  const referenceId = (await sha256Hex(JSON.stringify({
    k: idemKey,
    items: ctx.validatedItems.map(i => [i.id, i.price, i.personalization || '']),
    email: (customer?.email || '').toLowerCase().trim(),
    phone: (customer?.phone || '').trim(),
    net: q.netCents,
  }))).slice(0, 32);
  const kvKey = `pending_order:${referenceId}`;

  let existing = null;
  try { const raw = await env.CACUSA_KV.get(kvKey); existing = raw ? JSON.parse(raw) : null; } catch (_) { existing = null; }
  if (existing && existing.processed) return walletSuccess(existing, allowed, { replay: true });

  // Tarjeta de regalo: reserva atómica con referencia determinística (un reintento reusa la
  // misma reserva, la DO no descuenta 2 veces).
  let gcDiscountCents = 0, gcReservationRef = null;
  if (q.gcExpectedCents > 0) {
    gcReservationRef = 'inl:' + referenceId;
    const reserved = await gcReserve(env, ctx.gcCode, q.gcExpectedCents, gcReservationRef);
    gcDiscountCents = Math.round((Number(reserved && reserved.applied) || 0) * 100);
    if (gcDiscountCents !== q.gcExpectedCents) {
      await gcRelease(env, ctx.gcCode, gcReservationRef).catch(e => console.error('gcRelease falló:', e.message));
      return jsonOk({ ok: false, code: 'TOTAL_CHANGED', error: customer?.idioma === 'en'
        ? 'Your gift card balance changed. Please review the total and try again.'
        : 'El saldo de tu tarjeta de regalo cambió. Revisa el total e intenta de nuevo.' }, allowed, 409);
    }
  }

  const label = WALLET_METHOD_LABEL[method];
  // Reintento de la misma clave (corte de red, o el pedido falló después de cobrar): se
  // reusa el registro ya guardado — conserva orderForwarded/adminOrderId/gcSettled. El
  // referenceId ya ata contenido + total, así que el pedido es el mismo.
  const reuse = existing && existing.inline && existing.inline.state !== 'declined' && existing.order;
  const pending = reuse ? existing : buildPendingOrder(ctx, {
    orderNum: newOrderNum(),
    referenceId, netCents: q.netCents,
    gcDiscountCents, gcReservationRef, cpDiscountCents: q.cpDiscountCents,
    methodNote: `Pago: ${label} (checkout)`,
  });
  pending.inline = { ...(pending.inline || {}), method, state: (reuse && pending.inline.state) || 'charging', at: new Date().toISOString() };
  // Antes de cobrar: si /pay/token se corta después de que Square cobró, el webhook
  // encuentra este registro y crea el pedido igual (mismo camino, finalizePaidOrder()).
  await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS });

  // 30 nov: antes CreatePayment cobraba un monto suelto, sin orden — Square no registraba ni
  // productos ni impuesto. Ahora primero se crea la orden (mismas líneas, descuentos por línea e
  // impuesto en `taxes` que el link de pago) y el pago se ata a ella con order_id. El contenido
  // de la orden es determinístico (sin número de pedido) para que un reintento con la misma
  // clave reciba la MISMA orden de Square. Si Square calcula otro total, NUNCA se cobra.
  const sqOrderBody = buildSquareOrder(ctx, q.priced.plan, env, referenceId, `Pago: ${label} (checkout)`);
  let sqOrderResp, sqOrderData;
  try {
    sqOrderResp = await fetch(SQUARE_ORDERS_API, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.SQUARE_ACCESS_TOKEN}`, 'Content-Type': 'application/json', 'Square-Version': SQUARE_VERSION },
      body: JSON.stringify({ idempotency_key: 'ord-' + referenceId, order: sqOrderBody }),
    });
    sqOrderData = await sqOrderResp.json().catch(() => ({}));
  } catch (e) {
    console.error('CreateOrder: error de red', referenceId, e && e.message);
    return jsonOk({ ok: false, code: 'NETWORK', retryable: true,
      error: customer?.idioma === 'en' ? 'We could not reach the payment system.' : 'No pudimos conectar con el sistema de pago.' }, allowed, 502);
  }
  const sqOrder = sqOrderData && sqOrderData.order;
  const sqOrderTotal = sqOrder && sqOrder.total_money && sqOrder.total_money.amount;
  if (!sqOrderResp.ok || !sqOrder || !sqOrder.id || sqOrderTotal !== q.netCents) {
    const codes = (Array.isArray(sqOrderData && sqOrderData.errors) ? sqOrderData.errors : []).map(e => e && e.code).filter(Boolean);
    console.error('CreateOrder: no se pudo crear o el total no coincide', sqOrderResp.status, referenceId, codes.join(','), { expected: q.netCents, square: sqOrderTotal });
    if (sqOrderResp.status >= 500 || sqOrderResp.status === 429) {
      return jsonOk({ ok: false, code: 'NETWORK', retryable: true,
        error: customer?.idioma === 'en' ? 'The payment system is not responding.' : 'El sistema de pago no responde.' }, allowed, 502);
    }
    if (gcReservationRef) await gcRelease(env, ctx.gcCode, gcReservationRef).catch(e => console.error('gcRelease falló:', e.message));
    pending.inline.state = 'declined';
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS }).catch(() => {});
    return jsonOk({ ok: false, code: 'TOTAL_CHANGED', error: customer?.idioma === 'en'
      ? 'The total changed. Please review it and try again.' : 'El total cambió. Revísalo e intenta de nuevo.' }, allowed, 409);
  }
  pending.squareOrderId = String(sqOrder.id).slice(0, 64);

  const email = String(customer?.email || '').trim();
  const payload = {
    idempotency_key: referenceId,
    source_id: sourceId,
    amount_money: { amount: q.netCents, currency: 'USD' },
    order_id: sqOrder.id,
    location_id: env.SQUARE_LOCATION_ID,
    reference_id: referenceId,
    autocomplete: true,
    note: `CACUSA ${pending.order.numero} · ${label}`.slice(0, 500),
  };
  if (verificationToken) payload.verification_token = verificationToken;
  if (email && email.length <= 255 && EMAIL_RE.test(email)) payload.buyer_email_address = email;
  if (customer?.address) {
    payload.shipping_address = {
      address_line_1: String(customer.address).slice(0, 200),
      address_line_2: customer.apto ? String(customer.apto).slice(0, 200) : undefined,
      locality: customer.city ? String(customer.city).slice(0, 100) : undefined,
      administrative_district_level_1: customer.state ? String(customer.state).slice(0, 100) : undefined,
      postal_code: customer.zip ? String(customer.zip).slice(0, 20) : undefined,
      country: /^[A-Z]{2}$/.test(String(customer.country || '')) ? customer.country : 'US',
      first_name: customer.name ? String(customer.name).slice(0, 100) : undefined,
      last_name: customer.lastname ? String(customer.lastname).slice(0, 100) : undefined,
    };
  }

  const en = customer?.idioma === 'en';
  let resp, data;
  try {
    resp = await fetch(SQUARE_PAYMENTS_API, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'Square-Version': SQUARE_VERSION,
      },
      body: JSON.stringify(payload),
    });
    data = await resp.json().catch(() => ({}));
  } catch (e) {
    // Resultado desconocido: la tienda reintenta con el MISMO token y la MISMA clave (Square
    // devuelve el pago ya creado si lo hubo). La reserva de la tarjeta de regalo se deja
    // viva: si Square sí cobró, el webhook la confirma; si no, la alarm de la DO la libera.
    console.error('CreatePayment: error de red', referenceId, e && e.message);
    return jsonOk({ ok: false, code: 'NETWORK', retryable: true,
      error: en ? 'We could not reach the payment system.' : 'No pudimos conectar con el sistema de pago.' }, allowed, 502);
  }

  const payment = data && data.payment;
  if (!resp.ok || !payment) {
    const codes = (Array.isArray(data && data.errors) ? data.errors : []).map(e => e && e.code).filter(Boolean);
    // Solo códigos y estado HTTP al log — nunca el token ni el detalle de la tarjeta.
    console.error('CreatePayment rechazado', resp.status, referenceId, codes.join(','));
    if (codes.includes('IDEMPOTENCY_KEY_REUSED')) {
      let again = null;
      try { const raw = await env.CACUSA_KV.get(kvKey); again = raw ? JSON.parse(raw) : null; } catch (_) {}
      if (again && again.processed) return walletSuccess(again, allowed, { replay: true });
      return jsonOk({ ok: false, code: 'IN_PROGRESS',
        error: en ? 'This payment is already being processed. Please wait a moment before trying again.'
                  : 'Este pago ya se está procesando. Espera un momento antes de intentar de nuevo.' }, allowed, 409);
    }
    if (resp.status >= 500 || resp.status === 429) {
      return jsonOk({ ok: false, code: 'NETWORK', retryable: true,
        error: en ? 'The payment system is not responding.' : 'El sistema de pago no responde.' }, allowed, 502);
    }
    // Rechazo definitivo (4xx): no se cobró. Se libera la tarjeta de regalo y la tienda
    // genera una clave nueva para el próximo intento.
    if (gcReservationRef) await gcRelease(env, ctx.gcCode, gcReservationRef).catch(e => console.error('gcRelease falló:', e.message));
    pending.inline.state = 'declined';
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS }).catch(() => {});
    const declineCode = codes.find(c => SQUARE_DECLINE_CODES.has(c)) || (resp.status === 402 ? 'GENERIC_DECLINE' : '');
    if (declineCode) {
      return jsonOk({ ok: false, code: 'DECLINED', reason: declineCode,
        error: en ? 'Your payment was declined.' : 'Tu pago fue rechazado.' }, allowed, 402);
    }
    return jsonOk({ ok: false, code: 'PAYMENT_ERROR',
      error: en ? 'We could not process this payment.' : 'No pudimos procesar este pago.' }, allowed, 400);
  }

  pending.squarePaymentId = String(payment.id || '').slice(0, 64);
  if (payment.status === 'FAILED' || payment.status === 'CANCELED') {
    if (gcReservationRef) await gcRelease(env, ctx.gcCode, gcReservationRef).catch(e => console.error('gcRelease falló:', e.message));
    pending.inline.state = 'declined';
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS }).catch(() => {});
    return jsonOk({ ok: false, code: 'DECLINED', reason: payment.status,
      error: en ? 'Your payment was declined.' : 'Tu pago fue rechazado.' }, allowed, 402);
  }

  // Misma reconciliación que el webhook (S05): monto, moneda y location reales.
  const paidCents = payment.amount_money?.amount;
  if (paidCents !== q.netCents || payment.amount_money?.currency !== 'USD' || payment.location_id !== env.SQUARE_LOCATION_ID) {
    console.error('CreatePayment: no coincide con lo esperado', { referenceId, expectedCents: q.netCents, paidCents, currency: payment.amount_money?.currency });
    pending.inline.state = 'mismatch';
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS }).catch(() => {});
    await notifyAdminPush('CACUSA · Pago con tarjeta sin registrar',
      `⚠ Square cobró $${((Number(paidCents) || 0) / 100).toFixed(2)} (${label}) pero no coincide con el pedido esperado ($${(q.netCents / 100).toFixed(2)}) — revisalo en Square y cárgalo a mano`, env);
    return jsonOk({ ok: false, code: 'MISMATCH',
      error: en ? 'We received your payment but could not register the order automatically. We will contact you on WhatsApp.'
                : 'Recibimos tu pago pero no pudimos registrar el pedido automáticamente. Te escribimos por WhatsApp.' }, allowed, 500);
  }

  if (payment.status !== 'COMPLETED') {
    // APPROVED/PENDING: Square todavía no lo completó. El webhook payment.updated (COMPLETED)
    // crea el pedido con este mismo registro.
    pending.inline.state = 'pending_square';
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS });
    return walletSuccess(pending, allowed, { pending: true });
  }

  pending.inline.state = 'paid';
  try {
    await finalizePaidOrder(env, kvKey, pending, referenceId);
  } catch (e) {
    // Ya se cobró: la clienta ve el éxito. El registro queda sin `processed` y el webhook
    // payment.updated (Square reintenta ante 500) termina de crear el pedido.
    console.error('finalizePaidOrder falló tras cobrar (el webhook lo reintenta):', referenceId, e.message);
    await env.CACUSA_KV.put(kvKey, JSON.stringify(pending), { expirationTtl: PENDING_TTL_SECONDS }).catch(() => {});
    return walletSuccess(pending, allowed, { orderPending: true });
  }
  return walletSuccess(pending, allowed);
}

export default {
  async fetch(request, env) {
    const url     = new URL(request.url);
    const origin  = request.headers.get('Origin') || '';
    const allowed = env.ALLOWED_ORIGIN || 'https://cacusabytaitus.com';

    // Auditoría (20 sep, F20): ninguna ruta (ni el webhook de Square, con eventos JSON
    // chicos, ni /create-payment-link, con hasta 50 items) necesita más de esto — 200KB
    // deja margen de sobra sin dejar de acotar un body arbitrariamente grande.
    if (Number(request.headers.get('content-length') || 0) > 200_000) {
      return new Response('Payload too large', { status: 413 });
    }

    // El webhook de Square no manda Origin de navegador — se autentica con la firma, no con CORS
    if (url.pathname === '/webhook') {
      if (request.method !== 'POST') return new Response('OK', { status: 200 });
      return await handleWebhook(request, env);
    }

    // ── CORS preflight ──────────────────────────────────────────────────
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(allowed) });
    }

    // ── Wave 3: pago dentro del checkout (apagado salvo config.payments.inlineWallets) ──
    if (url.pathname === '/pub/pay-config' || url.pathname === '/quote' || url.pathname === '/pay/token') {
      if (!originAllowed(request, allowed)) return jsonError('Origen no permitido', 403, allowed);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (url.pathname === '/pub/pay-config') {
        if (request.method !== 'GET') return jsonError('Method not allowed', 405, allowed);
        return await handlePayConfig(env, allowed);
      }
      if (request.method !== 'POST') return jsonError('Method not allowed', 405, allowed);
      // /quote se pide al abrir el paso 2 y al cambiar cupón/tarjeta de regalo; /pay/token
      // solo al pagar. Contadores separados en la DO (sin escrituras de KV).
      const rl = url.pathname === '/quote' ? ['payquote', 30, 600] : ['paytoken', 8, 600];
      if (!(await rateLimit(env, rl[0], ip, rl[1], rl[2]))) {
        return jsonError('Demasiados intentos. Espera unos minutos e intenta de nuevo.', 429, allowed);
      }
      let body;
      try { body = await request.json(); } catch { return jsonError('Cuerpo JSON inválido', 400, allowed); }
      if (!body || typeof body !== 'object') return jsonError('Cuerpo JSON inválido', 400, allowed);
      return url.pathname === '/quote' ? await handleQuote(body, env, allowed) : await handlePayToken(body, env, allowed);
    }

    if (request.method !== 'POST') {
      return jsonError('Method not allowed', 405, allowed);
    }

    // Rate limit por IP antes de parsear el body: 8 cada 10 min.
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!(await rateLimit(env, 'paylink', ip, 8, 600))) {
      return jsonError('Demasiados intentos. Espera unos minutos e intenta de nuevo.', 429, allowed);
    }

    // ── Parse body ──────────────────────────────────────────────────────
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonError('Cuerpo JSON inválido', 400, allowed);
    }

    return await handleCreatePaymentLink(body, env, allowed);
  }
};

// ── Helpers ────────────────────────────────────────────────────────────────
function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

// 7 dic: código opcional para que la tienda reaccione (INTL_SHIP_UNAVAILABLE → WhatsApp,
// SHIPPING_CHANGED → vuelve a mostrar el envío).
function priceErrorExtra(r) {
  if (!r || !r.code) return undefined;
  return r.shippingCents != null ? { code: r.code, shippingCents: r.shippingCents } : { code: r.code };
}
function jsonError(msg, status, origin, extra) {
  return new Response(JSON.stringify({ error: msg, ...(extra || {}) }), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
  });
}
