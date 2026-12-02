#!/usr/bin/env python3
"""
Agrega/actualiza en sitemap.xml una URL propia por cada producto disponible
(ES + EN), a partir de data/products.json — entre los marcadores
STATIC_PRODUCT_URLS:START/END.

Reusa exactamente la misma lógica de slugs que generate_product_schema.py
(product_param), así las URLs del sitemap coinciden 1:1 con las que ya
genera el JavaScript del lado del cliente (_productParam en ui_kits/store).

Corre automático vía .github/workflows/product-schema.yml cada vez que
cambia data/products.json — así cuando Tita o Robin agregan o eliminan un
producto desde el panel admin, el sitemap se actualiza solo, sin que nadie
tenga que acordarse de tocarlo a mano.

Wave 3: <lastmod> por URL (antes todas con la fecha de la corrida). Cada <url> lleva un
comentario <!--h:XXXXXXXXXX--> con el hash de los datos de ESA página (producto: su entrada de
products.json + recargo + stock; categoría/colección: la lista de piezas que muestra). Si el hash no
cambió, se conserva el lastmod anterior; si cambió (o la URL es nueva), lastmod = hoy. Así
indexnow_ping.py --changed avisa solo de lo que cambió de verdad. También entran las 5 colecciones.

No edites a mano el bloque entre los marcadores — se sobreescribe solo.
"""
import hashlib
import re
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from generate_product_schema import (  # noqa: E402
    BASE_URL, PRODUCTS_JSON, ROOT, apply_sold_out, category_page_url, fetch_sold_out, in_category, fetch_surcharges,
    priced, product_page_url,
)
from store_collections import SLUGS as COLLECTION_SLUGS, collection_products  # noqa: E402
import json

SITEMAP = ROOT / "sitemap.xml"
MARKER_START = "  <!-- STATIC_PRODUCT_URLS:START -->"
MARKER_END = "  <!-- STATIC_PRODUCT_URLS:END -->"


def url_entry(loc, es_url, en_url, lastmod, h=""):
    return (
        "  <url>\n"
        f"    <loc>{loc}</loc>{('<!--h:' + h + '-->') if h else ''}\n"
        f'    <xhtml:link rel="alternate" hreflang="es" href="{es_url}"/>\n'
        f'    <xhtml:link rel="alternate" hreflang="en" href="{en_url}"/>\n'
        f'    <xhtml:link rel="alternate" hreflang="x-default" href="{es_url}"/>\n'
        f"    <lastmod>{lastmod}</lastmod>\n"
        "    <changefreq>weekly</changefreq>\n"
        "    <priority>0.6</priority>\n"
        "  </url>"
    )


def digest(obj):
    return hashlib.sha1(json.dumps(obj, sort_keys=True, ensure_ascii=False, default=str).encode("utf-8")).hexdigest()[:10]


def previous_state(xml):
    """{loc: (hash, lastmod)} del sitemap actual."""
    out = {}
    for m in re.finditer(r"<loc>([^<]+)</loc>(?:<!--h:(\w+)-->)?.*?<lastmod>([^<]+)</lastmod>", xml, re.S):
        out[m.group(1)] = (m.group(2) or "", m.group(3))
    return out


