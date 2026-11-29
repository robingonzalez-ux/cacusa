/**
 * Cacusa Backup Worker — respaldo diario de Firebase + Cloudflare KV a R2.
 * Deploy to Cloudflare Workers as: cacusa-backup.facturacioncacusa.workers.dev
 *
 * Por qué existe:
 *   Ni Firebase Realtime Database (suscriptoras de Cacusa Lovers, reseñas) ni Cloudflare
 *   KV (pedidos, gift cards, cupones) tienen ningún respaldo — a diferencia de
 *   data/products.json y el código de los Workers, que ya están cubiertos por el
 *   historial de git. KV además no tiene versionado ni papelera de reciclaje: un
 *   `delete` o un `put` que pisa un valor es irreversible. Este Worker es la única red
 *   de seguridad para esos dos.
 *
 *   Los backups van a un bucket R2 PRIVADO (nunca al repo de GitHub — ese repo es
 *   público, cualquier rama incluida workers-src es legible por cualquiera aunque
 *   GitHub Pages no la sirva como sitio; guardar ahí datos de clientas los expondría).
 *
 * Ningún Worker existente tiene a la vez acceso a Firebase y al binding de KV sin
 * ampliar su superficie de secretos fuera de su propósito actual (cacusa-admin y
 * cacusa-square tienen CACUSA_KV pero no Firebase; cacusa-lovers-webhook tiene Firebase
 * pero no KV) — por eso este es un Worker aparte, chico y de un solo propósito.
 *
 * Environment variables (Secrets in CF Dashboard):
 *   FB_DB_SECRET      — MISMO valor que ya tiene el Worker cacusa-lovers-webhook.
 *   FB_DB_URL         — MISMO valor (https://cacusa-pos-default-rtdb.firebaseio.com).
 *   ORDER_INGEST_KEY  — MISMO valor que los otros 3 Workers. Se usa para avisarle a
 *                       cacusa-admin (vía POST /push/notify) que un backup falló — sin
 *                       este secret, la alerta simplemente no se envía (el backup en sí
 *                       no depende de esto, solo la notificación de fallo).
 *   BACKUP_TRIGGER_KEY — nuevo, generar un valor random largo. Autentica a un humano
 *                       (vos, o una sesión de Claude) llamando POST /run o GET /status a
 *                       mano — NO es Worker-a-Worker como ORDER_INGEST_KEY, es un
 *                       secreto operativo tuyo. Nunca lo comparte con otro Worker.
 *
 * Bindings (Cloudflare → Settings → Bindings):
 *   CACUSA_KV  — el namespace EXISTENTE, el mismo que ya usan cacusa-admin/cacusa-square.
 *   BACKUP_R2  — bucket R2 nuevo, privado (crear "cacusa-backups", NO activar "Public
 *                access" en su configuración).
 *
 * Cron Trigger (Cloudflare → cacusa-backup → Triggers → Cron Triggers):
 *   0 9 * * *  (09:00 UTC = 04:00 Ecuador) — diario. Volumen de escritura bajo (no hay
 *   pedidos/suscriptoras por minuto), perder hasta 24h en el peor caso es aceptable a
 *   este tamaño de negocio; semanal dejaría una ventana de pérdida demasiado grande.
 *
 * Retención (Cloudflare → bucket cacusa-backups → Settings → Object Lifecycle Rules):
 *   Regla sobre el prefijo "backups/": borrar objetos con más de 90 días. Configurable
 *   desde el dashboard sin tocar código. NO debe aplicar a "_status.json" (vive en la
 *   raíz del bucket, fuera del prefijo "backups/", justamente para que la regla nunca
 *   lo toque).
 *
 * Rutas (nunca las llama un navegador — sin CORS, sin origin-check):
 *   POST /run     → dispara un backup manual on-demand (autenticado con BACKUP_TRIGGER_KEY)
 *   GET  /status  → resultado de la última corrida (mismo secret)
 *
 * ──────────────────────────────────────────────────────────────────────────────────
 * RESTAURACIÓN (manual, deliberada — nunca automática desde este Worker):
 *
 * 1. Cloudflare Dashboard → R2 → bucket cacusa-backups → carpeta backups/ → identificar
 *    el objeto correcto por fecha (el ÚLTIMO ANTES del incidente, no necesariamente el
 *    más reciente) → Download.
 *
 * 2. Abrir el JSON descargado. Estructura: { version, generatedAt, trigger,
 *    firebase: {...}, kv: {...} }.
 *
 * 3. Restaurar Firebase — elegir el alcance más chico posible:
 *
 *    a) Un solo registro (recomendado, más quirúrgico):
 *       PATCH ${FB_DB_URL}/cacusa_lovers/<key>.json?auth=${FB_DB_SECRET}
 *       body = backup.firebase.cacusa_lovers[<key>]
 *
 *    b) Una rama completa (ej. si se corrompió toda cacusa_reviews):
 *       PUT ${FB_DB_URL}/cacusa_reviews.json?auth=${FB_DB_SECRET}
 *       body = backup.firebase.cacusa_reviews
 *
 *    c) Todo el árbol (ÚLTIMO recurso, destructivo — pisa TODO lo escrito después de
 *       generatedAt). Antes de hacerlo, correr POST /run en este mismo Worker para
 *       respaldar el estado actual (aunque esté roto), por si hace falta algo de ahí
 *       después:
 *       PUT ${FB_DB_URL}/.json?auth=${FB_DB_SECRET}
 *       body = backup.firebase
 *
 * 4. Restaurar KV — por cada key en backup.kv.orders / .giftcards / .coupons /
 *    .webauthnCredentials / .leads / .loversShipIndex / .couponUsage / .uspsLabels /
 *    .loversLote / .loversShipInvoice / .loversInvoices / .mktUnsub / .mktCampaigns
 *    (valores planos, misma condición):
 *       env.CACUSA_KV.put(key, typeof value === 'string' ? value : JSON.stringify(value))
 *    (la key ya viene completa, ej. "order:1042" o "lead:cliente@correo.com" — poner
 *    tal cual). OJO (F19, 20 sep): loversShipIndex guarda un STRING plano (el código
 *    ENVIO... tal cual, no JSON) — hacer JSON.stringify(value) sin la condición de
 *    arriba le agrega comillas literales que no tenía el valor original en KV, y esa
 *    key deja de funcionar en la comparación real (admin-worker.js la lee con
 *    env.CACUSA_KV.get() esperando el código plano). El resto de los prefijos SÍ son
 *    JSON de verdad, así que la condición no les cambia nada. Para surcharges/markets
 *    (siguen siendo un solo blob cada uno):
 *       env.CACUSA_KV.put('surcharges', JSON.stringify(backup.kv.surcharges)), etc.
 *
 *    IMPORTANTE: si se restauran keys order:* o lead:*, borrar después la caché
 *    correspondiente (env.CACUSA_KV.delete('orders_cache') / .delete('leads_cache')) —
 *    si no, el panel admin sigue sirviendo la caché vieja hasta que algo la reconstruya
 *    (handleLoad/handleLeadList en admin-worker.js solo reconstruyen la caché cuando
 *    orders_cache/leads_cache NO existen).
 *
 *    El dashboard de Cloudflare permite editar keys de KV una por una (Workers → KV →
 *    namespace → buscar key) — para restaurar muchas de una, considerar un endpoint
 *    POST /restore/kv en este Worker (no construido todavía — YAGNI, solo agregarlo si
 *    un incidente real demuestra que restaurar a mano es demasiado lento).
 * ──────────────────────────────────────────────────────────────────────────────────
 */

