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
