"""Lectura de simbolos de las librerias de KiCad (s-expressions)."""
import re, os, copy
# Instalacion de KiCad 10: KICAD_SHARE apunta a su carpeta share/kicad.
# Por defecto, la ruta de Linux; en Windows, p. ej.
# C:\Program Files\KiCad\10.0\share\kicad
KICAD_SHARE = os.environ.get("KICAD_SHARE", "/usr/share/kicad")
KLIB = os.path.join(KICAD_SHARE, "symbols")
BS = chr(92)


def tokenize(s):
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c in '()':
            yield c; i += 1
        elif c.isspace():
            i += 1
        elif c == '"':
            j = i + 1; buf = []
            while s[j] != '"':
                if s[j] == BS:
                    buf.append(s[j:j + 2]); j += 2
                else:
                    buf.append(s[j]); j += 1
            yield '"' + ''.join(buf) + '"'; i = j + 1
        else:
            j = i
            while j < n and not s[j].isspace() and s[j] not in '()':
                j += 1
            yield s[i:j]; i = j


def parse(s):
    stack = [[]]
    for t in tokenize(s):
        if t == '(':
            stack.append([])
        elif t == ')':
            x = stack.pop(); stack[-1].append(x)
        else:
            stack[-1].append(t)
    return stack[0][0]


def dump(x, ind=0):
    if not isinstance(x, list):
        return x
    if all(not isinstance(e, list) for e in x):
        return '(' + ' '.join(x) + ')'
    s = '(' + x[0]
    for e in x[1:]:
        s += ('\n' + '  ' * (ind + 1) + dump(e, ind + 1)) if isinstance(e, list) else (' ' + e)
    return s + ')'


def uq(t):
    return t[1:-1] if isinstance(t, str) and t.startswith('"') else t


def q(t):
    return '"' + str(t).replace(BS, BS + BS).replace('"', BS + '"') + '"'


_cache = {}


def library(lib):
    if lib not in _cache:
        _cache[lib] = parse(open(os.path.join(KLIB, lib + '.kicad_sym'), encoding='utf-8').read())
    return _cache[lib]


def find(lst, key):
    return [e for e in lst if isinstance(e, list) and e and e[0] == key]


def raw_symbol(lib, name):
    for e in find(library(lib), 'symbol'):
        if uq(e[1]) == name:
            return e
    raise KeyError(lib + ':' + name)


def symbol(lib, name):
    """Simbolo aplanado (resuelve extends), con nombre lib:name."""
    s = copy.deepcopy(raw_symbol(lib, name))
    ext = find(s, 'extends')
    if ext:
        parent = symbol(lib, uq(ext[0][1]))
        pname = uq(parent[1]).split(':')[-1]
        props = find(s, 'property')
        names = {uq(p[1]) for p in props}
        props += [p for p in find(parent, 'property') if uq(p[1]) not in names]
        other = [e for e in parent[2:] if isinstance(e, list) and e[0] not in ('property', 'symbol')]
        subs = []
        for e in find(parent, 'symbol'):
            e = copy.deepcopy(e)
            e[1] = q(name + uq(e[1])[len(pname):])
            subs.append(e)
        return ['symbol', q(lib + ':' + name)] + other + props + subs
    s[1] = q(lib + ':' + name)
    return s


def pins(sym):
    """[(unit, number, name, etype, x, y, angle, length)]"""
    out = []
    for sub in find(sym, 'symbol'):
        m = re.match(r'.*_(\d+)_(\d+)$', uq(sub[1]))
        unit = int(m.group(1))
        for p in find(sub, 'pin'):
            at = find(p, 'at')[0]
            out.append((unit, uq(find(p, 'number')[0][1]), uq(find(p, 'name')[0][1]), p[1],
                        float(at[1]), float(at[2]), float(at[3]) if len(at) > 3 else 0.0,
                        float(find(p, 'length')[0][1])))
    return out


def prop(sym, key):
    for p in find(sym, 'property'):
        if uq(p[1]) == key:
            return uq(p[2])
