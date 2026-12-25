#!/usr/bin/env python3
"""
Wave 3: UNA sola navegación global para todo el sitio (landing, tienda, páginas físicas de
producto/categoría/colección, Cacusa Lovers y las 9 guías, ES + EN).

Antes cada tipo de página tenía su propio menú: la tienda solo "Volver al inicio", las guías un
menú distinto sin carrito, y el landing/Lovers otro. Este módulo arma el MISMO encabezado para
todas, con:
  - Colecciones (Novedades, Más vendidos, Menos de $30, Regalos, Personalizables) — cada una con
    su página estática real (/ui_kits/store/coleccion/<slug>/, la genera generate_product_pages.py).
  - Categorías: las que tienen 3 o más piezas disponibles van directo; las chicas se agrupan
    bajo "Más" SOLO en el menú (no se toca data/products.json).
  - Cacusa Lovers, Guías, carrito con contador e idioma (links <a href> reales a la URL del otro
    idioma — funcionan sin JavaScript).
  - Móvil: menú lateral (botón = <a href="#snDrawer">, así sin JS abre con :target), objetivos de
    44px, trampa de foco y Escape (assets/site-nav.js).

El marcado se inyecta entre marcadores, en 2 lugares de cada página fuente:
  <!--SITE_NAV_CSS_START-->…<!--SITE_NAV_CSS_END-->  (CSS en línea en el <head>: sin pedido extra)
  <!--SITE_NAV_START-->…<!--SITE_NAV_END-->          (barra + menú lateral + <script defer>)
Las páginas físicas de la tienda lo heredan de la plantilla (generate_product_pages.py solo
corrige los links de idioma de cada página) y las guías en inglés lo reciben en inglés desde
generate_en_guides.py (render_nav('en', ...)).

Uso:
  python3 .github/scripts/site_nav.py           # reinyecta en todas las páginas fuente
  python3 .github/scripts/site_nav.py --check   # exit 1 si algo cambiaría
Corre en product-schema.yml (antes de generar las páginas físicas), así una categoría nueva
desde el panel entra sola al menú.
"""
import html
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from generate_product_schema import PRODUCTS_JSON, ROOT, product_categories, slugify  # noqa: E402

CSS_START, CSS_END = "<!--SITE_NAV_CSS_START-->", "<!--SITE_NAV_CSS_END-->"
NAV_START, NAV_END = "<!--SITE_NAV_START-->", "<!--SITE_NAV_END-->"
CSS_RE = re.compile(re.escape(CSS_START) + r".*?" + re.escape(CSS_END), re.S)
NAV_RE = re.compile(re.escape(NAV_START) + r".*?" + re.escape(NAV_END), re.S)

# Slug fijo (mismo en ES y EN, igual que categoria/<slug>/) + nombre por idioma.
COLLECTIONS = [
    {"slug": "novedades", "es": "Novedades", "en": "New arrivals"},
    {"slug": "mas-vendidos", "es": "Más vendidos", "en": "Best sellers"},
    {"slug": "menos-de-30", "es": "Menos de $30", "en": "Under $30"},
    {"slug": "regalos", "es": "Regalos", "en": "Gifts"},
    {"slug": "personalizables", "es": "Personalizables", "en": "Personalized"},
]
CAT_EN = {"Cadenas": "Chains", "Aretes": "Earrings", "Anillos": "Rings", "Hombres": "Men", "Pulseras": "Bracelets",
          "Ear cuff": "Ear Cuff", "Parejas": "Couples", "Juegos": "Sets", "Hand chain": "Hand Chain"}
MAIN_CAT_MIN = 3  # categorías con menos piezas disponibles van bajo "Más"

UI = {
    "es": {"nav": "Principal", "shop": "Tienda", "all": "Ver toda la tienda", "coll": "Colecciones", "cats": "Categorías",
           "more": "Más", "guides": "Guías", "cart": "Carrito", "wish": "Lista", "install": "Instalar app",
           "menu": "Menú", "open": "Abrir menú", "close": "Cerrar menú", "home": "Inicio", "lang": "Idioma",
           "toggle": "Mostrar colecciones y categorías", "cart_label": "Carrito, {n} piezas"},
    "en": {"nav": "Main", "shop": "Shop", "all": "Shop all", "coll": "Collections", "cats": "Categories",
           "more": "More", "guides": "Guides", "cart": "Cart", "wish": "Wishlist", "install": "Install app",
           "menu": "Menu", "open": "Open menu", "close": "Close menu", "home": "Home", "lang": "Language",
           "toggle": "Show collections and categories", "cart_label": "Cart, {n} items"},
}