def build_block(products, categories, lastmod, hashes=None, prev=None):
    """hashes: {(tipo, clave): hash} — sin hashes (o sin prev), todas con `lastmod`."""
    hashes, prev = hashes or {}, prev or {}
    parts = []

    def add(es_url, en_url, key):
        h = hashes.get(key, "")
        for loc in (es_url, en_url):
            old_h, old_lm = prev.get(loc, ("", None))
            # Primera corrida (sitemap viejo sin hash): se conserva su lastmod en vez de poner hoy en todas.
            lm = old_lm if (h and old_lm and old_h in (h, "")) else lastmod
            parts.append(url_entry(loc, es_url, en_url, lm, h))

    for p in products:
        # Barrido SEO (19 sep): antes eran ?p=<slug> — Google recibía canonical/hreflang
        # contradictorios porque esa URL siempre sirve el mismo HTML genérico de la tienda,
        # sin importar el query string (GitHub Pages no puede variar la respuesta por
        # query). Ahora apuntan a la página estática real que arma generate_product_pages.py.
        es_url = product_page_url(p, "es", "/ui_kits/store/")
        en_url = product_page_url(p, "en", "/en/ui_kits/store/")
        add(es_url, en_url, ("p", str(p.get("id"))))
    for cat in categories:
        # Mismas 18 páginas (9 categorías x ES/EN) que ya genera
        # generate_product_pages.py — se habían quedado fuera del sitemap
        # (barrido del 19 sep, hallazgo posterior a la tanda original).
        es_url = category_page_url(cat, "es", "/ui_kits/store/")
        en_url = category_page_url(cat, "en", "/en/ui_kits/store/")
        add(es_url, en_url, ("c", cat))
    for slug in COLLECTION_SLUGS:
        es_url = f"{BASE_URL}/ui_kits/store/coleccion/{slug}/"
        en_url = f"{BASE_URL}/en/ui_kits/store/coleccion/{slug}/"
        add(es_url, en_url, ("col", slug))
    return MARKER_START + "\n" + "\n\n".join(parts) + "\n" + MARKER_END


def inject(path: Path, block: str) -> bool:
    xml = path.read_text(encoding="utf-8")
    pattern = re.compile(re.escape(MARKER_START) + r".*?" + re.escape(MARKER_END), re.DOTALL)
    if pattern.search(xml):
        new_xml = pattern.sub(lambda _: block, xml)
    else:
        if "</urlset>" not in xml:
            raise RuntimeError(f"No se encontró </urlset> en {path}")
        new_xml = xml.replace("</urlset>", block + "\n\n</urlset>", 1)
    if new_xml == xml:
        return False
    path.write_text(new_xml, encoding="utf-8")
    return True


def main():
    data = json.loads(PRODUCTS_JSON.read_text(encoding="utf-8"))
    # Antes se excluía acá un producto agotado — su URL desaparecía del
    # sitemap y, con el tiempo, del índice de Google, perdiendo el historial
    # de esa página aunque el producto vuelva a estar disponible después.
    # Ahora la URL persiste siempre; solo cambia su lastmod como cualquier
    # otro producto (el JSON-LD es quien marca OutOfStock, no el sitemap).
    surcharges = fetch_surcharges()
    products = apply_sold_out(data.get("products", []), fetch_sold_out())
    categories = data.get("config", {}).get("categories", [])
    cfg = data.get("config", {})
    lastmod = date.today().isoformat()
    card = lambda p: [p.get("id"), p.get("name"), p.get("name_en"), str(priced(p, surcharges)), p.get("available") is not False, p.get("imageUrl")]  # noqa: E731
    # extraCategories solo cambia en qué listados aparece (hash de la categoría, abajo), no la ficha.
    hashes = {("p", str(p.get("id"))): digest([{k: v for k, v in p.items() if k != "extraCategories"}, str(priced(p, surcharges)), p.get("available") is not False]) for p in products}
    for cat in categories:
        hashes[("c", cat)] = digest([card(p) for p in products if in_category(p, cat)])
    for slug in COLLECTION_SLUGS:
        hashes[("col", slug)] = digest([card(p) for p in collection_products(slug, products, cfg, surcharges)])
    prev = previous_state(SITEMAP.read_text(encoding="utf-8"))
    block = build_block(products, categories, lastmod, hashes, prev)
    changed = inject(SITEMAP, block)
    print(f"{SITEMAP}: {'actualizado' if changed else 'sin cambios'} ({len(products)} productos, {len(categories)} categorías)")
    if "--check" in sys.argv:
        sys.exit(1 if changed else 0)


if __name__ == "__main__":
    main()
