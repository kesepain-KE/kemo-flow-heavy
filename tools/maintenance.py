"""Offline data snapshot. Python 3.10+, standard library only. Never overwrite a target."""
import argparse
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import tempfile

TREES = ('cas', 'extensions', 'workflows', 'workspaces')


def check_entry(path):
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError(f'Link or junction rejected: {path}')
    if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
        raise ValueError(f'Special file rejected: {path}')


def files(root, depth=0):
    check_entry(root)
    if depth > 64:
        raise ValueError('Tree too deep')
    for item in root.iterdir():
        check_entry(item)
        if item.is_dir():
            if item.name in ('.git', 'node_modules'):
                raise ValueError(f'Unsupported checkout or dependencies: {item}')
            yield from files(item, depth + 1)
        else:
            yield item


def hashes(root):
    result = {}
    for path in files(root):
        digest = hashlib.sha256()
        with path.open('rb') as src:
            for chunk in iter(lambda: src.read(1024 * 1024), b''):
                digest.update(chunk)
        key = path.relative_to(root).as_posix()
        result[key] = digest.hexdigest()
        if key.startswith(('cas/blobs/sha256/', 'cas/objects/sha256/')) and result[key] != path.name:
            raise ValueError(f'CAS digest mismatch: {key}')
    return result


@contextmanager
def lease(data):
    lock = data / '.registry.lock'
    check_entry(lock)
    with lock.open('r+b') as handle:
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise ValueError('Data directory busy: stop the host and offline clients first') from exc
        yield


ASSET_INPUT = 'kemo.builtin.media-tools/asset_input'


def output_assets(outputs):
    # DataValue is the boundary: object/array/custom payloads are opaque application data.
    for values in outputs.values():
        if not isinstance(values, list):
            raise ValueError('Invalid output port')
        for item in values:
            if item['data_type'] in ('file', 'asset_ref', 'image', 'video', 'audio'):
                ref = item.get('value')
                if not isinstance(ref, dict) or not isinstance(ref.get('asset_id'), str):
                    raise ValueError('Invalid typed asset reference')
                yield ref['asset_id']


def config_assets(module, config):
    if not isinstance(config, dict):
        return
    # Legacy documents omit module. Studio request_asset_upload writes four direct fields.
    if module not in (None, ASSET_INPUT) and not {'mime_type', 'file_name', 'size_bytes'} <= config.keys():
        return
    asset = config.get('asset_id')
    if asset not in (None, ''):
        yield asset


def references(table, value):
    if table == 'node_runs':
        yield from output_assets(value)
    elif table == 'node_cache':
        for entry in value.get('artifacts', []):
            yield entry.get('asset', {}).get('path')
        yield from output_assets(value.get('outputs', {}))
    elif table == 'events':
        if value['type'] == 'node.artifact':
            yield value.get('payload', {}).get('asset_id')
    elif table in ('workflows', 'runs'):
        for node in value.get('nodes', []):
            yield from config_assets(node.get('module'), node.get('config'))
        for module, config in value.get('shared_config', {}).items():
            yield from config_assets(module, config)


def verify_references(db, indexed):
    for table, column in [('node_runs', 'outputs_json'), ('runs', 'snapshot_json'),
                          ('workflows', 'document_json'), ('node_cache', 'value_json'),
                          ('events', 'event_json')]:
        rows = db.execute(f'SELECT rowid, {column} FROM {table} WHERE {column} IS NOT NULL')
        for row, raw in rows:
            try:
                for ref in references(table, json.loads(raw)):
                    if not isinstance(ref, str) or ref not in indexed:
                        raise ValueError('Missing asset index')
            except (KeyError, TypeError, AttributeError, ValueError) as exc:
                raise ValueError(f'Invalid record ({table}/{row}): {exc}') from exc


def verify(snapshot):
    root = snapshot / 'data'
    manifest = snapshot / 'manifest.json'
    check_entry(manifest)
    saved = json.loads(manifest.read_text(encoding='utf-8'))
    actual = hashes(root)
    if saved != {'format': 1, 'sha256': actual} or 'kemo.db' not in actual:
        raise ValueError('Snapshot checksum or format mismatch')
    if any(k != 'kemo.db' and k.split('/')[0] not in TREES for k in actual):
        raise ValueError('Unexpected data file')
    uri = (root / 'kemo.db').as_uri() + '?mode=ro&immutable=1'
    with closing(sqlite3.connect(uri, uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('Database integrity check failed')
        indexed = set()
        for asset, sha, size in db.execute('SELECT asset_id,sha256,size_bytes FROM assets'):
            if asset != 'sha256:' + sha or len(sha) != 64 or any(c not in '0123456789abcdef' for c in sha):
                raise ValueError('Invalid asset identity')
            indexed.add(asset)
            key = f'cas/blobs/sha256/{sha[:2]}/{sha}'
            if actual.get(key) != sha or (root / key).stat().st_size != size:
                raise ValueError(f'Asset missing or damaged: {sha}')
        verify_references(db, indexed)
    return actual


def backup(source, stage):
    check_entry(source / 'kemo.db')
    with lease(source):
        root = stage / 'data'
        root.mkdir(mode=0o700)
        with closing(sqlite3.connect((source / 'kemo.db').as_uri() + '?mode=ro', uri=True)) as db:
            with closing(sqlite3.connect(root / 'kemo.db')) as dst:
                db.backup(dst)
                dst.execute('PRAGMA journal_mode=DELETE')
        for tree in TREES:
            path = source / tree
            if os.path.lexists(path):
                for item in files(path):
                    dest = root / item.relative_to(source)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(item, dest)
        (stage / 'manifest.json').write_text(json.dumps({'format': 1, 'sha256': hashes(root)}), encoding='utf-8')
    verify(stage)
    return stage


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['backup', 'restore', 'verify'])
    parser.add_argument('source', type=Path)
    parser.add_argument('target', type=Path, nargs='?')
    args = parser.parse_args()
    src = args.source.resolve(strict=True)
    if args.action == 'verify':
        if args.target:
            parser.error('verify takes no destination')
        verify(src)
        return
    if not args.target or os.path.lexists(args.target):
        parser.error('Provide a new destination')
    target = args.target.resolve()
    if target.is_relative_to(src):
        parser.error('Destination must be outside the source')
    if args.action == 'restore':
        expected = verify(src)
    else:
        with lease(src):
            pass
    stage = Path(tempfile.mkdtemp(prefix='.kemo-stage-', dir=target.parent))
    if args.action == 'backup':
        stage = backup(src, stage)
    else:
        for item in files(src / 'data'):
            dest = stage / item.relative_to(src / 'data')
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(item, dest)
        if hashes(stage) != expected:
            raise ValueError('Restored files failed verification')
        (stage / '.registry.lock').touch()
    if os.path.lexists(target):
        raise FileExistsError(target)
    stage.rename(target)


if __name__ == '__main__':
    try:
        main()
        print('OK')
    except (OSError, ValueError, sqlite3.Error) as error:
        sys.exit(str(error))
