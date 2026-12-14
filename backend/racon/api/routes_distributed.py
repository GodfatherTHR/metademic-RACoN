"""Operator controls for the unified layer-RPC bridge."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from backend.racon.distributed.bridge import get_cluster_bridge

router = APIRouter(prefix="/api/v1/admin/distributed", tags=["Distributed"])


@router.get("")
async def distributed_status() -> dict[str, Any]:
    return get_cluster_bridge().status()


@router.post("/start")
async def distributed_start() -> dict[str, Any]:
    return await get_cluster_bridge().start()


@router.post("/stop")
async def distributed_stop() -> dict[str, Any]:
    await get_cluster_bridge().stop()
    return get_cluster_bridge().status()


@router.post("/reconcile")
async def distributed_reconcile() -> dict[str, Any]:
    return await get_cluster_bridge().reconcile_once()
