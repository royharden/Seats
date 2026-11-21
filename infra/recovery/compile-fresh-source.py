"""Compile exact selected migration bytes; this does not accept or install them.

The Integrator supplies a reconciled selection, including every expected number,
any intentional omission and unresolved source/runtime joins. Unresolved joins
remain in the generated bundle's missing list, so the private installer holds.
No dependency, migration body, omission or acceptance decision is inferred.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re


def compile_selection(selection, base):
    expected = selection['expected_numbers']
    if not expected or not isinstance(expected, list) or any(
        not isinstance(n, str) or re.fullmatch(r'[0-9]{4}', n) is None for n in expected
    ) or expected != sorted(set(expected)):
        raise ValueError('Expected numbers must be explicit, ordered and unique')
    if not isinstance(selection.get('selection_id'), str) or not selection['selection_id'].strip():
        raise ValueError('Named owner-selected revision required')
    missing = selection['unresolved']
    if not isinstance(missing, list) or any(not isinstance(item, str) or not item.strip() for item in missing):
        raise ValueError('Unresolved joins must be explicit nonempty descriptions')
    if not isinstance(selection['files'], list) or not isinstance(selection['omissions'], list):
        raise ValueError('Files and omissions must be JSON lists')
    occupied = set()
    sources = []
    pins = []
    for item in selection['files']:
        name = item['name']
        if not isinstance(name, str) or re.fullmatch(r'[0-9]{4}_[a-z0-9_]+\.sql', name) is None:
            raise ValueError('Invalid numbered migration name')
        number = name[:4]
        if number not in expected or number in occupied:
            raise ValueError('Extra or duplicate numbered migration: ' + number)
        occupied.add(number)
        dependencies = item['depends_on']
        if not isinstance(dependencies, list) or any(
            not isinstance(n, str) or re.fullmatch(r'[0-9]{4}', n) is None for n in dependencies
        ) or len(dependencies) != len(set(dependencies)):
            raise ValueError('Dependencies must be a JSON list of unique four-digit numbers')
        source = base / item['path']
        if source.name != name:
            raise ValueError('Selected name must match source basename; no implicit renumbering')
        # Resolve with no symlink/junction traversal. Source reads never modify
        # shared caches or select unrelated private/credential inputs.
        absolute = source.absolute()
        for part in [absolute, *absolute.parents]:
            if part.is_symlink() or (getattr(part.lstat(), 'st_file_attributes', 0) & 0x400):
                raise ValueError('Linked source is not an exact regular input')
        raw = source.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if digest != item['sha256']:
            raise ValueError('Source byte pin mismatch: ' + name)
        sql = raw.decode('utf-8')
        if hashlib.sha256(sql.encode('utf-8')).hexdigest() != digest:
            raise ValueError('Source UTF-8 round trip differs')
        sources.append({'name': name, 'sha256': digest, 'sql': sql})
        pins.append({'name': name, 'path': str(source.resolve()), 'sha256': digest})
    omissions = []
    for item in selection['omissions']:
        number = item['number']
        if number not in expected or number in occupied or not isinstance(item['reason'], str) or not item['reason'].strip():
            raise ValueError('Invalid, duplicate or unexplained omission')
        occupied.add(number)
        omissions.append({'number': number, 'reason': item['reason']})
    if occupied != set(expected):
        raise ValueError('Unaccounted expected numbers: ' + ','.join(sorted(set(expected) - occupied)))
    numbers = {item['name'][:4] for item in sources}
    for item in selection['files']:
        for predecessor in item['depends_on']:
            if predecessor not in numbers or predecessor >= item['name'][:4]:
                raise ValueError('Missing or nonpreceding dependency for ' + item['name'])
    if not sources:
        raise ValueError('No selected source files')
    sources.sort(key=lambda item: item['name'])
    provenance = 'Selected revision ' + selection['selection_id'] + '; exact bytes only, not source or runtime acceptance'
    body = 'import type {SourceBundle} from "./fresh-source-installation.ts";\n'
    body += '// Generated from a pinned owner selection. No runtime caller bundle.\n'
    body += 'const files=Object.freeze(' + json.dumps(sources, ensure_ascii=True) + '.map(file=>Object.freeze(file)));\n'
    body += 'const missing=Object.freeze(' + json.dumps(missing, ensure_ascii=True) + ');\n'
    body += 'export const CURRENT_SOURCE_BUNDLE:SourceBundle=Object.freeze({files,missing,provenance:' + json.dumps(provenance) + '});\n'
    return body, {'selection_id': selection['selection_id'], 'files': pins, 'omissions': omissions, 'unresolved': missing, 'source_accepted': False, 'runtime_accepted': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('selection', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    raw = args.selection.read_bytes()
    body, receipt = compile_selection(json.loads(raw.decode('utf-8-sig')), args.selection.resolve().parent)
    receipt['selection_sha256'] = hashlib.sha256(raw).hexdigest()
    receipt['output_sha256'] = hashlib.sha256(body.encode('utf-8')).hexdigest()
    receipt_path = args.output.with_suffix('.selection.json')
    if args.output.exists() or receipt_path.exists():
        raise ValueError('Output exists; create a successor instead of overwriting frozen bytes')
    with args.output.open('x', encoding='utf-8', newline='\n') as stream:
        stream.write(body)
    with receipt_path.open('x', encoding='utf-8', newline='\n') as stream:
        stream.write(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps({'output': str(args.output), 'receipt': str(receipt_path), 'files': len(receipt['files']), 'unresolved': len(receipt['unresolved'])}))


if __name__ == '__main__':
    main()
