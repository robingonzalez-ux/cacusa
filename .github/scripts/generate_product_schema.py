#!/usr/bin/env python3
"""
Genera el bloque estático de JSON-LD (schema.org Product) para cada producto
disponible, a partir de data/products.json, y lo inyecta directo en el HTML
de ui_kits/store/index.html y en/ui_kits/store/index.html — entre los
marcadores STATIC_PRODUCT_SCHEMA:START/END.

Por qué existe: antes, el schema de producto solo se generaba con JavaScript
cuando alguien abría el modal de un producto (_injectProductSchema en el
propio index.html) — un bot que no ejecuta JS nunca lo veía. Este script
corre en un GitHub Action (.github/workflows/product-schema.yml) cada vez
que cambia data/products.json, así el HTML servido por GitHub Pages ya
trae el schema de los productos disponibles sin depender de que se
ejecute JavaScript.

No edites a mano el bloque entre los marcadores — se sobreescribe solo.
"""
import json
import re
import sys
import unicodedata
from datetime import date
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
PRODUCTS_JSON = ROOT / "data" / "products.json"
BASE_URL = "https://cacusabytaitus.com"
REVIEWS_URL = "https://cacusa-pos-default-rtdb.firebaseio.com/cacusa_reviews.json"
SURCHARGES_URL = "https://cacusa-admin.facturacioncacusa.workers.dev/pub/surcharges"
PUB_REVIEWS_URL = "https://cacusa-admin.facturacioncacusa.workers.dev/pub/reviews"
STOCK_URL = "https://cacusa-admin.facturacioncacusa.workers.dev/pub/stock"
ORG_ID = f"{BASE_URL}/#organization"
CI_USER_AGENT = "Mozilla/5.0 (compatible; cacusa-ci/1.0; +https://cacusabytaitus.com)"

MARKER_START = "<!-- STATIC_PRODUCT_SCHEMA:START -->"
MARKER_END = "<!-- STATIC_PRODUCT_SCHEMA:END -->"

TARGETS = [
    {"path": ROOT / "ui_kits" / "store" / "index.html", "store_path": "/ui_kits/store/", "lang": "es"},
    {"path": ROOT / "en" / "ui_kits" / "store" / "index.html", "store_path": "/en/ui_kits/store/", "lang": "en"},
]

# Política de envíos/devoluciones — reales, no inventadas (ver envios.html /
# devoluciones.html). Todos los números vienen de config.shipping (mismo bloque
# que ya edita el admin en la pestaña "Envíos") — antes handling/transit estaban
# escritos acá directo, desconectados de lo que el sitio dice de verdad; el 14
# sep se movieron a config para que sea un solo lugar el que hay que actualizar.
# Los valores por defecto (si config.shipping no trajera algún campo) son los
# mismos que ya usa el sitio: 5-10 días de preparación, 1-2 de tránsito en
# Ecuador, 2-5 en Estados Unidos.
FREE_SHIPPING_THRESHOLD = [90.0]  # lo actualiza build_shipping_details() con config.shipping.freeThreshold


STOCK_HANDLING_DAYS = (1, 3)  # piezas en stock: envios.html y la ficha ("sale en 1 a 3 días hábiles")


def build_shipping_details(shipping_cfg, free=False, personalized=False):
    """free=True: la misma política con shippingRate 0 (wave 3: una pieza que sola ya supera el
    umbral de envío gratis — config.shipping.freeThreshold — se envía gratis)."""
    try:
        FREE_SHIPPING_THRESHOLD[0] = float(shipping_cfg.get("freeThreshold", 90))
    except (TypeError, ValueError):
        FREE_SHIPPING_THRESHOLD[0] = 90.0
    cost = 0.0 if free else float(shipping_cfg.get('cost', 10))
    rate = {"@type": "MonetaryAmount", "value": f"{cost:.2f}", "currency": "USD"}
    handling = {
        "@type": "QuantitativeValue",
        # 25 dic: los 5–10 días son solo de las piezas personalizadas; antes se publicaban para todas y
        # Google/IA creían que una pieza en stock tardaba el triple. Espejo de _seoShippingDetails (app.js).
        "minValue": int(shipping_cfg.get("handlingDaysMin", 5)) if personalized else STOCK_HANDLING_DAYS[0],
        "maxValue": int(shipping_cfg.get("handlingDaysMax", 10)) if personalized else STOCK_HANDLING_DAYS[1],
        "unitCode": "DAY",
    }
    return [
        {
            "@type": "OfferShippingDetails",
            "shippingRate": rate,
            "shippingDestination": {"@type": "DefinedRegion", "addressCountry": "EC"},
            "deliveryTime": {
                "@type": "ShippingDeliveryTime",
                "handlingTime": handling,
                "transitTime": {
                    "@type": "QuantitativeValue",
                    "minValue": int(shipping_cfg.get("transitDaysEcMin", 1)),
                    "maxValue": int(shipping_cfg.get("transitDaysEcMax", 2)),
                    "unitCode": "DAY",
                },
            },
        },
        {
            "@type": "OfferShippingDetails",
            "shippingRate": rate,
            "shippingDestination": {"@type": "DefinedRegion", "addressCountry": "US"},
            "deliveryTime": {
                "@type": "ShippingDeliveryTime",
                "handlingTime": handling,
                "transitTime": {
                    "@type": "QuantitativeValue",
                    "minValue": int(shipping_cfg.get("transitDaysUsMin", 2)),
                    "maxValue": int(shipping_cfg.get("transitDaysUsMax", 5)),
                    "unitCode": "DAY",
                },
            },
        },
    ]