def esc(s):
    return html.escape(str(s if s is not None else ""), quote=True)


def store_path(lang):
    return "/en/ui_kits/store/" if lang == "en" else "/ui_kits/store/"


def collection_url(slug, lang):
    return f"{store_path(lang)}coleccion/{slug}/"


def category_url(cat, lang):
    return f"{store_path(lang)}categoria/{slugify(cat)}/"


def cat_label(cat, lang):
    return CAT_EN.get(cat, cat) if lang == "en" else cat


def split_categories(data):
    """(principales, más) según las piezas disponibles de cada categoría — mismo orden que
    config.categories. Nunca deja "Más" con una sola categoría suelta: si pasa, va arriba."""
    products = data.get("products", [])
    cats = data.get("config", {}).get("categories") or []
    counts = {c: 0 for c in cats}
    for p in products:
        if p.get("available") is not False:
            for c in product_categories(p):  # principal + extraCategories
                if c in counts:
                    counts[c] += 1
    main = [c for c in cats if counts[c] >= MAIN_CAT_MIN]
    more = [c for c in cats if counts[c] < MAIN_CAT_MIN]
    if len(more) == 1:
        main, more = cats[:], []
    return main, more


def _cur(active, key):
    return ' aria-current="page"' if active == key else ""


def _cart_html(lang, kind, t):
    count = '<span class="sn-cart-n" id="cartCount" aria-hidden="true">0</span>'
    icon = ('<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
            '<path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 01-8 0"/></svg>')
    label = f'<span class="sn-cart-t">{t["cart"]}</span>'
    if kind == "store":
        # En la tienda abre el panel del carrito (app.js escucha #cartBtn).
        return f'<button type="button" class="sn-cart" id="cartBtn" aria-label="{esc(t["cart"])}">{icon}{label}{count}</button>'
    return f'<a class="sn-cart" id="cartBtn" href="{store_path(lang)}#carrito" aria-label="{esc(t["cart"])}">{icon}{label}{count}</a>'


def _lang_links(lang, es_url, en_url, suffix=""):
    out = []
    for code, url in (("es", es_url), ("en", en_url)):
        on = code == lang
        cls = "sn-lang-a on" if on else "sn-lang-a"
        cur = ' aria-current="true"' if on else ""
        out.append(f'<a id="l{code.capitalize()}{suffix}" class="{cls}" href="{esc(url)}" hreflang="{code}" lang="{code}"'
                   f' data-sn-lang="{code}"{cur}>{code.upper()}</a>')
    return "".join(out)


def _coll_items(lang, active, cls):
    return "".join(f'<li><a class="{cls}" href="{collection_url(c["slug"], lang)}"{_cur(active, "col:" + c["slug"])}>{esc(c[lang])}</a></li>'
                   for c in COLLECTIONS)


def _cat_items(cats, lang, active, cls):
    return "".join(f'<li><a class="{cls}" href="{category_url(c, lang)}" data-cat="{esc(c)}"{_cur(active, "cat:" + c)}>{esc(cat_label(c, lang))}</a></li>'
                   for c in cats)


