"""Lista de materiales por variante de montaje, en el formato de JLCPCB.

Uso: python tools/bom.py placa-base-heltec

Variantes (campo "variante" de cada pieza en design.py):
  nodo    -> base
  eth     -> base + eth
  eth-poe -> base + eth + poe
  4g      -> base + 4g
Escribe bom-<variante>.csv con Comment, Designator, Footprint, LCSC, y una
columna Verificar con lo que falta cerrar antes de encargar.
"""
import os, sys, csv, re, collections
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gen_sch import load

VARIANTS = {
    'nodo': {'base'},
    'eth': {'base', 'eth'},
    'eth-poe': {'base', 'eth', 'poe'},
    '4g': {'base', '4g'},
}


def natural(ref):
    m = re.match(r'([A-Z#]+)(\d+)', ref)
    return (m.group(1), int(m.group(2))) if m else (ref, 0)


def main(project):
    parts = [p for p in load(project).PARTS if not p[0].startswith('#') and p[3]]
    os.makedirs(os.path.join(project, 'bom'), exist_ok=True)
    for variant, keep in VARIANTS.items():
        groups = collections.OrderedDict()
        for ref, sym, value, fp, nets, extra in parts:
            if extra['variante'] not in keep or fp.startswith('MountingHole:') or fp.startswith('TestPoint:'):
                continue
            key = (value, fp.split(':')[1], extra.get('lcsc', ''))
            g = groups.setdefault(key, {'refs': [], 'verificar': set()})
            g['refs'].append(ref)
            if 'verificar' in extra:
                g['verificar'].add(extra['verificar'])
        path = os.path.join(project, 'bom', 'bom-%s.csv' % variant)
        with open(path, 'w', newline='', encoding='utf-8') as f:
            w = csv.writer(f)
            w.writerow(['Comment', 'Designator', 'Footprint', 'LCSC', 'Cantidad', 'Verificar'])
            for (value, fp, lcsc), g in sorted(groups.items(), key=lambda kv: natural(kv[1]['refs'][0])):
                refs = sorted(g['refs'], key=natural)
                w.writerow([value, ','.join(refs), fp, lcsc, len(refs), '; '.join(sorted(g['verificar']))])
        print('%-8s %3d piezas, %2d referencias distintas -> %s' % (
            variant, sum(len(g['refs']) for g in groups.values()), len(groups), path))


if __name__ == '__main__':
    main(sys.argv[1])
