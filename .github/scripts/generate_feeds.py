#!/usr/bin/env python3
"""
Catálogo para buscadores y asistentes de IA (25 dic): archivos que cada plataforma lee sola por URL.

  feeds/google-en.xml   inglés, envío a EE.UU.          → Google Merchant Center, Meta Commerce Manager, Microsoft
  feeds/google-es.xml   español, envío a EE.UU. y Ecuador → lo mismo, en español
  feeds/chatgpt.csv     inglés, EE.UU.                  → OpenAI (carga por link o archivo)

Precio, disponibilidad, URL, descripción y envío se leen del JSON-LD que generate_product_schema.py acaba
de escribir en la plantilla de la tienda (mismo recargo, mismo stock): el feed nunca puede decir algo
distinto de la página, que es la causa nº 1 de productos rechazados. Por eso corre DESPUÉS de ese script.

- Fotos: <foto>-tt.jpg (1000x1000, generate_image_variants.py) porque Meta y OpenAI piden JPEG/PNG y las
  originales son WebP. Una foto recién subida sin su JPG deja al producto fuera hasta la próxima corrida.
- identifier_exists=no: piezas de marca propia, sin código de barras (GTIN).
- color solo si el texto del producto o el material lo dicen; si no, se omite. Nunca se inventa un dato.
- El código y el costo del proveedor son privados: no están en products.json y no van acá.
"""
import csv
import io
import json
import re
import sys
from xml.sax.saxutils import escape

from generate_product_schema import BASE_URL, PRODUCTS_JSON, ROOT, TARGETS