const ADMIN_WORKER_URL = 'https://cacusa-admin.facturacioncacusa.workers.dev';
const STATUS_KEY = '_status.json'; // raíz del bucket, fuera de backups/ — la lifecycle rule no lo toca

// Cloudflare bloquea que un Worker le haga fetch() a otro Worker de la misma cuenta usando
// su URL *.workers.dev (error 1042, "This request could not be routed"). El Service Binding
// ADMIN_WORKER (Cloudflare → cacusa-backup → Settings → Bindings → Add → Service binding →
// apunta a cacusa-admin) enruta la llamada directo entre Workers sin pasar por ese límite.
// Si el binding todavía no está configurado, cae de vuelta al fetch() normal — que es
// justamente el que dispara el 1042, así que hasta configurarlo estas llamadas siguen
// fallando. Mismo patrón que adminFetch() en square-payment-worker.js.
function adminFetch(env, path, options) {
  const url = `${ADMIN_WORKER_URL}${path}`;
  return env.ADMIN_WORKER ? env.ADMIN_WORKER.fetch(url, options) : fetch(url, options);
}

// ── Avisa a cacusa-admin para que mande la notificación push — best-effort, nunca
// bloquea el flujo si falla. Copiado tal cual del mismo patrón en lovers-webhook-worker.js.
async function notifyAdminPush(title, body, env) {
  if (!env.ORDER_INGEST_KEY) {
    console.error('notifyAdminPush: ORDER_INGEST_KEY no está configurado en este Worker — la notificación no se envía.');
    return;
  }
  try {
    const r = await adminFetch(env, '/push/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-Ingest-Key': env.ORDER_INGEST_KEY },
      body: JSON.stringify({ title, body, url: 'https://admin.cacusabytaitus.com/', tag: 'cacusa-backup', urgency: 'high' }),
    });
    if (!r.ok) console.error('push/notify failed:', r.status, await r.text().catch(() => ''));
  } catch (e) {
    console.error('push/notify error:', e.message);
  }
}

