#!/usr/bin/env python3
"""
Genera variantes WebP responsivas de las fotos del catálogo (wave 2, "imágenes más rápidas"):
por cada ui_kits/store/images/<nombre>.(webp|jpg|jpeg|png) escribe al lado
<nombre>-320.webp, <nombre>-640.webp y <nombre>-960.webp.

La tienda (ui_kits/store/app.js y en/, store_prerender.py para el HTML estático) arma el
srcset con esos 3 nombres fijos y descriptores 320w/640w/960w, así que siempre se generan los 3
y cada uno mide exactamente ese ancho (si la original es más angosta se escala hacia arriba:
el navegador la mostraría igual de agrandada, y un archivo más angosto que su descriptor hace
que calcule mal la densidad). Mientras una variante no exista (foto recién subida desde el panel, antes de que corra
este paso), el navegador cae a la original gracias al listener de 'error' de las plantillas.

Idempotente: una variante que ya existe no se vuelve a escribir (el panel sube cada foto con un
nombre nuevo, con la fecha adelante; git no conserva fechas de archivo, así que no se compara
por fecha). Para regenerar una variante a propósito, borrarla. Nunca procesa sus propias
salidas (*-320/-640/-960.webp) como originales. Borra las variantes huérfanas (su original ya
no existe) para no dejar basura cuando el panel borra una foto.

Wave 3: además escribe <nombre>-og.jpg de 1200×630 (JPEG) para og:image/twitter:image — WebP no se
ve bien en las vistas previas de iMessage/LinkedIn/algunos WhatsApp. La pieza va entera (contain)
sobre un fondo de la misma foto, ampliada, desenfocada y aclarada: nunca se recorta la joya.
generate_product_pages.py apunta og:image a ese JPG en cuanto existe (si no, deja la original).

Corre en .github/workflows/image-variants.yml (cada vez que cambia ui_kits/store/images/**).
Necesita Pillow (pip install Pillow). Uso: python3 generate_image_variants.py [--check]
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
IMAGES = ROOT / "ui_kits" / "store" / "images"
WIDTHS = (320, 640, 960)
QUALITY = 78
VARIANT_RE = re.compile(r"-(?:320|640|960)\.webp$", re.I)
OG_RE = re.compile(r"-(?:og|tt)\.jpg$", re.I)
OG_SIZE = (1200, 630)
OG_QUALITY = 84
# TikTok Shop (carga masiva): JPG cuadrado 1000x1000, la foto entera sobre blanco. TikTok no
# acepta WebP como foto de producto; mínimo 600x600, recomendado 1:1.
TT_SIZE = 1000
TT_QUALITY = 88
ORIG_EXT = {".webp", ".jpg", ".jpeg", ".png"}


def variant_path(orig: Path, w: int) -> Path:
    return orig.with_name(f"{orig.stem}-{w}.webp")


def og_path(orig: Path) -> Path:
    return orig.with_name(f"{orig.stem}-og.jpg")


def tt_path(orig: Path) -> Path:
    return orig.with_name(f"{orig.stem}-tt.jpg")


def make_tt(im, Image):
    """1000x1000: la foto entera (contain) centrada sobre blanco, con un margen. Sin alfa."""
    S = TT_SIZE
    src = im.convert("RGBA")
    flat = Image.new("RGB", src.size, (255, 255, 255))
    flat.paste(src, mask=src.split()[3])
    fit = min((S - 40) / flat.width, (S - 40) / flat.height)
    fg = flat.resize((max(1, round(flat.width * fit)), max(1, round(flat.height * fit))), Image.LANCZOS)
    out = Image.new("RGB", (S, S), (255, 255, 255))
    out.paste(fg, ((S - fg.width) // 2, (S - fg.height) // 2))
    return out


def make_og(im, Image, ImageFilter):
    """1200x630: fondo = la misma foto en modo cover, desenfocada y aclarada; encima la foto
    entera (contain, con un margen). Sin canal alfa (JPEG)."""
    W, H = OG_SIZE
    src = im.convert("RGBA")
    flat = Image.new("RGB", src.size, (254, 248, 255))
    flat.paste(src, mask=src.split()[3])
    scale = max(W / flat.width, H / flat.height)
    bg = flat.resize((max(W, round(flat.width * scale)), max(H, round(flat.height * scale))), Image.LANCZOS)
    left, top = (bg.width - W) // 2, (bg.height - H) // 2
    bg = bg.crop((left, top, left + W, top + H)).filter(ImageFilter.GaussianBlur(28))
    bg = Image.blend(bg, Image.new("RGB", (W, H), (254, 248, 255)), 0.45)
    fit = min((W - 80) / flat.width, (H - 40) / flat.height)
    fg = flat.resize((max(1, round(flat.width * fit)), max(1, round(flat.height * fit))), Image.LANCZOS)
    bg.paste(fg, ((W - fg.width) // 2, (H - fg.height) // 2))
    return bg


def originals():
    if not IMAGES.exists():
        return []
    return sorted(p for p in IMAGES.iterdir()
                  if p.is_file() and p.suffix.lower() in ORIG_EXT and not VARIANT_RE.search(p.name)
                  and not OG_RE.search(p.name))


def main():
    check = "--check" in sys.argv
    try:
        from PIL import Image, ImageFilter, ImageOps
    except ImportError:
        sys.exit("Falta Pillow: pip install Pillow")
    written = skipped = removed = failed = 0
    origs = originals()
    expected = set()
    for orig in origs:
        targets = [(w, variant_path(orig, w)) for w in WIDTHS] + [("og", og_path(orig)), ("tt", tt_path(orig))]
        expected.update(t for _, t in targets)
        todo = [(w, t) for w, t in targets if not t.exists()]
        if not todo:
            skipped += len(targets)
            continue
        if check:
            written += len(todo)
            continue
        try:
            with Image.open(orig) as src:
                im = ImageOps.exif_transpose(src)
                if im.mode not in ("RGB", "RGBA"):
                    im = im.convert("RGBA" if "A" in im.getbands() else "RGB")
                for w, target in todo:
                    tmp = target.with_name(target.name + ".tmp")
                    if w == "tt":
                        make_tt(im, Image).save(tmp, "JPEG", quality=TT_QUALITY, optimize=True, progressive=True)
                        tmp.replace(target)
                        written += 1
                        continue
                    if w == "og":
                        make_og(im, Image, ImageFilter).save(tmp, "JPEG", quality=OG_QUALITY, optimize=True, progressive=True)
                        tmp.replace(target)
                        written += 1
                        continue
                    # Cada variante mide EXACTAMENTE w px de ancho (aunque la original sea más
                    # angosta): el srcset declara "320w/640w/960w" y, si el archivo midiera menos,
                    # el navegador calcularía mal la densidad (foto "agrandada", LCP mal medido).
                    if im.width != w:
                        out = im.resize((w, max(1, round(im.height * w / im.width))), Image.LANCZOS)
                    else:
                        out = im
                    out.save(tmp, "WEBP", quality=QUALITY, method=6)
                    tmp.replace(target)
                    written += 1
        except Exception as e:  # una foto rota no frena las demás
            failed += 1
            print(f"Aviso: no se pudo procesar {orig.name}: {e}")
    # Variantes huérfanas (la original ya no existe)
    for p in sorted(list(IMAGES.glob("*.webp")) + list(IMAGES.glob("*-og.jpg")) + list(IMAGES.glob("*-tt.jpg"))) if IMAGES.exists() else []:
        if (VARIANT_RE.search(p.name) or OG_RE.search(p.name)) and p not in expected:
            if not check:
                p.unlink()
            removed += 1
    print(f"{len(origs)} originales · {written} variantes {'por escribir' if check else 'escritas'} · "
          f"{skipped} ya estaban · {removed} huérfanas {'por borrar' if check else 'borradas'} · {failed} con error")
    if check:
        sys.exit(1 if (written or removed) else 0)


if __name__ == "__main__":
    main()