# Solo defecto de fábrica, 48h, reparación/reemplazo sin costo (no reembolso en
# dinero) — ver devoluciones.html. MerchantReturnFiniteReturnWindow + 2 días es
# la representación más fiel que permite el vocabulario de schema.org para una
# ventana de 48h; ExchangeRefund refleja que es reparación/reemplazo, no dinero.
# El vocabulario no tiene una categoría "solo defectos" (MerchantReturnNotPermitted
# sería falso, ya que SÍ se acepta por defecto de fábrica) — hallazgo SEO-07 (19
# sep): merchantReturnLink es el mecanismo que schema.org sí ofrece para este
# matiz, enlazando a la política completa en vez de forzar una categoría fija.
RETURN_POLICY = {
    "@type": "MerchantReturnPolicy",
    "applicableCountry": ["EC", "US"],
    "returnPolicyCategory": "https://schema.org/MerchantReturnFiniteReturnWindow",
    "merchantReturnDays": 2,
    "returnMethod": "https://schema.org/ReturnByMail",
    "returnFees": "https://schema.org/FreeReturn",
    "refundType": "https://schema.org/ExchangeRefund",
    "merchantReturnLink": "https://cacusabytaitus.com/devoluciones.html",
}


def fetch_pub_reviews():
    """Wave 1: reseñas desde el Worker (GET /pub/reviews) — ya vienen SOLO las aprobadas,
    agrupadas por producto ({ok, byProduct:{id:{avg,count,items:[{name,rating,comment,date,lang}]}}}).
    Se devuelven con la misma forma que la lectura de Firebase ({id: {clave: reseña}}), con
    approved=True, para que build_review_fields() no cambie. None si el Worker no responde,
    no tiene la ruta todavía (404/405) o la respuesta no tiene la forma esperada."""
    try:
        req = urllib.request.Request(PUB_REVIEWS_URL, method="GET",
                                     headers={"Origin": BASE_URL, "User-Agent": CI_USER_AGENT})
        with urllib.request.urlopen(req, timeout=10) as r:
            data = json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        print(f"Aviso: /pub/reviews no respondió ({e}) — se leen las reseñas de Firebase.")
        return None
    by = data.get("byProduct") if isinstance(data, dict) and data.get("ok") is True else None
    if not isinstance(by, dict):
        print("Aviso: /pub/reviews con forma inesperada — se leen las reseñas de Firebase.")
        return None
    out = {}
    for pid, entry in by.items():
        items = entry.get("items") if isinstance(entry, dict) else None
        if not isinstance(items, list):
            continue
        out[str(pid)] = {f"r{i}": {**it, "approved": True} for i, it in enumerate(items) if isinstance(it, dict)}
    return out


def fetch_reviews_by_product():
    """Primero el Worker (fetch_pub_reviews); si falla, Firebase como antes."""
    pub = fetch_pub_reviews()
    if pub is not None:
        return pub
    return fetch_reviews_firebase()