// ── Limpia cualquier secreto que pueda venir dentro de un mensaje de error antes de
// guardarlo en _status.json, loguearlo, o —sobre todo— mandarlo por push al celular de
// Tita/Robin. exportFirebase() llama a una URL que lleva `?auth=${FB_DB_SECRET}`: si el
// runtime alguna vez incluye esa URL en el mensaje de la excepción (pasa con varios
// errores de fetch), el secreto de la base de datos terminaría viajando a un servicio
// de push de terceros y quedando escrito en el bucket de backups. ────────────────────
function scrubSecrets(msg) {
  return String(msg == null ? '' : msg)
    .replace(/([?&](?:auth|key|token|secret)=)[^&\s"')]+/gi, '$1***')
    .slice(0, 300);
}

function safeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function isAuthorized(request, env) {
  return !!env.BACKUP_TRIGGER_KEY && safeEqual(request.headers.get('x-backup-key') || '', env.BACKUP_TRIGGER_KEY);
}
function json(data, status) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

// ── Firebase completo, un solo llamado (árbol chico — texto corto, nada de fotos) ──
async function exportFirebase(env) {
  const r = await fetch(`${env.FB_DB_URL}/.json?auth=${env.FB_DB_SECRET}`);
  if (!r.ok) throw new Error('Firebase export ' + r.status);
  return r.json();
}

// ── KV: mismo patrón de paginación por prefijo ya usado en admin-worker.js (listAllOrders) ──
// 12 oct (plan gratis): cada ejecución tiene un tope de 1.000 operaciones de KV — leer
// llave por llave hacía fallar el respaldo entero al pasar ~1.000 llaves entre todos los
// prefijos (pedidos + leads + cupones usados + guías...). La lectura en bloque del
// binding (get con un arreglo, hasta 100 llaves) cuenta como 1 operación; si el runtime
// no la soportara, cae a una por una. Las guías (PDF) van de a pocas por el tamaño.
async function listKvPrefix(env, prefix, chunk = 100) {
  const keys = [];
  let cursor;
  do {
    const page = await env.CACUSA_KV.list({ prefix, cursor, limit: 1000 });
    for (const k of page.keys) keys.push(k.name);
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  const out = {};
  const keep = (k, raw) => { if (raw != null) { try { out[k] = JSON.parse(raw); } catch (_) { out[k] = raw; } } };
  for (let i = 0; i < keys.length; i += chunk) {
    const part = keys.slice(i, i + chunk);
    let res = null;
    if (part.length > 1) { try { res = await env.CACUSA_KV.get(part); } catch (_) { res = null; } }
    if (res instanceof Map) { for (const k of part) keep(k, res.get(k)); }
    else { for (const k of part) keep(k, await env.CACUSA_KV.get(k)); }
  }
  return out;
}
async function getKvValue(env, key) {
  const raw = await env.CACUSA_KV.get(key);
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch (_) { return raw; }
}

// Prefijos/llaves respaldadas: pedidos, gift cards, cupones, credenciales WebAuthn,
// leads (10% del popup + carritos abandonados — una llave por email, mismo esquema que
// pedidos desde el 16 sep), el índice teléfono→código de envío gratis de Lovers, las
// marcas de "cupón ya usado por esta persona" (cpused:*, ver más abajo por qué SÍ se
// respalda), y las 2 llaves sueltas de config. Deliberadamente excluido: orders_cache/
// leads_cache (se reconstruyen solas) y lo que de verdad es rate-limit/challenge de TTL
// corto (loginrl:, leadrl:, leadcancelrl:, wac:, walc:, refmonth: — 40 días, idem: — 1
// día, push:) — ruido regenerable, no datos de negocio.
//
// Auditoría externa (19 sep, ronda nueva): `loversship:<últimos 7 dígitos>` — a
// diferencia de las keys de arriba, SÍ es dato de negocio permanente (sin TTL): es el
// único camino para encontrar y desactivar el cupón ENVIO... de una suscriptora al
// cancelar (ver loversShippingCode()/loversShipIndexKey() en admin-worker.js). El
// cupón en sí ya se respalda bajo coupon:, pero sin este índice una restauración
// dejaría la desactivación automática rota para esa suscriptora — se agrega.
//
// Auditoría (20 sep, F18): `cpused:*` (admin-worker.js, anti-reuso de cupón por
// teléfono/email) NO es de TTL corto — su expirationTtl real es de 1 AÑO (31536000s),
// no "ruido regenerable" como decía este comentario antes de agruparlo con refmonth:/
// idem:. Perderlo en una restauración reabriría esa ventana de reuso para cualquiera
// que ya hubiera gastado un cupón dentro del último año — se agrega al export.
//
// 26 sep: `label:*` — el PDF de la guía USPS salió de order:/orders_cache a su propia
// llave (límite de 25 MB de KV); sin esto una restauración dejaría los pedidos con
// labelStored:true pero sin la guía.
//
// 11 oct: marcadores de Cacusa Lovers — `loverslote:` (1 caja por suscriptora por lote
// mensual), `lovershipinvoice:` (pedidos de envío creados por pago, antes del lote) y
// `loversinv:` (factura del ciclo ya creada). Sin ellos, después de una restauración la
// tarea diaria volvería a crear cajas/facturas ya hechas — duplicados reales.
//
// 13 oct: marketing por correo — `mktunsub:` (quién se dio de baja; perderlo volvería a
// mandarles promociones a personas que pidieron no recibirlas) y `mktcamp:` (campañas con
// su progreso; sin él una campaña a medias se reenviaría desde el principio).
//
// 22 nov: inventario — `stock:<idProducto>` (unidades de cada pieza; una llave sin valor
// vale 1). Es el único lugar donde vive el stock: perderlo obligaría a contar todo de nuevo.
// `stock_soldout` NO se respalda: es una lista derivada que /stock/list reconstruye sola.
// También `identify:refs` (huellas de las fotos reales para "Identificar por foto"; una
// sola llave): se podrían volver a tomar, pero cuesta tiempo. No hay fotos, solo números.
// 27 nov: `admin_costs` (costo privado de cada pieza + margen; una sola llave).
// Wave 3: `crm:` (notas/etiquetas privadas de clientas), `bis:` + `bis_index` (quién espera el aviso
// de "volvió") y `admin_reorder` (punto de reposición por pieza).
async function exportKv(env) {
  const [orders, giftcards, coupons, webauthnCredentials, leads, loversShipIndex, couponUsage, uspsLabels, loversLote, loversShipInvoice, loversInvoices, mktUnsub, mktCampaigns, stock, surcharges, markets, identifyRefs, adminCosts, crmNotes, backInStock, backInStockIndex, adminReorder] = await Promise.all([
    listKvPrefix(env, 'order:'),
    listKvPrefix(env, 'gc:'),
    listKvPrefix(env, 'coupon:'),
    listKvPrefix(env, 'wacred:'),
    listKvPrefix(env, 'lead:'),
    listKvPrefix(env, 'loversship:'),
    listKvPrefix(env, 'cpused:'),
    listKvPrefix(env, 'label:', 10),
    listKvPrefix(env, 'loverslote:'),
    listKvPrefix(env, 'lovershipinvoice:'),
    listKvPrefix(env, 'loversinv:'),
    listKvPrefix(env, 'mktunsub:'),
    listKvPrefix(env, 'mktcamp:', 10),
    listKvPrefix(env, 'stock:'),
    getKvValue(env, 'surcharges'),
    getKvValue(env, 'markets'),
    getKvValue(env, 'identify:refs'),
    getKvValue(env, 'admin_costs'),
    listKvPrefix(env, 'crm:'),
    listKvPrefix(env, 'bis:'),
    getKvValue(env, 'bis_index'),
    getKvValue(env, 'admin_reorder'),
  ]);
  return { orders, giftcards, coupons, webauthnCredentials, leads, loversShipIndex, couponUsage, uspsLabels, loversLote, loversShipInvoice, loversInvoices, mktUnsub, mktCampaigns, stock, surcharges, markets, identifyRefs, adminCosts, crmNotes, backInStock, backInStockIndex, adminReorder };
}

function backupKey(iso, trigger) {
  return `backups/${iso.replace(/[:.]/g, '-')}${trigger === 'manual' ? '-manual' : ''}.json`;
}

async function writeStatus(env, result) {
  await env.BACKUP_R2.put(STATUS_KEY, JSON.stringify(result), { httpMetadata: { contentType: 'application/json' } });
}
async function readStatus(env) {
  const obj = await env.BACKUP_R2.get(STATUS_KEY);
  if (!obj) return null;
  return obj.json();
}

async function fail(env, stage, error, startedAt, meta) {
  const result = {
    ok: false, stage, error: scrubSecrets((error && error.message) || error),
    startedAt, finishedAt: new Date().toISOString(), trigger: meta.trigger,
  };
  console.error('cacusa-backup failed:', stage, result.error);
  await writeStatus(env, result).catch(() => {});
  await notifyAdminPush('Backup CACUSA falló', `Etapa: ${stage}. ${result.error}`.slice(0, 200), env);
  return result;
}

// ── Arma Firebase, después KV, y solo escribe a R2 si AMBAS partes salieron bien —
// mejor no tener el backup de hoy que tener uno incompleto que parece completo. ──────
async function runBackup(env, meta) {
  const startedAt = new Date().toISOString();

  let firebase;
  try { firebase = await exportFirebase(env); }
  catch (e) { return fail(env, 'firebase', e, startedAt, meta); }

  let kv;
  try { kv = await exportKv(env); }
  catch (e) { return fail(env, 'kv', e, startedAt, meta); }

  const payload = { version: 1, generatedAt: startedAt, trigger: meta.trigger, firebase, kv };
  const body = JSON.stringify(payload);
  const key = backupKey(startedAt, meta.trigger);
  try {
    await env.BACKUP_R2.put(key, body, { httpMetadata: { contentType: 'application/json' } });
  } catch (e) { return fail(env, 'r2-put', e, startedAt, meta); }

  const result = { ok: true, key, bytes: body.length, startedAt, finishedAt: new Date().toISOString(), trigger: meta.trigger };
  await writeStatus(env, result).catch(() => {});
  return result;
}

export default {
  // Cloudflare no reintenta automáticamente un scheduled() que falla (a diferencia de
  // Queues) — la notificación push de fail() es la única red de seguridad.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runBackup(env, { trigger: 'cron' }));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/run') {
      // Límite por IP — mismo patrón que ya usan los endpoints públicos de
      // admin-worker.js. Este era el único endpoint del sistema sin uno, y cada
      // llamada exporta Firebase entero + KV y escribe un objeto nuevo en R2: sin
      // tope, quien tuviera la clave (o cualquiera, a fuerza de intentos) podía
      // dispararlo en loop y llenar el bucket. 5/hora alcanza de sobra para un
      // backup manual; el cron diario no pasa por acá.
      // 12 oct (plan gratis): el contador va DESPUÉS de la clave — antes iba antes y cada
      // intento sin clave gastaba una de las 1.000 escrituras diarias de KV de la cuenta.
      // BACKUP_TRIGGER_KEY es un valor random largo: adivinarlo no es un riesgo real.
      if (!isAuthorized(request, env)) return json({ error: 'No permitido' }, 403);
      if (env.CACUSA_KV) {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        const rlKey = `bkrl:${ip}`;
        const rlCount = parseInt((await env.CACUSA_KV.get(rlKey)) || '0', 10);
        if (rlCount >= 5) return json({ error: 'Demasiadas solicitudes. Intenta más tarde.' }, 429);
        await env.CACUSA_KV.put(rlKey, String(rlCount + 1), { expirationTtl: 3600 });
      }
      const result = await runBackup(env, { trigger: 'manual' });
      return json(result, result.ok ? 200 : 500);
    }

    if (request.method === 'GET' && url.pathname === '/status') {
      if (!isAuthorized(request, env)) return json({ error: 'No permitido' }, 403);
      const status = await readStatus(env);
      return json(status || { error: 'Sin backups todavía' }, status ? 200 : 404);
    }

    return json({ error: 'Not found' }, 404);
  },
};
