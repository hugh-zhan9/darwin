"""Developer-only extraction; runtime never reads the Hermes checkout."""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import subprocess
import textwrap

REVISION = '593aa74c6182ce2e5e23bc102daaaae71710c05d'
parser = argparse.ArgumentParser()
parser.add_argument('source', type=Path)
args = parser.parse_args()
revision = subprocess.check_output(['git', '-C', str(args.source), 'rev-parse', 'HEAD'], text=True).strip()
if revision != REVISION:
    parser.error(f'Expected reviewed Hermes revision {REVISION}')
root = Path(__file__).resolve().parents[1]
out = root / 'python/god_feishu/vendor'
out.mkdir(parents=True, exist_ok=True)
manifest = {'repository': 'https://github.com/NousResearch/hermes-agent', 'revision': revision, 'symbols': []}

def read(relative):
    source = (args.source / relative).read_text()
    # Never silently include an unreviewed local edit.
    committed = subprocess.check_output(['git', '-C', str(args.source), 'show', f'{REVISION}:{relative}'], text=True)
    if source != committed:
        raise SystemExit(f'Uncommitted source differs: {relative}')
    return source, ast.parse(source)

def extract(relative, roots, methods=()):
    source, tree = read(relative)
    symbols = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            symbols[node.name] = node
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    symbols[target.id] = node
    selected = set(roots)
    while True:
        before = len(selected)
        for name in list(selected):
            selected.update(n.id for n in ast.walk(symbols[name]) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and n.id in symbols)
        if len(selected) == before:
            break
    nodes = [(name, symbols[name], False) for name in selected]
    for owner, name in methods:
        node = next(n for n in symbols[owner].body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name)
        nodes.append((f'{owner}.{name}', node, True))
    chunks, method_chunks = [], []
    lines = source.splitlines(keepends=True)
    for name, node, method in sorted(nodes, key=lambda pair: pair[1].lineno):
        start = min([node.lineno] + [d.lineno for d in getattr(node, 'decorator_list', [])])
        value = ''.join(lines[start - 1:node.end_lineno])
        manifest['symbols'].append({'source': relative, 'symbol': name, 'start': start, 'end': node.end_lineno, 'sha256': hashlib.sha256(value.encode()).hexdigest()})
        (method_chunks if method else chunks).append(value)
    return '\n\n'.join(chunks), '\n\n'.join(method_chunks)

functions, methods = extract('plugins/platforms/feishu/adapter.py', [
    'normalize_feishu_message', '_strip_edge_self_mentions', '_build_markdown_post_payload',
    '_MARKDOWN_HINT_RE', '_run_official_feishu_ws_client',
], [('FeishuAdapter', name) for name in [
    '_build_outbound_payload', '_send_raw_message', '_response_succeeded', '_build_lark_client',
    '_build_reply_message_body', '_build_reply_message_request', '_build_create_message_body',
    '_build_create_message_request', '_build_update_message_body', '_build_update_message_request',
]])
header = '''# Extracted from Hermes Agent (MIT), copyright 2025 Nous Research.
# See HERMES-LICENSE and manifest.json. Selected symbols are verbatim upstream.
from __future__ import annotations
import asyncio
import json
import logging
import re
import threading
import uuid
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Dict, List, Literal, Optional, Sequence
import lark_oapi as lark
from lark_oapi.api.im.v1 import (
    CreateMessageRequest, CreateMessageRequestBody, ReplyMessageRequest,
    ReplyMessageRequestBody, UpdateMessageRequest, UpdateMessageRequestBody,
)
logger = logging.getLogger(__name__)
'''
(out / 'feishu.py').write_text(header + '\n' + functions + '\n\nclass FeishuAdapterParts:\n' + methods)
functions, methods = extract('gateway/platforms/base.py', ['_custom_unit_to_cp'], [('BasePlatformAdapter', 'truncate_message')])
(out / 'messages.py').write_text('''# Extracted from Hermes Agent (MIT), copyright 2025 Nous Research.
# See HERMES-LICENSE and manifest.json.
from __future__ import annotations
from typing import Callable, List, Optional
''' + functions + '\n\nclass MessageParts:\n' + methods)
(out / 'HERMES-LICENSE').write_text((args.source / 'LICENSE').read_text())
(out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
(out / '__init__.py').touch()
(out.parent / '__init__.py').touch()
print(f'Extracted {len(manifest["symbols"])} symbols at {revision}')