def fetch_reviews_firebase():
    """Reseñas reales desde Firebase (lectura pública, sin credenciales — mismo
    endpoint que ya usa el JS del cliente). Best-effort: si Firebase no responde,
    no debe romper la regeneración de precios/nombres de TODOS los productos —
    los productos simplemente quedan sin aggregateRating/review por esta corrida."""
    try:
        with urllib.request.urlopen(REVIEWS_URL, timeout=10) as r:
            data = json.loads(r.read().decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        print(f"Aviso: no se pudieron traer reseñas de Firebase ({e}) — se omite aggregateRating/review esta corrida.")
        return {}


def parse_rating(v):
    """Rating de una reseña pública (sin validar en Firebase): número 1..5 o None si no sirve."""
    try:
        r = float(v)
    except (TypeError, ValueError):
        return None
    if r != r or r in (float("inf"), float("-inf")):
        return None
    return max(1.0, min(5.0, r))


def build_review_fields(product_id, reviews_by_product):
    reviews = reviews_by_product.get(str(product_id))
    if not isinstance(reviews, dict) or not reviews:
        return None
    # Solo reseñas aprobadas. `approved is not False` en vez de `is True` a propósito:
    # las reseñas anteriores a la moderación no tienen el campo y deben seguir contando.
    # Esto es lo que publica las estrellas que Google puede mostrar en sus resultados,
    # así que no puede alimentarse de reseñas que todavía nadie revisó.
    approved = [rv for rv in reviews.values()
                if isinstance(rv, dict) and rv.get("approved") is not False]
    # Rating ausente cuenta como 5 (como antes); inválido (texto, NaN) se descarta
    rated = [(rv, parse_rating(rv.get("rating", 5))) for rv in approved]
    rated = [(rv, rt) for rv, rt in rated if rt is not None]
    if not rated:
        return None
    ratings = [rt for _, rt in rated]
    avg = sum(ratings) / len(ratings)
    items = sorted(rated, key=lambda x: str(x[0].get("date", "")), reverse=True)
    review_list = [
        {
            "@type": "Review",
            "author": {"@type": "Person", "name": rv.get("name") or "Anónimo"},
            "reviewRating": {"@type": "Rating", "ratingValue": f"{rt:g}", "bestRating": "5", "worstRating": "1"},
            "reviewBody": rv.get("comment", ""),
            "datePublished": rv.get("date", ""),
        }
        for rv, rt in items[:5]
    ]
    return {
        "aggregateRating": {
            "@type": "AggregateRating",
            "ratingValue": f"{avg:.1f}",
            "reviewCount": len(ratings),
            "bestRating": "5",
            "worstRating": "1",
        },
        "review": review_list,
    }


def fetch_surcharges():
    """Barrido SEO (19 sep): el precio publicado en este schema estático venía SIEMPRE del
    precio base de data/products.json, sin saber si ese producto tiene activo el recargo del
    4% con tarjeta (esa bandera vive en Cloudflare KV, no en git — la activa/desactiva Tita/
    Robin desde el panel admin). Resultado real detectado en auditoría: un producto de $22
    con recargo activo se mostraba a $22.88 en la tienda y en el JSON-LD que arma el propio
    JS (_injectProductSchema), pero este script seguía publicando $22 — dos precios
    distintos para el mismo producto. /pub/surcharges es de lectura pública (el navegador
    la llama sin sesión) — no hace falta ningún secret nuevo, solo el mismo header Origin
    que ya manda cualquier navegador real."""
    try:
        req = urllib.request.Request(
            SURCHARGES_URL, data=b"{}", method="POST",
            headers={"Content-Type": "application/json", "Origin": BASE_URL,
                     # Cloudflare rechaza (403, error 1010) el User-Agent por defecto de urllib.
                     "User-Agent": CI_USER_AGENT},
        )
        with urllib.request.urlopen(req, timeout=10) as r:
            data = json.loads(r.read().decode("utf-8"))
        surcharges = data.get("surcharges")
        return surcharges if isinstance(surcharges, dict) else {}
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        print(f"Aviso: no se pudieron traer los recargos activos ({e}) — se publica el precio base sin recargo esta corrida.")
        return {}


def fetch_sold_out():
    """Wave 3: el stock vive en el Worker (KV), no en products.json — antes el JSON-LD publicaba
    InStock para una pieza agotada por stock. GET /pub/stock devuelve {soldOut:[ids]} (solo ids,
    nunca cantidades), mismo patrón/User-Agent que /pub/surcharges. Best-effort: si no responde,
    se usa solo available del catálogo (como antes)."""
    try:
        req = urllib.request.Request(STOCK_URL, method="GET", headers={"Origin": BASE_URL, "User-Agent": CI_USER_AGENT})
        with urllib.request.urlopen(req, timeout=10) as r:
            data = json.loads(r.read().decode("utf-8"))
        sold = data.get("soldOut") if isinstance(data, dict) else None
        if not isinstance(sold, list):
            print("Aviso: /pub/stock con forma inesperada — se usa solo available del catálogo.")
            return set()
        return {str(x) for x in sold}
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        print(f"Aviso: /pub/stock no respondió ({e}) — se usa solo available del catálogo.")
        return set()


def apply_sold_out(products, sold_out):
    """Copia de la lista con available False en los ids agotados por stock (como _applySoldOut del JS)."""
    if not sold_out:
        return products
    return [({**p, "available": False} if str(p.get("id")) in sold_out else p) for p in products]


def price_valid_until(today=None):
    """31 dic del año siguiente: estable (no cambia el JSON-LD de 200 páginas cada día) y siempre
    en el futuro. Los precios reales se vuelven a publicar en cada cambio de catálogo."""
    today = today or date.today()
    return f"{today.year + 1}-12-31"


PRICE_VALID_FROM_FALLBACK = "2026-01-01"


def price_valid_from(p):
    """validFrom del Offer (Google lo pide como recomendado). Estable: el id del producto que crea el
    panel es Date.now() en ms, así que su fecha es la de alta; los ids viejos/cortos (1, 2…) usan una
    fecha fija. Nunca depende de "hoy" (no cambia el JSON-LD de 200 páginas cada día). Debe dar lo
    mismo que _priceValidFrom() en app.js ES/EN."""
    try:
        pid = int(p.get("id"))
    except (TypeError, ValueError):
        return PRICE_VALID_FROM_FALLBACK
    import time
    if 1_500_000_000_000 <= pid <= int(time.time() * 1000):
        return time.strftime("%Y-%m-%d", time.gmtime(pid / 1000))
    return PRICE_VALID_FROM_FALLBACK


def js_round2(x):
    """Replica Math.round(x*100)/100 de JS (redondeo half-up), no el round() de Python
    (banker's rounding) — tienen que dar exactamente el mismo centavo que ve la clienta."""
    import math
    return math.floor(x * 100 + 0.5) / 100


def card_price(base):
    """Precio con tarjeta (decisión de Robin, 30 nov): base × 1.04 redondeado al DÓLAR ENTERO,
    mitad hacia arriba (22.88 → 23, 20.80 → 21, 29.12 → 29, 130.00 → 130). Réplica exacta de
    cardPrice() de la copia compartida en ui_kits/store/app.js y los 2 Workers — en centavos
    enteros, porque en coma flotante 18.75 × 1.04 (= 19.50, el borde) y 21.5 × 1.04 son trampas."""
    import math
    try:
        cents = math.floor(float(base) * 100 + 0.5)  # = Math.round(base * 100) de JS
    except (TypeError, ValueError):
        return 0
    if cents <= 0:
        return 0
    return (cents * 104 + 5000) // 10000


def priced(p, surcharges):
    """Precio que realmente ve la clienta ahora mismo: card_price() si ese id tiene el recargo
    activo en KV, igual que _applyPricing() en ui_kits/store/app.js."""
    base = p.get("price", 0)
    if surcharges.get(str(p.get("id"))) is True:
        return card_price(base)
    return base


def slugify(s):
    s = (s or "").lower()
    s = unicodedata.normalize("NFD", s)
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = re.sub(r"[^a-z0-9]+", "-", s)
    s = s.strip("-")
    return s[:60]


def product_param(p, lang):
    name = p.get("name_en") if (lang == "en" and p.get("name_en")) else p.get("name")
    slug = slugify(name)
    pid = p.get("id")
    return (slug + "-" + str(pid)) if slug else str(pid)


def product_images(p):
    """Todas las fotos para buscadores: la principal (imageUrl, la de la tarjeta) primero y después la
    galería, sin repetir. Antes, con galería, la principal quedaba afuera (56 productos)."""
    images = p.get("images")
    out = []
    for u in [p.get("imageUrl"), *(images if isinstance(images, list) else [])]:
        if isinstance(u, str) and u and u not in out:
            out.append(u)
    return out


def product_page_url(p, lang, store_path):
    """URL real (no ?p=) de la página estática de este producto — generate_product_pages.py
    la crea; este script solo tiene que apuntar Product.url/Offer.url para ahí."""
    return f"{BASE_URL}{store_path}producto/{product_param(p, lang)}/"


def category_page_url(cat, lang, store_path):
    """Misma idea que product_page_url() pero para la página estática de categoría
    (generate_product_pages.py la crea) — fuente única de verdad reusada también por
    generate_sitemap_products.py, para que el sitemap y las páginas físicas de
    categoría nunca queden en desacuerdo."""
    return f"{BASE_URL}{store_path}categoria/{slugify(cat)}/"


def product_categories(p):
    """Categorías en las que se LISTA un producto: la principal (`category`) + las opcionales
    `extraCategories` (máx. 3, sin repetir). Solo para listados/contadores de categoría
    (páginas de categoría, menú, sitemap de categoría). La URL canónica, las migas, el JSON-LD,
    el SKU y el catálogo <noscript> usan SOLO `category`: la ficha vive en una sola URL.
    Espejo de _inCat()/_prodCats() en ui_kits/store/app.js (ES y EN)."""
    main = p.get("category") or p.get("cat") or ""
    out = [main] if main else []
    extra = p.get("extraCategories")
    for c in (extra if isinstance(extra, list) else []):
        if isinstance(c, str) and c and c not in out and len(out) < 4:
            out.append(c)
    return out


def in_category(p, cat):
    return bool(cat) and cat in product_categories(p)


# Material viene en español desde el panel; en las páginas /en/ se traduce con este
# mapa (clave en minúsculas). Un material que no esté acá se muestra tal cual.
MATERIAL_EN = {
    "baño de oro 18k": "18k gold plating",
    "acero inoxidable": "Stainless steel",
    "gold filled": "Gold filled",
    "baño de rodio": "Rhodium plating",
    "hilo": "Woven thread",
    "piedras": "Stones",
    "plata 925": "925 silver",
    "plata 925 con un baño de oro de 18k": "925 silver with 18k gold plating",
}

# (patrón sobre nombre+descripción en inglés, color EN, color ES), en orden; Google admite hasta 3 con "/".
COLORS = [
    (r"\bblack\b|\bonyx\b|\bhematite\b", "Black", "Negro"), (r"\bred\b", "Red", "Rojo"), (r"\bgreen\b|\bemerald\b|\bmalachite\b", "Green", "Verde"),
    (r"\bblue\b|\bturquoise\b", "Blue", "Azul"), (r"\bbrown\b", "Brown", "Marrón"), (r"\bpink\b", "Pink", "Rosa"),
    (r"\bpurple\b|\bamethyst\b", "Purple", "Morado"), (r"\bwhite\b|\bpearls?\b", "White", "Blanco"),
]


def clean(s, limit=None):
    s = re.sub(r"[\x00-\x1f]+", " ", re.sub(r"\s+", " ", str(s or ""))).strip()
    if limit and len(s) > limit:
        s = s[:limit].rsplit(" ", 1)[0].rstrip(" ,;:-–—")
    return s


def colors(p, lang):
    name = clean(p.get("name_en")).lower()
    text = name + " " + clean(p.get("description_en")).lower()
    mat = str(p.get("material") or "").lower()
    out = []
    if re.search(r"\bgold(en)?\b", text) or "oro" in mat or "gold" in mat:
        out.append(("Gold", "Dorado"))
    elif "rodio" in mat or mat == "plata 925" or re.search(r"\bsilver\b", text):
        out.append(("Silver", "Plateado"))
    # Los otros colores solo desde el NOMBRE: la descripción puede hablar de otras piezas ("combínala con…").
    named = [(en, es) for rx, en, es in COLORS if re.search(rx, name)]
    out = named + out if mat in ("hilo", "piedras") else out + named  # en cuerda/piedras manda el color del nombre
    return "/".join(c[1 if lang == "es" else 0] for c in out[:3])


def build_product_entry(p, lang, store_path, shipping_details, reviews_by_product, surcharges, shipping_cfg=None):
    name = " ".join(str((p.get("name_en") if (lang == "en" and p.get("name_en")) else p.get("name")) or "").split())
    desc = p.get("description_en") if (lang == "en" and p.get("description_en")) else p.get("description")
    url = product_page_url(p, lang, store_path)
    price = priced(p, surcharges)
    try:
        free = shipping_cfg is not None and float(price) >= FREE_SHIPPING_THRESHOLD[0]
    except (TypeError, ValueError):
        free = False
    # 2 dic: producto con la casilla "No cobrar envío" (noShipping: true) se publica con envío 0,
    # igual que una pieza que sola supera el umbral (espejo de _seoShippingDetails en app.js).
    if p.get("noShipping") is True and shipping_cfg is not None:
        free = True
    if shipping_cfg is not None:
        shipping_details = build_shipping_details(shipping_cfg, free=free, personalized=p.get("personalized") is True)
    entry = {
        "@type": "Product",
        "name": name or "",
        "description": desc or name or "",
        "url": url,
        "sku": str(p.get("id")),
        "brand": {"@type": "Brand", "name": "CACUSA by Taitus"},
        "offers": {
            "@type": "Offer",
            "priceCurrency": "USD",
            "price": str(price),
            "validFrom": price_valid_from(p),
            "priceValidUntil": price_valid_until(),
            "itemCondition": "https://schema.org/NewCondition",
            "availability": ("https://schema.org/OutOfStock" if p.get("available") is False else "https://schema.org/InStock"),
            "url": url,
            "seller": {"@type": "Organization", "@id": ORG_ID, "name": "CACUSA by Taitus"},
            "shippingDetails": shipping_details,
            "hasMerchantReturnPolicy": RETURN_POLICY,
        },
    }
    images = product_images(p)
    if images:
        entry["image"] = images
    if p.get("material"):
        mat = str(p["material"]).strip()
        entry["material"] = MATERIAL_EN.get(mat.lower(), mat) if lang == "en" else mat
    color = colors(p, lang)  # solo si el texto o el material lo dicen
    if color:
        entry["color"] = color
    review_fields = build_review_fields(p.get("id"), reviews_by_product)
    if review_fields:
        entry.update(review_fields)
    return entry


def json_for_script_tag(obj):
    """Serializa a JSON seguro para incrustar dentro de <script>.

    El parser HTML corta el <script> en el primer `</script>` que ve, sin
    importar que esté dentro de una cadena JSON. Como acá entra texto que
    escribe cualquier persona desde internet (el nombre y el comentario de
    una reseña, que se guardan en Firebase sin moderación previa), una
    reseña con `</script><script>…</script>` cerraría este bloque e
    inyectaría código ejecutable en la tienda — y el Action lo comitearía a
    `main`, que GitHub Pages sirve de inmediato.

    `\\u003c` / `\\u003e` / `\\u0026` son escapes JSON válidos: el dato que
    lee Google es idéntico, pero el parser HTML ya no ve `</script>`.
    """
    return (
        json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
        .replace("&", "\\u0026")
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
    )


def build_schema_block(products, lang, store_path, shipping_details, reviews_by_product, surcharges, shipping_cfg=None):
    # Antes se excluían acá los productos agotados (available:False) — el
    # producto desaparecía por completo de Google, no solo de la tienda. Ahora
    # se incluyen todos, con availability OutOfStock en vez de InStock (ver
    # build_product_entry) — el producto sigue indexado, solo cambia el
    # estado de stock, tal como espera schema.org.
    entries = [
        build_product_entry(p, lang, store_path, shipping_details, reviews_by_product, surcharges, shipping_cfg)
        for p in products
    ]
    graph = {"@context": "https://schema.org", "@graph": entries}
    payload = json_for_script_tag(graph)
    return (
        f'{MARKER_START}\n'
        f'<!-- Generado automáticamente desde data/products.json — no editar a mano, ver .github/workflows/product-schema.yml -->\n'
        f'<script type="application/ld+json" id="ld-products-static">{payload}</script>\n'
        f'{MARKER_END}'
    )


def inject(path: Path, block: str) -> bool:
    html = path.read_text(encoding="utf-8")
    pattern = re.compile(re.escape(MARKER_START) + r".*?" + re.escape(MARKER_END), re.DOTALL)
    if pattern.search(html):
        new_html = pattern.sub(lambda _: block, html)
    else:
        if "</head>" not in html:
            raise RuntimeError(f"No se encontró </head> en {path}")
        new_html = html.replace("</head>", block + "\n</head>", 1)
    if new_html == html:
        return False
    path.write_text(new_html, encoding="utf-8")
    return True


def main():
    data = json.loads(PRODUCTS_JSON.read_text(encoding="utf-8"))
    products = apply_sold_out(data.get("products", []), fetch_sold_out())
    shipping_cfg = data.get("config", {}).get("shipping", {})
    shipping_details = build_shipping_details(shipping_cfg)
    reviews_by_product = fetch_reviews_by_product()
    surcharges = fetch_surcharges()
    changed_any = False
    for target in TARGETS:
        block = build_schema_block(products, target["lang"], target["store_path"], shipping_details, reviews_by_product, surcharges, shipping_cfg)
        changed = inject(target["path"], block)
        changed_any = changed_any or changed
        print(f"{target['path']}: {'actualizado' if changed else 'sin cambios'}")
    if "--check" in sys.argv:
        sys.exit(1 if changed_any else 0)


if __name__ == "__main__":
    main()
