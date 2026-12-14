# -*- mode: python ; coding: utf-8 -*-
from pathlib import Path

block_cipher = None

import glob
import os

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

# Optional in-process fallback. The release build installs the wheel, but a source build
# without it must still succeed and simply report mistralrs as unavailable.
mistralrs_datas = []
mistralrs_binaries = []
mistralrs_hiddenimports = []
try:
    from PyInstaller.utils.hooks import collect_all

    _mrs_datas, _mrs_binaries, _mrs_hidden = collect_all('mistralrs')
    mistralrs_datas += _mrs_datas
    mistralrs_binaries += _mrs_binaries
    mistralrs_hiddenimports += _mrs_hidden
except Exception as _mrs_exc:  # pragma: no cover - build-time diagnostic
    print(f'WARNING: mistralrs fallback will not be bundled: {_mrs_exc}')

datas = [
    ('racon/scenarios/sample_scenarios.json', 'racon/scenarios'),
    ('apps/desktop/icon.ico', '.'),
    ('apps/desktop/dist', 'apps/desktop/dist'),
    ('backend/racon/admin_ui', 'backend/racon/admin_ui'),
    ('installer/client.json', '.'),
] + llama_binaries + mistralrs_datas

hiddenimports = [
    'PySide6',
    'PySide6.QtCore',
    'PySide6.QtGui',
    'PySide6.QtWidgets',
    'psutil',
    'platformdirs',
    'sqlite3',
    'cryptography',
    'httpx',
    'fastapi',
    'uvicorn',
    'pydantic',
    'protocols',
    'protocols.models',
    'protocols.crypto',
    'racon',
    'racon.app',
    'racon.config',
    'racon.hardware',
    'racon.core.update_manifest',
    'racon.agent',
    'racon.agent.crypto_store',
    'racon.agent.worker',
    'racon.agent.runtime_supervisor',
    'racon.agent.ipc',
    'racon.coordinator',
    'racon.coordinator.registry',
    'racon.coordinator.invites',
    'racon.coordinator.tasks',
    'racon.coordinator.ingress',
    'racon.coordinator.server',
    'racon.coordinator.power_guard',
    'racon.scenarios',
    'racon.scenarios.loader',
    'racon.scheduler',
    'racon.scheduler.deterministic',
    'racon.scheduler.evaluation',
    'racon.scheduler.laya_adapter',
    'racon.scheduler.models',
    'racon.services',
    'racon.services.benchmark_service',
    'racon.services.monitoring_service',
    'racon.storage',
    'racon.storage.database',
    'racon.storage.repository',
    'racon.ui',
    'racon.ui.chat_panel',
    'racon.ui.benchmark_history',
    'racon.ui.dashboard',
    'racon.ui.main_window',
    'racon.ui.scheduler_lab',
    'racon.ui.settings',
    'racon.ui.worker_panel',
    'racon.ui.styles',
    'racon.runtime',
    'racon.runtime.distributed_gguf',
    'racon.runtime.rpc_worker',
    'racon.runtime.storage_guard',
    'racon.runtime.base',
    'racon.runtime.types',
    'racon.runtime.registry',
    'racon.runtime.llamacpp',
    'racon.runtime.ollama',
    'racon.runtime.mistralrs',
    'racon.client_config',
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
    'racon.desktop',
    'racon.cloud',
    'racon.cloud.supabase',
    'backend',
    'backend.racon',
    'backend.racon.api',
    'backend.racon.api.app',
    'backend.racon.api.routes_engine',
    'backend.racon.api.routes_cloud',
    'backend.racon.api.routes_worker',
    'backend.racon.api.routes_admin',
    'backend.racon.api.coordinator_state',
    'backend.racon.storage.models',
    'backend.racon.orchestration',
    'backend.racon.orchestration.service',
    'backend.racon.orchestration.planner',
    'backend.racon.orchestration.executor',
    'backend.racon.orchestration.selector',
    'backend.racon.orchestration.capacity',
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
]

a = Analysis(
    ['racon/__main__.py'],
    pathex=['.'],
    binaries=mistralrs_binaries,
    datas=datas,
    hiddenimports=hiddenimports + mistralrs_hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter', 'matplotlib', 'scipy', 'torch', 'transformers', 'tokenizers'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='RACoN',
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
    name='RACoN',
)
