"""Outline the landing's Space Grotesk a↗ mark. Run inside Docker with fonttools."""
from pathlib import Path
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.boundsPen import BoundsPen

root = Path('/workspace')
font = TTFont(root / 'modulos/m6/mobile-validator/assets/fonts/SpaceGrotesk.ttf')
glyphs = font.getGlyphSet(location={'wght': 700} if 'fvar' in font else None)
cmap = font.getBestCmap()
units = font['head'].unitsPerEm
size = 40
scale = size / units
paths = []
x = 7.5
layout = []
boundaries = []
for char in 'a↗':
    if ord(char) not in cmap:
        raise ValueError(f'Missing brand glyph: {char}')
    name = cmap[ord(char)]
    bounds = BoundsPen(glyphs)
    glyphs[name].draw(TransformPen(bounds, (scale, 0, 0, -scale, x, 46)))
    boundaries.append(bounds.bounds)
    layout.append((name, x))
    x += font['hmtx'][name][0] * scale - 7.7

left, top = min(b[0] for b in boundaries), min(b[1] for b in boundaries)
right, bottom = max(b[2] for b in boundaries), max(b[3] for b in boundaries)
fit = 50 / (right - left)
dx, dy = 32 - (left + right) * fit / 2, 32 - (top + bottom) * fit / 2
for name, x in layout:
    pen = SVGPathPen(glyphs, ntos=lambda value: f'{value:.4f}'.rstrip('0').rstrip('.'))
    glyphs[name].draw(TransformPen(pen, (scale * fit, 0, 0, -scale * fit, x * fit + dx, 46 * fit + dy)))
    paths.append(pen.getCommands())

symbol = ''.join(f'<path d="{path}"/>' for path in paths)
target = root / 'integracion/gateway/portada/icons'
target.mkdir(parents=True, exist_ok=True)
svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><title>Auditorio</title><path fill="#dbff73" d="M0 0h64v64H0z"/><g fill="#101110">{symbol}</g></svg>\n'
(target / 'favicon.svg').write_text(svg, encoding='utf-8')
print('Marca vectorial generada desde los glifos de la landing.')
