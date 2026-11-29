#!/usr/bin/env python3
"""
Wave 3: reglas de las 5 colecciones de la tienda, calculadas desde data/products.json (nunca una
lista escrita a mano que se desactualiza). Las usa generate_product_pages.py para la página física
de cada colección (/ui_kits/store/coleccion/<slug>/ y en/) y generate_sitemap_products.py.

  - Novedades:       etiqueta "Nuevo" primero, después los ids más nuevos (el id de cada producto es
                     el Date.now() de su alta en el panel) — hasta 12.
  - Más vendidos:    mismo orden que "Más vendidos" de la tienda (home_list: Bestseller → destacados
                     del panel → promo → Nuevo → resto) — hasta 12.
  - Menos de $30:    precio de tarjeta (con recargo/promo, el que ve la clienta) < $30.
  - Regalos:         config.home.giftProductIds si el panel lo trae (lista curada); si no, la misma
                     lógica de "ideas de regalo" de la tienda (?regalo=1): personalizables, Bestseller,
                     destacados, juegos/parejas, en promo — completando con "Más vendidos" — hasta 24.
  - Personalizables: personalized: true.
Solo piezas disponibles (available !== false y sin agotar en /pub/stock: el llamador ya marca esas
como available False). El JS de la página no recalcula nada: recibe los ids en orden.
"""
from datetime import datetime, timezone

from store_prerender import card_view, home_list, is_bestseller

COLLECTION_COPY = {
    "novedades": {
        "es": {"name": "Novedades", "title": "Novedades en joyería artesanal | CACUSA by Taitus",
               "desc": "Las piezas más nuevas de CACUSA by Taitus: anillos, cadenas, pulseras y aretes hechos a mano en baño de oro 18k y acero inoxidable.",
               "intro": "Lo último que salió del taller: piezas recién agregadas al catálogo, hechas a mano y listas para enviar a Ecuador y Estados Unidos."},
        "en": {"name": "New arrivals", "title": "New Handmade Jewelry Arrivals | CACUSA by Taitus",
               "desc": "The newest pieces from CACUSA by Taitus: handmade rings, chains, bracelets and earrings in 18k gold plating and stainless steel.",
               "intro": "Fresh from the workshop: the latest pieces added to the catalog, handmade and ready to ship to the US and Ecuador."},
    },
    "mas-vendidos": {
        "es": {"name": "Más vendidos", "title": "Joyas más vendidas | CACUSA by Taitus",
               "desc": "Las joyas favoritas de nuestras clientas: los anillos, cadenas y pulseras más pedidos de CACUSA by Taitus.",
               "intro": "Las favoritas de nuestras clientas: las piezas que más se piden y que más se regalan."},
        "en": {"name": "Best sellers", "title": "Best-Selling Jewelry | CACUSA by Taitus",
               "desc": "Our customers' favorites: the most-ordered rings, chains and bracelets from CACUSA by Taitus.",
               "intro": "Our customers' favorites: the pieces people order and gift the most."},
    },
    "menos-de-30": {
        "es": {"name": "Menos de $30", "title": "Joyas de menos de $30 | CACUSA by Taitus",
               "desc": "Joyería artesanal de menos de $30: anillos, aretes, pulseras y cadenas hechos a mano, ideales para regalar sin pasarte del presupuesto.",
               "intro": "Detalles que se notan sin pasarte del presupuesto: todas nuestras piezas de menos de $30, hechas a mano."},
        "en": {"name": "Under $30", "title": "Jewelry Under $30 | CACUSA by Taitus",
               "desc": "Handmade jewelry under $30: rings, earrings, bracelets and chains, perfect for gifting on a budget.",
               "intro": "Thoughtful pieces that stay on budget: all our handmade jewelry under $30."},
    },
    "regalos": {
        "es": {"name": "Regalos", "title": "Ideas de regalo en joyería | CACUSA by Taitus",
               "desc": "Ideas de regalo en joyería artesanal: piezas personalizables, sets y favoritas para Navidad, cumpleaños y aniversarios.",
               "intro": "Para acertar con el regalo: piezas personalizables con su nombre o inicial, sets listos para regalar y las favoritas de siempre. Todas salen en empaque especial."},
        "en": {"name": "Gifts", "title": "Jewelry Gift Ideas | CACUSA by Taitus",
               "desc": "Handmade jewelry gift ideas: personalized pieces, sets and favorites for Christmas, birthdays and anniversaries.",
               "intro": "Get the gift right: pieces you can personalize with a name or initial, ready-to-gift sets and all-time favorites. Every order ships in special gift packaging."},
    },
    "personalizables": {
        "es": {"name": "Personalizables", "title": "Joyas personalizadas con nombre | CACUSA by Taitus",
               "desc": "Joyas que puedes personalizar con nombre, inicial o fecha. Te confirmamos el precio por WhatsApp y la pieza sale en 5 a 10 días hábiles.",
               "intro": "Piezas que llevan su nombre, una inicial o una fecha especial. Escribes el texto, te confirmamos el precio por WhatsApp y la hacemos a mano en 5 a 10 días hábiles."},
        "en": {"name": "Personalized", "title": "Personalized Name Jewelry | CACUSA by Taitus",
               "desc": "Jewelry you can personalize with a name, initial or date. We confirm the price on WhatsApp and it ships in 5 to 10 business days.",
               "intro": "Pieces that carry a name, an initial or a special date. Type your text, we confirm the price on WhatsApp and handcraft it in 5 to 10 business days."},
    },
}
SLUGS = list(COLLECTION_COPY)
GIFT_CATS = {"juegos", "parejas"}