def render_nav(lang, kind, data, es_url, en_url, active=""):
    """kind: 'store' (botón de carrito + lista + instalar), 'landing' (barra transparente sobre el
    hero), 'lovers' (fija arriba), 'page' (guías y demás: pegajosa). active: 'home', 'store',
    'lovers', 'guides', 'col:<slug>' o 'cat:<Categoría>' → aria-current en ese link."""
    t = UI[lang]
    home = "/en/" if lang == "en" else "/"
    lovers = "/en/cacusa-lovers.html" if lang == "en" else "/cacusa-lovers.html"
    guides = "/en/guias.html" if lang == "en" else "/guias.html"
    shop = store_path(lang)
    main, more = split_categories(data)
    variant = {"landing": " sn--overlay", "lovers": " sn--fixed"}.get(kind, "")
    shortcut = {c["slug"]: c for c in COLLECTIONS}

    mega_more = (f'<li class="sn-mega-sub" role="presentation">{t["more"]}</li>{_cat_items(more, lang, active, "sn-mega-a")}' if more else "")
    mega = (
        f'<div class="sn-mega" id="snMega">'
        f'<div class="sn-mega-col"><p class="sn-mega-h">{t["coll"]}</p><ul>{_coll_items(lang, active, "sn-mega-a")}</ul></div>'
        f'<div class="sn-mega-col"><p class="sn-mega-h">{t["cats"]}</p><ul>{_cat_items(main, lang, active, "sn-mega-a")}{mega_more}</ul></div>'
        f'<a class="sn-mega-all" href="{shop}">{t["all"]} <span aria-hidden="true">→</span></a>'
        f'</div>'
    )
    links = (
        f'<ul class="sn-links">'
        f'<li class="sn-dd"><a class="sn-a" href="{shop}"{_cur(active, "store")}>{t["shop"]}</a>'
        f'<button type="button" class="sn-dd-btn" aria-expanded="false" aria-controls="snMega" aria-label="{esc(t["toggle"])}">'
        f'<svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M1 3l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></button>{mega}</li>'
        f'<li class="sn-short"><a class="sn-a" href="{collection_url("novedades", lang)}"{_cur(active, "col:novedades")}>{esc(shortcut["novedades"][lang])}</a></li>'
        f'<li class="sn-short"><a class="sn-a" href="{collection_url("regalos", lang)}"{_cur(active, "col:regalos")}>{esc(shortcut["regalos"][lang])}</a></li>'
        f'<li><a class="sn-a sn-lovers" href="{lovers}"{_cur(active, "lovers")}>Cacusa Lovers <span aria-hidden="true">♡</span></a></li>'
        f'<li><a class="sn-a" href="{guides}"{_cur(active, "guides")}>{t["guides"]}</a></li>'
        f'</ul>'
    )
    store_tools = ""
    if kind == "store":
        store_tools = (
            f'<button type="button" class="sn-tool install-btn" id="installBtn"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
            f'<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>{t["install"]}</span></button>'
            f'<button type="button" class="sn-tool sn-wish" id="wishBtn" aria-label="{esc(t["wish"])}"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">'
            f'<path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/></svg>'
            f'<span class="sn-wish-t">{t["wish"]}</span><span class="wish-nav-count" id="wishCount"></span></button>'
        )
    bar = (
        f'<nav class="sn{variant}" id="siteNav" aria-label="{t["nav"]}">'
        f'<a class="sn-burger" href="#snDrawer" role="button" aria-controls="snDrawer" aria-expanded="false" aria-label="{esc(t["open"])}"><span></span><span></span><span></span></a>'
        f'<a class="sn-logo" href="{home}"{_cur(active, "home")}><span class="sn-logo-w">CACUSA</span><span class="sn-logo-s">by Taitus</span></a>'
        f'{links}'
        f'<div class="sn-tools"><div class="sn-lang" role="group" aria-label="{t["lang"]}">{_lang_links(lang, es_url, en_url)}</div>{store_tools}{_cart_html(lang, kind, t)}</div>'
        f'</nav>'
    )
    more_block = ""
    if more:
        more_block = (f'<details class="sn-d-more"><summary class="sn-d-a">{t["more"]}<span aria-hidden="true" class="sn-d-chev">+</span></summary>'
                      f'<ul>{_cat_items(more, lang, active, "sn-d-a sn-d-sub")}</ul></details>')
    drawer = (
        f'<div class="sn-drawer" id="snDrawer" role="dialog" aria-modal="true" aria-label="{t["menu"]}" tabindex="-1">'
        f'<div class="sn-d-head"><a class="sn-logo" href="{home}"><span class="sn-logo-w">CACUSA</span><span class="sn-logo-s">by Taitus</span></a>'
        f'<a class="sn-d-close" href="#" role="button" aria-label="{esc(t["close"])}"><span aria-hidden="true">✕</span></a></div>'
        f'<div class="sn-d-body">'
        f'<a class="sn-d-a sn-d-strong" href="{shop}"{_cur(active, "store")}>{t["all"]}</a>'
        f'<p class="sn-d-h">{t["coll"]}</p><ul>{_coll_items(lang, active, "sn-d-a")}</ul>'
        f'<p class="sn-d-h">{t["cats"]}</p><ul>{_cat_items(main, lang, active, "sn-d-a")}</ul>{more_block}'
        f'<a class="sn-d-a sn-d-lovers" href="{lovers}"{_cur(active, "lovers")}>Cacusa Lovers <span aria-hidden="true">♡</span></a>'
        f'<a class="sn-d-a" href="{guides}"{_cur(active, "guides")}>{t["guides"]}</a>'
        f'<a class="sn-d-a" href="{home}"{_cur(active, "home")}>{t["home"]}</a>'
        f'<div class="sn-d-lang" role="group" aria-label="{t["lang"]}">{_lang_links(lang, es_url, en_url, "D")}</div>'
        f'</div></div><div class="sn-scrim" aria-hidden="true"></div>'
    )
    return (f'{NAV_START}\n<!-- Generado por .github/scripts/site_nav.py — no editar a mano -->\n'
            f'{bar}\n{drawer}\n<script src="/assets/site-nav.js" defer></script>\n{NAV_END}')


