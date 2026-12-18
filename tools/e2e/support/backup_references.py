"""Exercise offline checks on a synthetic SQLite database, never a user's directory."""
import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from maintenance import verify_references

tables = {
    'node_runs': 'outputs_json', 'node_cache': 'value_json', 'workflows': 'document_json',
    'runs': 'snapshot_json', 'events': 'event_json',
}
db = sqlite3.connect(':memory:')
for table, column in tables.items():
    db.execute(f'CREATE TABLE {table} ({column} TEXT)')

asset = 'sha256:' + 'a' * 64
ref = {'asset_id': asset}
external = {'data_type': 'file', 'value': 'remote.txt', **ref}


def check(table, value, expected=None, indexed=()):
    db.execute(f'INSERT INTO {table} VALUES (?)', (json.dumps(value),))
    try:
        verify_references(db, set(indexed))
    except ValueError as error:
        if not expected or expected not in str(error):
            raise
    else:
        if expected:
            raise AssertionError((table, value, expected))
    finally:
        db.rollback()


def local(table, value):
    check(table, value, 'Missing asset index')
    check(table, value, indexed=[asset])


def port(kind, value):
    return {'source': [{'data_type': kind, 'dimension': 'single', 'value': value}]}


for kind in ['object', 'array', 'custom']:
    outputs = port(kind, [external] if kind == 'array' else {'third_party': external})
    check('node_runs', outputs)
    check('node_cache', {'outputs': outputs, 'control': external})
for kind in ['file', 'image', 'video', 'audio', 'asset_ref']:
    local('node_runs', port(kind, ref))
    local('node_cache', {'outputs': port(kind, ref)})
    check('node_runs', port(kind, 'remote.txt'), 'Invalid typed asset reference')
    check('node_runs', {'source': [{'data_type': kind}]}, 'Invalid typed asset reference')
for table in ['workflows', 'runs']:
    check(table, {'nodes': [{'module': 'vendor/tool', 'config': external}], 'metadata': external})
    check(table, {'nodes': [{'config': {'options': external}}]})
    local(table, {'nodes': [{'config': ref}]})
    bridge = dict(ref, file_name='source.txt', mime_type='text/plain', size_bytes=10)
    local(table, {'nodes': [{'module': 'vendor/uploader', 'config': bridge}]})
    local(table, {'nodes': [{'module': 'kemo.builtin.media-tools/asset_input', 'config': ref}]})
    local(table, {'shared_config': {'kemo.builtin.media-tools/asset_input': ref}})
local('node_cache', {'outputs': {}, 'artifacts': [{'asset': {'path': asset}}]})
local('events', {'type': 'node.artifact', 'payload': ref})
check('events', {'type': 'node.log', 'payload': external})
check('node_cache', {'outputs': {}, 'artifacts': [{'asset': {}}]}, 'Missing asset index')
check('events', {'type': 'node.artifact', 'payload': {}}, 'Missing asset index')
db.close()
print('PASS backup reference boundaries')
