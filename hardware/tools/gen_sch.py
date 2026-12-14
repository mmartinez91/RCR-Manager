"""Genera un esquema jerarquico de KiCad a partir de un design.py (piezas + redes).

Uso: python tools/gen_sch.py placa-base-heltec

Una hoja por bloque del design.py. Cada pin lleva un tramo de cable y una
etiqueta global con el nombre de su red, asi que las redes se unen entre hojas
por nombre. Es un punto de partida para seguir editando en KiCad: si se
regenera, se pierde lo editado a mano.
"""
import os, re, sys, uuid, datetime, importlib.util
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kilib
from kilib import q, dump, find, uq

KICAD = kilib.KICAD_SHARE
G = 2.54
STUB = 2.54
CHAR = 1.05          # ancho aproximado de un caracter de 1,27 mm
PAPERS = [('A4', 297, 210), ('A3', 420, 297), ('A2', 594, 420), ('A1', 841, 594)]


def snap(v):
    return round(v / G) * G


def fmt(v):
    s = ('%.4f' % v).rstrip('0').rstrip('.')
    return '0' if s in ('-0', '') else s


def eff(size=1.27, justify=None, hide=False, bold=False):
    s = '(effects (font (size %s %s)%s)' % (fmt(size), fmt(size), ' (bold yes)' if bold else '')
    if justify:
        s += ' (justify %s)' % justify
    if hide:
        s += ' (hide yes)'
    return s + ')'