def render_css():
    css = (ROOT / ".github" / "scripts" / "site_nav.css").read_text(encoding="utf-8").strip()
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    css = re.sub(r"\s*\n\s*", "", css)
    return f'{CSS_START}<style id="sn-css">{css}</style>{CSS_END}'


def inject(html_text, nav_block, css_block):
    if not NAV_RE.search(html_text):
        raise RuntimeError("Faltan los marcadores SITE_NAV_START/END")
    out = NAV_RE.sub(lambda _: nav_block, html_text, count=1)
    if CSS_RE.search(out):
        out = CSS_RE.sub(lambda _: css_block, out, count=1)
    else:
        out = out.replace("</head>", css_block + "\n</head>", 1)
    return out


GUIDES = ["guias.html", "guia-tallas.html", "guia-regalos.html", "cuidados.html", "significado-piedras.html",
          "como-combinar-joyas.html", "regalos-hombre-y-joyeria-religiosa.html",
          "significado-medalla-san-benito.html", "bano-de-oro-gold-filled-o-acero.html", "regalos-bautizo-comunion-quince.html", "envios.html", "devoluciones.html"]


def targets():
    out = [
        ("ui_kits/store/index.html", "es", "store", "/ui_kits/store/", "/en/ui_kits/store/", "store"),
        ("en/ui_kits/store/index.html", "en", "store", "/ui_kits/store/", "/en/ui_kits/store/", "store"),
        ("index.html", "es", "landing", "/", "/en/", "home"),
        ("en/index.html", "en", "landing", "/", "/en/", "home"),
        ("cacusa-lovers.html", "es", "lovers", "/cacusa-lovers.html", "/en/cacusa-lovers.html", "lovers"),
        ("en/cacusa-lovers.html", "en", "lovers", "/cacusa-lovers.html", "/en/cacusa-lovers.html", "lovers"),
    ]
    for g in GUIDES:
        out.append((g, "es", "page", f"/{g}", f"/en/{g}", "guides" if g == "guias.html" else ""))
    return out


def main():
    data = json.loads(PRODUCTS_JSON.read_text(encoding="utf-8"))
    css_block = render_css()
    changed = False
    for rel, lang, kind, es_url, en_url, active in targets():
        path = ROOT / rel
        src = path.read_text(encoding="utf-8")
        new = inject(src, render_nav(lang, kind, data, es_url, en_url, active), css_block)
        if new != src:
            changed = True
            if "--check" not in sys.argv:
                path.write_text(new, encoding="utf-8")
        print(f"{rel}: {'actualizado' if new != src else 'sin cambios'}")
    if "--check" in sys.argv:
        sys.exit(1 if changed else 0)


if __name__ == "__main__":
    main()
