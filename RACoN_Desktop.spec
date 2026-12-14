# -*- mode: python ; coding: utf-8 -*-
from pathlib import Path

import glob
import os

block_cipher = None

# llama.cpp is part of the product, not an optional system dependency. A build without it
# would produce a desktop that can join the coordinator but cannot answer a single task.
LLAMA_CPP_DIR = next(
    iter(sorted(glob.glob(r"C:\Users\*\AppData\Local\Microsoft\WinGet\Packages\ggml.llamacpp_*"))),
    None,
)
if not LLAMA_CPP_DIR:
    raise SystemExit("llama.cpp not found. Install it first: winget install ggml.llamacpp")

RPC_BINARY = next(
    (
        os.path.join(LLAMA_CPP_DIR, name)
        for name in ('rpc-server.exe', 'ggml-rpc-server.exe')
        if os.path.isfile(os.path.join(LLAMA_CPP_DIR, name))
    ),
    None,
)
if not RPC_BINARY:
    raise SystemExit("llama.cpp RPC server not found. Install it first: winget install ggml.llamacpp")

LLAMA_EXECUTABLES = (
    'rpc-server.exe',
    'ggml-rpc-server.exe',
    'llama-server.exe',
    'llama-cli.exe',
)
llama_binaries = [
    (os.path.join(LLAMA_CPP_DIR, name), 'llama')
    for name in os.listdir(LLAMA_CPP_DIR)
    if name.endswith('.dll') or name in LLAMA_EXECUTABLES
]

datas = [
    ('apps/desktop/dist', 'apps/desktop/dist'),
    ('apps/desktop/icon.ico', 'apps/desktop/icon.ico'),
    ('backend/racon/admin_ui', 'backend/racon/admin_ui'),
] + llama_binaries

hiddenimports = [
    'uvicorn',
    'uvicorn.logging',
    'uvicorn.loops',
    'uvicorn.loops.auto',
    'uvicorn.protocols',
    'uvicorn.protocols.http',
    'uvicorn.protocols.http.auto',
    'uvicorn.protocols.websockets',
    'uvicorn.protocols.websockets.auto',
    'uvicorn.lifespans',
    'uvicorn.lifespans.on',
    'fastapi',
    'starlette',
    'starlette.staticfiles',
    'starlette.responses',
    'pydantic',
    'sqlalchemy',
    'sqlalchemy.sql.default_comparator',
    'backend.racon.api.app',
    'backend.racon.api.routes_status',
    'backend.racon.api.routes_nodes',
    'backend.racon.api.routes_models',
    'backend.racon.api.routes_scheduler',
    'backend.racon.api.routes_jobs',
    'backend.racon.api.routes_benchmarks',
    'backend.racon.api.routes_logs',
    'backend.racon.api.routes_settings',
    'backend.racon.api.routes_engine',
    'backend.racon.api.routes_cloud',
    'backend.racon.api.routes_worker',
    'backend.racon.api.routes_admin',
    'backend.racon.api.coordinator_state',
    'backend.racon.api.routes_openai',
    'backend.racon.orchestration',
    'backend.racon.orchestration.service',
    'backend.racon.orchestration.planner',
    'backend.racon.orchestration.executor',
    'backend.racon.orchestration.selector',
    'backend.racon.orchestration.synthesizer',
    'backend.racon.orchestration.schemas',
    'backend.racon.orchestration.dag',
    'backend.racon.orchestration.model_router',
    'backend.racon.network',
    'backend.racon.network.api_keys',
    'backend.racon.network.broker',
    'backend.racon.network.catalog',
    'backend.racon.network.gateway',
    'backend.racon.network.intent',
    'backend.racon.network.ratelimit',
    'racon.models',
    'racon.models.catalog',
    'racon.models.manager',
    'racon.models.estimate',
    'racon.models.huggingface',
    'racon.models.matching',
    'racon.services.engine_service',
    'racon.storage.migrations',
    'racon.settings',
    'racon.logging_setup',
    'racon.cloud',
    'racon.cloud.supabase',
    'racon.agent',
    'racon.agent.crypto_store',
    'racon.agent.worker',
    'racon.agent.runtime_supervisor',
    'racon.hardware',
    'backend.racon.orchestration.capacity',
    'racon.runtime.llamacpp',
    'racon.runtime.ollama',
    'racon.runtime.registry',
    'racon.runtime.types',
    'racon.runtime.base',
    'racon.runtime.distributed_gguf',
    'racon.runtime.rpc_worker',
    'webview',
    'webview.platforms.winforms',
    'webview.platforms.edgechromium',
    'clr_loader',
    'pythonnet',
]

a = Analysis(
    ['desktop_app.py'],
    pathex=[],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='RACoN_Desktop',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=['apps/desktop/icon.ico'],
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='RACoN_Desktop',
)
