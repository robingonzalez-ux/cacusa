# Changelog — CACUSA by Taitus

Este repo es público, así que este archivo es deliberadamente un resumen —
el historial completo y técnico de cada cambio (incluyendo arreglos de
seguridad) vive en el repo privado **`robingonzalez-ux/roggi-notas`**.

No incluye los cientos de commits automáticos `[Admin] Productos` /
`Imagen:` que se generan cada vez que Tita o Robin agregan, editan o suben
fotos de un producto desde el panel admin — eso es mantenimiento normal del
catálogo, no versionamiento del sitio.

Para el historial detallado de cualquier cambio, ver el repo privado o el
historial de git de este repositorio (`git log`).

## 2026-12-07 — Envío internacional con precio de USPS y pago con tarjeta

- Fuera de EE.UU. y Ecuador (Colombia, Perú, México y "Otro", ahora con lista de países) el checkout muestra el costo ESTIMADO de envío de USPS (el más barato entre First-Class Package International y Priority Mail International) con un aviso de que puede variar, y permite pagar con tarjeta, Apple Pay o Google Pay. Coordinar por WhatsApp sigue disponible y es lo que queda si USPS no responde.
- Sin envío gratis desde $90 (solo EE.UU.), sin cupón de envío gratis y sin impuesto de EE.UU. El monto lo recalcula el servidor; la guía se sigue haciendo a mano en Click-N-Ship.

## 2026-12-02 — Un producto en más de una categoría

- Campo opcional `extraCategories` (máx. 3) en cada producto de `data/products.json`: además de su categoría principal (`category`), el producto aparece en el filtro, el listado, la página física y los contadores de esas categorías. La ficha, el canonical, las migas, el JSON-LD y el catálogo `<noscript>` siguen solo con la principal (una sola URL por producto). Se asigna desde el panel ("También aparece en").

## 2026-11-30 — Decisiones de Robin: nombres, precios redondos, Zelle e impuestos

- "Anillo doble GG" pasa a "Anillo doble eslabón marinero" (EN "Double mariner link ring") y el set "GG" a "Set cadena y aretes eslabón marinero"; las URLs viejas redirigen a las nuevas (`data/url_aliases.json`, fuera del sitemap).
- Precio con tarjeta redondeado al dólar entero (base × 1.04, mitad hacia arriba); Zelle/transferencia sigue pagando el precio base y el checkout muestra el ahorro real.
- Se quitó la frase que comparaba la seguridad de Zelle con la de una tarjeta.
- El impuesto se registra en Square como impuesto (no como un artículo) y la tienda lo calcula igual que Square.

## 2026-11-29 — Tienda wave 3

- Un solo menú en todo el sitio (colecciones, categorías, Lovers, guías, carrito e idioma), con menú lateral en el celular.
- 5 colecciones con página propia: Novedades, Más vendidos, Menos de $30, Regalos y Personalizables.
- Medidor de talla de anillo en la guía de tallas; vista previa del grabado; vistos recientemente; "Completa el look"; aviso cuando vuelve una pieza agotada; tarjeta de regalo con vista previa.
- SEO: páginas EN con texto en inglés en el HTML, categorías y fichas con enlaces reales a productos, stock real en los datos estructurados, imágenes para compartir en JPG, sitemap con fecha por página.

## 2026-09-27 — SEO y presencia online

- Bing recibe las URLs del sitemap por IndexNow automáticamente.
- Guías con versión en inglés propia (`en/<guía>.html`) y enlaces a categorías/productos con URLs limpias.
- Páginas de producto con foto, precio, descripción y migas en el HTML; categorías con texto de introducción y títulos por búsqueda.
- Títulos de home y tienda, ficha de la marca unificada (teléfono), buscador `?q=`, sin "personalización gratis".
- 45 fotos que eran PNG con nombre .webp recomprimidas (~31 MB → ~1.3 MB); el panel ya no las genera así desde iPhone.