def _avail(products):
    return [p for p in products if p.get("available") is not False]


def _id_num(p):
    try:
        return int(p.get("id"))
    except (TypeError, ValueError):
        return 0


def _is_new(p):
    return str(p.get("tag") or "").lower() in ("nuevo", "new")


def collection_products(slug, products, cfg, surcharges):
    av = _avail(products)
    now = datetime.now(timezone.utc)
    if slug == "novedades":
        return sorted(av, key=lambda p: (0 if _is_new(p) else 1, -_id_num(p)))[:12]
    if slug == "mas-vendidos":
        return home_list(products, cfg, surcharges, n=12)
    if slug == "menos-de-30":
        return [p for p in av if card_view(p, surcharges, now)["price"] < 30]
    if slug == "personalizables":
        return [p for p in av if p.get("personalized")]
    if slug == "regalos":
        home = cfg.get("home") if isinstance(cfg.get("home"), dict) else {}
        curated = home.get("giftProductIds")
        if isinstance(curated, list) and curated:
            by_id = {str(p.get("id")): p for p in av}
            out = [by_id[str(i)] for i in curated if str(i) in by_id]
            if out:
                return out[:24]
        featured = {str(x) for x in (home.get("featuredProductIds") or [])} if isinstance(home.get("featuredProductIds"), list) else set()

        def rank(p):
            if p.get("personalized"):
                return 0
            if is_bestseller(p):
                return 1
            if str(p.get("id")) in featured:
                return 2
            if str(p.get("category") or "").lower() in GIFT_CATS:
                return 3
            if card_view(p, surcharges, now)["is_promo"]:
                return 4
            return 9
        rows = sorted(((rank(p), i, p) for i, p in enumerate(av)), key=lambda r: (r[0], r[1]))
        out = [p for r, _, p in rows if r < 9]
        seen = {str(p.get("id")) for p in out}
        for p in home_list(products, cfg, surcharges, n=24):
            if len(out) >= 12:
                break
            if str(p.get("id")) not in seen:
                out.append(p)
                seen.add(str(p.get("id")))
        return out[:24]
    raise KeyError(slug)
