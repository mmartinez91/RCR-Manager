"""ERC de KiCad y comprobacion de que la netlist coincide con design.py.

Uso: python tools/check_sch.py placa-base-heltec

Los avisos de librerias no registradas (lib_symbol_issues,
footprint_link_issues) solo dicen que esta instalacion de KiCad no tiene las
tablas de librerias configuradas; no se cuentan.
"""
import os, sys, json, subprocess, tempfile, collections
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kilib
from gen_sch import load

CLI = os.environ.get("KICAD_CLI", "kicad-cli")
IGNORE = {'lib_symbol_issues', 'footprint_link_issues'}


def main(project):
    name = os.path.basename(os.path.normpath(project))
    sch = os.path.join(project, name + '.kicad_sch')
    tmp = tempfile.mkdtemp()
    erc = os.path.join(tmp, 'erc.json')
    subprocess.run([CLI, 'sch', 'erc', '--format', 'json', '--severity-all', '-o', erc, sch],
                   check=True, capture_output=True)
    v = [x for s in json.load(open(erc, encoding='utf-8'))['sheets'] for x in s['violations']
         if x['type'] not in IGNORE]
    print('ERC:', dict(collections.Counter((x['type'], x['severity']) for x in v)) or 'sin infracciones')
    for x in v:
        print('  %s | %s | %s' % (x['type'], x['description'], [i['description'] for i in x['items']]))

    net = os.path.join(tmp, 'net.net')
    subprocess.run([CLI, 'sch', 'export', 'netlist', '--format', 'kicadsexpr', '-o', net, sch],
                   check=True, capture_output=True)
    tree = kilib.parse(open(net, encoding='utf-8').read())
    got = {}
    for n in kilib.find(kilib.find(tree, 'nets')[0], 'net'):
        nm = kilib.uq(kilib.find(n, 'name')[0][1]).lstrip('/')
        nodes = {(kilib.uq(kilib.find(x, 'ref')[0][1]), kilib.uq(kilib.find(x, 'pin')[0][1]))
                 for x in kilib.find(n, 'node')}
        if not nm.startswith('unconnected-') and not nm.startswith('Net-('):
            got[nm] = nodes
    want = collections.defaultdict(set)
    for ref, sym, value, fp, nets, extra in load(project).PARTS:
        for pin, nm in nets.items() if not ref.startswith('#') else ():
            want[nm].add((ref, pin))
    bad = 0
    for nm in sorted(set(want) | set(got)):
        if want.get(nm, set()) != got.get(nm, set()):
            bad += 1
            print('  RED DISTINTA %s: falta %s, sobra %s' % (
                nm, sorted(want.get(nm, set()) - got.get(nm, set())), sorted(got.get(nm, set()) - want.get(nm, set()))))
    print('Netlist: %d redes, %s' % (len(want), 'coinciden con design.py' if not bad else '%d distintas' % bad))
    return 1 if (v or bad) else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