def load(project):
    spec = importlib.util.spec_from_file_location('design', os.path.join(project, 'design.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Part:
    def __init__(self, ref, lib_id, value, fp, nets, extra):
        self.ref, self.lib_id, self.value, self.fp, self.nets, self.extra = ref, lib_id, value, fp, nets, extra
        lib, name = lib_id.split(':')
        self.sym = kilib.symbol(lib, name)
        self.pins = [p for p in kilib.pins(self.sym) if p[0] in (0, 1)]
        nums = {p[1] for p in self.pins}
        bad = set(nets) - nums
        if bad:
            raise SystemExit('%s: pines inexistentes %s (hay %s)' % (ref, bad, sorted(nums)))
        self.geom = []
        xs, ys = [], []
        for unit, num, name, etype, px, py, ang, length in self.pins:
            x, y = px, -py
            out = {0: (-1, 0), 180: (1, 0), 90: (0, 1), 270: (0, -1)}[int(ang) % 360]
            net = nets.get(num)
            self.geom.append((num, etype, x, y, out, net))
            xs += [x, x - out[0] * length]
            ys += [y, y - out[1] * length]
            reach = STUB + (len(net) * CHAR + 3 if net else 1.0)
            xs.append(x + out[0] * reach)
            ys.append(y + out[1] * reach)
        for e in self.body_points():
            xs.append(e[0]); ys.append(e[1])
        if not xs:
            xs, ys = [-3, 3], [-3, 3]
        self.bbox = (min(xs) - 2, min(ys) - 5, max(xs) + 2, max(ys) + 5)

    def body_points(self):
        pts = []
        for sub in find(self.sym, 'symbol'):
            for g in sub[2:]:
                if not isinstance(g, list):
                    continue
                for key in ('start', 'end', 'center'):
                    for e in find(g, key):
                        pts.append((float(e[1]), -float(e[2])))
                for p in find(g, 'pts'):
                    for xy in find(p, 'xy'):
                        pts.append((float(xy[1]), -float(xy[2])))
        return pts

    @property
    def w(self):
        return self.bbox[2] - self.bbox[0]

    @property
    def h(self):
        return self.bbox[3] - self.bbox[1]


def layout(parts, refs, width, height):
    """Coloca las piezas de un bloque en filas. Devuelve {ref: (part, x, y)} y si cabe."""
    margin, gap = 15.0, 6.0
    x, y, rowh = margin, margin + 12, 0
    placed = {}
    for ref in refs:
        p = parts[ref]
        if x + p.w > width - margin and x != margin:
            x, y = margin, y + rowh + gap
            rowh = 0
        placed[ref] = (p, snap(x - p.bbox[0]), snap(y - p.bbox[1]))
        x += p.w + gap
        rowh = max(rowh, p.h)
    return placed, y + rowh + margin <= height - 35


class Writer:
    def __init__(self, name):
        self.name = name
        self.ns = uuid.uuid5(uuid.NAMESPACE_URL, 'rcr/' + name)

    def uid(self, key):
        return str(uuid.uuid5(self.ns, key))


def symbols_and_labels(wr, placed, sheet_path):
    o, missing_fp = [], []
    for ref, (p, ox, oy) in placed.items():
        if p.fp:
            lib, fpn = p.fp.split(':')
            if not os.path.exists(os.path.join(KICAD, 'footprints', lib + '.pretty', fpn + '.kicad_mod')):
                missing_fp.append((ref, p.fp))
        flags = {k: (find(p.sym, k)[0][1] if find(p.sym, k) else 'yes') for k in ('in_bom', 'on_board')}
        s = ['  (symbol (lib_id %s) (at %s %s 0) (unit 1) (exclude_from_sim no) (in_bom %s) (on_board %s)'
             ' (dnp no) (uuid %s)' % (q(p.lib_id), fmt(ox), fmt(oy), flags['in_bom'], flags['on_board'],
                                      q(wr.uid('s/' + ref)))]
        props = {uq(pr[1]): pr for pr in find(p.sym, 'property')}
        values = {'Reference': ref, 'Value': p.value, 'Footprint': p.fp}
        for key in ['Reference', 'Value', 'Footprint', 'Datasheet', 'Description']:
            pr = props.get(key)
            val = values.get(key, uq(pr[2]) if pr else '')
            at = find(pr, 'at')[0] if pr else ['at', '0', '0', '0']
            e = find(pr, 'effects') if pr else []
            hidden = key not in ('Reference', 'Value') or bool(e and 'hide' in dump(e[0]))
            if ref.startswith('#'):
                hidden = True
            s.append('    (property %s %s (at %s %s %s) %s)' % (
                q(key), q(val), fmt(ox + float(at[1])), fmt(oy - float(at[2])),
                at[3] if len(at) > 3 else '0', eff(hide=hidden)))
        for key in ('variante', 'verificar', 'nota', 'lcsc'):
            if key in p.extra:
                s.append('    (property %s %s (at %s %s 0) %s)' % (
                    q('LCSC' if key == 'lcsc' else key.capitalize()), q(p.extra[key]), fmt(ox), fmt(oy),
                    eff(hide=True)))
        for num, *_ in p.geom:
            s.append('    (pin %s (uuid %s))' % (q(num), q(wr.uid('p/%s/%s' % (ref, num)))))
        s.append('    (instances (project %s (path %s (reference %s) (unit 1)))))' % (
            q(wr.name), q(sheet_path), q(ref)))
        o.extend(s)
        for num, etype, x, y, out, net in p.geom:
            ax, ay = ox + x, oy + y
            if net:
                bx, by = ax + out[0] * STUB, ay + out[1] * STUB
                ang, just = {(-1, 0): (180, 'right'), (1, 0): (0, 'left'),
                             (0, 1): (270, 'right'), (0, -1): (90, 'left')}[out]
                o.append('  (wire (pts (xy %s %s) (xy %s %s)) (stroke (width 0) (type default)) (uuid %s))' % (
                    fmt(ax), fmt(ay), fmt(bx), fmt(by), q(wr.uid('w/%s/%s' % (ref, num)))))
                o.append('  (global_label %s (shape passive) (at %s %s %d) (fields_autoplaced yes) %s (uuid %s)'
                         ' (property "Intersheetrefs" "${INTERSHEET_REFS}" (at %s %s 0) %s))' % (
                             q(net), fmt(bx), fmt(by), ang, eff(justify=just),
                             q(wr.uid('l/%s/%s' % (ref, num))), fmt(bx), fmt(by), eff(hide=True)))
            else:
                o.append('  (no_connect (at %s %s) (uuid %s))' % (
                    fmt(ax), fmt(ay), q(wr.uid('n/%s/%s' % (ref, num)))))
    return o, missing_fp


def header(wr, file_key, paper, title, design, comment):
    return ['(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0")',
            '  (uuid %s)' % q(wr.uid(file_key)),
            '  (paper %s)' % q(paper),
            '  (title_block (title %s) (date %s) (rev %s) (company %s) (comment 1 %s))' % (
                q(title), q(datetime.date.today().isoformat()), q(design.REV), q(design.COMPANY), q(comment))]


def lib_block(placed):
    o, seen = ['  (lib_symbols'], set()
    for ref, (p, ox, oy) in placed.items():
        if p.lib_id not in seen:
            seen.add(p.lib_id)
            o.append('    ' + dump(p.sym, 2))
    return o + ['  )']


def slug(text):
    return re.sub(r'[^a-z0-9]+', '-', text.lower().split(':')[0].split('(')[0]).strip('-')[:28].strip('-')


def write(path, lines):
    open(path, 'w', encoding='utf-8', newline='\n').write('\n'.join(lines) + '\n')


def generate(project):
    design = load(project)
    name = os.path.basename(os.path.normpath(project))
    wr = Writer(name)
    parts = {p[0]: Part(*p) for p in design.PARTS}
    root = wr.uid('root')
    note = 'Generado con tools/gen_sch.py desde design.py'
    sheets, missing = [], []
    for i, (title, refs) in enumerate(design.BLOCKS, start=1):
        sheet_uuid = wr.uid('sheet/%d' % i)
        for paper, W, H in PAPERS:
            placed, fits = layout(parts, refs, W, H)
            if fits:
                break
        fname = '%02d-%s.kicad_sch' % (i, slug(title))
        o = header(wr, 'file/%d' % i, paper, title, design, note)
        o += lib_block(placed)
        o.append('  (text %s (exclude_from_sim no) (at 15 20 0) %s (uuid %s))' % (
            q(title), eff(2.54, 'left bottom', bold=True), q(wr.uid('t/%d' % i))))
        body, miss = symbols_and_labels(wr, placed, '/%s/%s' % (root, sheet_uuid))
        missing += miss
        write(os.path.join(project, fname), o + body + ['  (embedded_fonts no)', ')'])
        sheets.append((title, fname, sheet_uuid))
        print('  hoja %d %s (%s, %d piezas)' % (i, fname, paper, len(placed)))
    o = header(wr, 'root', 'A4', design.TITLE, design, note)
    o.append('  (lib_symbols)')
    for k, (title, fname, su) in enumerate(sheets):
        x, y = 20 + (k % 2) * 135, 30 + (k // 2) * 40
        w, h = 120, 22
        o.append('  (sheet (at %s %s) (size %s %s) (fields_autoplaced yes) (stroke (width 0.1524) (type solid))'
                 ' (fill (color 0 0 0 0.0000)) (uuid %s)' % (x, y, w, h, q(su)))
        o.append('    (property "Sheetname" %s (at %s %s 0) %s)' % (
            q(title[:70]), x, fmt(y - 0.7), eff(justify='left bottom')))
        o.append('    (property "Sheetfile" %s (at %s %s 0) %s)' % (
            q(fname), x, fmt(y + h + 0.6), eff(justify='left top')))
        o.append('    (instances (project %s (path %s (page %s)))))' % (q(name), q('/' + root), q(str(k + 2))))
    o += ['  (sheet_instances (path "/" (page "1")))', '  (embedded_fonts no)', ')']
    path = os.path.join(project, name + '.kicad_sch')
    write(path, o)
    print('esquema:', path, 'hojas', len(sheets), 'piezas', len(parts))
    for ref, fp in missing:
        print('  FALTA HUELLA', ref, fp)
    return path


if __name__ == '__main__':
    generate(sys.argv[1])