OUT = ROOT / "feeds"
IMAGES = ROOT / "ui_kits" / "store" / "images"
BRAND = "CACUSA by Taitus"
G_CAT = {
    "Anillos": "Rings", "Aretes": "Earrings", "Ear cuff": "Earrings", "Pulseras": "Bracelets",
    "Hand chain": "Bracelets", "Cadenas": "Necklaces", "Juegos": "Jewelry Sets",
}
TYPE_EN = {
    "Anillos": "Rings", "Aretes": "Earrings", "Ear cuff": "Ear cuffs", "Pulseras": "Bracelets",
    "Hand chain": "Hand chains", "Cadenas": "Necklaces and chains", "Juegos": "Jewelry sets",
    "Hombres": "Men's jewelry", "Parejas": "Couples jewelry",
}
MAT_EN = {
    "baño de oro 18k": "18k gold plated", "acero inoxidable": "Stainless steel", "gold filled": "18k gold filled",
    "baño de rodio": "Rhodium plated", "plata 925": "925 sterling silver", "hilo": "Woven cord", "piedras": "Stone beads",
    "plata 925 con un baño de oro de 18k": "18k gold plated 925 sterling silver",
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


def jpg(url):
    stem = re.sub(r"\.[a-z]+$", "", str(url).rsplit("/", 1)[-1], flags=re.I)
    return f"{BASE_URL}/ui_kits/store/images/{stem}-tt.jpg" if (IMAGES / f"{stem}-tt.jpg").exists() else None


def schema_by_id(path):
    src = path.read_text(encoding="utf-8")
    m = re.search(r'id="ld-products-static">(.*?)</script>', src, re.DOTALL)
    if not m:
        raise RuntimeError(f"{path}: sin JSON-LD de productos")
    return {str(e["sku"]): e for e in json.loads(m.group(1))["@graph"]}


def rows(lang):
    target = next(t for t in TARGETS if t["lang"] == lang)
    ld = schema_by_id(target["path"])
    skipped = []
    for p in json.loads(PRODUCTS_JSON.read_text(encoding="utf-8")).get("products", []):
        e = ld.get(str(p.get("id")))
        imgs = [j for j in map(jpg, (e or {}).get("image", [])) if j]
        price = float(e["offers"]["price"]) if e else 0
        if not e or not imgs or price <= 0 or not e["name"]:
            skipped.append(p.get("sku") or p.get("id"))
            continue
        mat_raw = clean(p.get("material"))
        mat = MAT_EN.get(mat_raw.lower(), mat_raw) if lang == "en" else mat_raw
        title = clean(e["name"])
        # Material en el título si el nombre no lo dice ya: es lo que la gente escribe al buscar.
        if mat and not any(w in title.lower() for w in ("gold", "oro", "steel", "acero", "silver", "plata", "cord", "cuerda", "hilo")):
            title = clean(f"{title} – {mat}", 150)
        cat = p.get("category") or ""
        yield {
            "id": str(p["id"]), "title": title, "description": clean(e["description"], 4900), "link": e["url"],
            "images": imgs[:11], "price": f"{price:.2f} USD", "in_stock": e["offers"]["availability"].endswith("/InStock"),
            "material": mat, "color": colors(p, lang), "cat": cat, "personalized": p.get("personalized") is True,
            "gender": "male" if cat == "Hombres" else "unisex", "size": clean(p.get("talla")),
            "type": TYPE_EN.get(cat, cat) if lang == "en" else cat, "ship": e["offers"]["shippingDetails"],
        }
    if skipped:
        print(f"Aviso ({lang}): fuera del feed por falta de foto JPG, precio o nombre: {', '.join(map(str, skipped))}")


def google_xml(lang):
    en = lang == "en"
    countries = ("US",) if en else ("US", "EC")
    out = ['<?xml version="1.0" encoding="UTF-8"?>', '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">', "<channel>",
           f"<title>{BRAND}</title>", f"<link>{BASE_URL}/{'en/' if en else ''}</link>",
           "<description>" + ("Handcrafted and personalized jewelry" if en else "Joyería artesanal y personalizada") + "</description>"]
    n = 0
    for r in rows(lang):
        n += 1
        g = lambda k, v: f"<g:{k}>{escape(v)}</g:{k}>"  # noqa: E731
        sub = G_CAT.get(r["cat"])
        item = [g("id", r["id"]), g("title", r["title"]), g("description", r["description"]), g("link", r["link"]),
                g("image_link", r["images"][0]), *[g("additional_image_link", i) for i in r["images"][1:]],
                g("availability", "in_stock" if r["in_stock"] else "out_of_stock"), g("price", r["price"]),
                g("condition", "new"), g("brand", BRAND), g("identifier_exists", "no"),
                g("google_product_category", "Apparel & Accessories > Jewelry" + (f" > {sub}" if sub else "")),
                g("product_type", r["type"]), g("gender", r["gender"]), g("age_group", "adult")]
        for k in ("color", "material", "size"):
            if r[k]:
                item.append(g(k, r[k]))
        for s in r["ship"]:
            c = s["shippingDestination"]["addressCountry"]
            if c not in countries:
                continue
            h, t = s["deliveryTime"]["handlingTime"], s["deliveryTime"]["transitTime"]
            item.append("<g:shipping>" + g("country", c) + g("service", "Standard" if en else "Estándar")
                        + g("price", s["shippingRate"]["value"] + " USD")
                        + g("min_handling_time", str(h["minValue"])) + g("max_handling_time", str(h["maxValue"]))
                        + g("min_transit_time", str(t["minValue"])) + g("max_transit_time", str(t["maxValue"])) + "</g:shipping>")
        out.append("<item>" + "".join(item) + "</item>")
    out += ["</channel>", "</rss>", ""]
    return "\n".join(out), n


def chatgpt_csv():
    buf = io.StringIO()
    cols = ["item_id", "title", "description", "url", "brand", "seller_name", "image_url", "additional_image_urls",
            "availability", "price", "condition", "product_category", "material", "color", "target_countries", "store_country",
            "is_eligible_search", "return_policy"]
    w = csv.DictWriter(buf, cols, lineterminator="\n")
    w.writeheader()
    n = 0
    for r in rows("en"):
        n += 1
        w.writerow({"item_id": r["id"], "title": r["title"], "description": r["description"], "url": r["link"], "brand": BRAND,
                    "seller_name": BRAND, "image_url": r["images"][0],
                    "additional_image_urls": ",".join(r["images"][1:]), "availability": "in_stock" if r["in_stock"] else "out_of_stock",
                    "price": r["price"], "condition": "new", "product_category": "Jewelry > " + r["type"], "material": r["material"],
                    "color": r["color"], "target_countries": "US", "store_country": "US", "is_eligible_search": "true",
                    "return_policy": f"{BASE_URL}/en/devoluciones.html"})
    return buf.getvalue(), n


def main():
    OUT.mkdir(exist_ok=True)
    changed = False
    for name, (text, n) in {"google-en.xml": google_xml("en"), "google-es.xml": google_xml("es"), "chatgpt.csv": chatgpt_csv()}.items():
        if n == 0:
            raise RuntimeError(f"{name}: 0 productos — no se publica un catálogo vacío")
        path = OUT / name
        diff = not path.exists() or path.read_text(encoding="utf-8") != text
        changed = changed or diff
        if diff and "--check" not in sys.argv:
            path.write_text(text, encoding="utf-8")
        print(f"feeds/{name}: {n} productos, {'actualizado' if diff else 'sin cambios'}")
    if "--check" in sys.argv:
        sys.exit(1 if changed else 0)


if __name__ == "__main__":
    main()
