"""Catalog integrity tests for the network model tiers.

These assertions pin the exact files, sizes and LFS SHA-256 values that were verified
against the Hugging Face API. They never download multi-gigabyte weights.
"""
from __future__ import annotations

import re

from racon.models.catalog import HARDWARE_TIERS, build_catalog, find_entry

_SHA256 = re.compile(r"^[0-9a-f]{64}$")

EXPECTED = {
    "Qwen3.5-9B-Q4_K_M": {
        "tier": "medium_gpu",
        "size": 5680522464,
        "sha256": "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
        "files": 1,
    },
    "Qwen3.5-4B-Q4_K_M": {
        "tier": "low_gpu",
        "size": 2740937888,
        "sha256": "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
        "files": 1,
    },
    "Qwen3.5-35B-A3B-Q4_K_M": {
        "tier": "high_gpu",
        "size": 22016023168,
        "sha256": "3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375",
        "files": 1,
    },
    "Muse-Glimmer-1.5-30B-Q4_K": {
        "tier": "high_gpu",
        "size": 15686273440,
        "sha256": "ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91",
        "files": 1,
    },
    "Inkling-2-Mini-UD-Q4_K_M": {
        "tier": "high_gpu",
        "size": 16610544608,
        "sha256": "78fcedcf93c5d1bfe83e225513b71392bb52259be0eaa5f8899c856a2e5834ae",
        "files": 1,
    },
    "LFM3-1.7B-Q4_K_M": {
        "tier": "cpu",
        "size": 1099627808,
        "sha256": "3793e1e6e2266919d6e015287221b41100175a98eddaba92e111aed3b05c93c4",
        "files": 1,
    },
    "Qwen3.8-27B-UD-Q4_K_M": {
        "tier": "high_gpu",
        "size": 16464440224,
        "sha256": "322e194ff79741c7baa497c240f677f54b201b0efab44ca8e50f122b39123482",
        "files": 1,
    },
    "Ornith-1.5-35B-Q4_K_M": {
        "tier": "high_gpu",
        "size": 21713463040,
        "sha256": "42739874cc2ccfdb8523b23fbe52e29b2a7555c8176737ca9ca0b5d59859d41f",
        "files": 1,
    },
    "LFM3-VL-2B-BF16": {
        "tier": "low_gpu",
        "size": 3466626336 + 378996032,
        "sha256": "a7a514bd201faba4d329ec6d252253272904652576f0557ee84a106544d90298",
        "files": 2,
    },
    "OrcaCyber-Nano-1.0-AI-Defense-DFlash2-Q8_0": {
        "tier": "low_gpu",
        "size": 2056414112 + 927606848,
        "sha256": None,
        "files": 2,
    },
    "Qwen3.5-2B-Q4_K_M": {
        "tier": "cpu",
        "size": 1280835840,
        "sha256": "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
        "files": 1,
    },
    "Spark-X2.6-1.7B-Q4_K_M": {
        "tier": "cpu",
        "size": 1768720512,
        "sha256": "7abd9859c10924be3c583945456fa9b25d0569484876105a7b7376f7938fffb7",
        "files": 1,
    },
    "Ternary-Bonsai-2-4B-PQ2_0": {
        "tier": "cpu",
        "size": 1146465120,
        "sha256": "d406b1e912c0d2a4c124ad10bf38a76ae662fdc4d24b176451403dc7b7f30409",
        "files": 1,
    },
    "Qwen3.5-0.8B-Q4_K_M": {
        "tier": "cpu",
        "size": 532517120 + 204987232,
        "sha256": "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
        "files": 2,
    },
}


def test_every_requested_model_is_catalogued_with_a_real_https_url():
    entries = {entry.id: entry for entry in build_catalog()}
    for model_id, expected in EXPECTED.items():
        entry = entries[model_id]
        assert entry.hardware_tier == expected["tier"]
        assert entry.hardware_tier in HARDWARE_TIERS
        assert entry.total_size_bytes == expected["size"]
        assert len(entry.files) == expected["files"]
        for item in entry.files:
            assert item.url and item.url.startswith("https://huggingface.co/")
            assert item.size_bytes and item.size_bytes > 0
        primary = entry.files[0]
        if expected["sha256"] is None:
            assert entry.requires_auth is True
            assert primary.sha256 is None
        else:
            assert primary.sha256 == expected["sha256"]
            assert _SHA256.match(primary.sha256)


def test_vision_models_carry_an_mmproj_file():
    entries = {entry.id: entry for entry in build_catalog()}
    for model_id in ("LFM3-VL-2B-BF16", "OrcaCyber-Nano-1.0-AI-Defense-DFlash2-Q8_0", "Qwen3.5-0.8B-Q4_K_M"):
        entry = entries[model_id]
        roles = [item.role for item in entry.files]
        assert entry.multimodal is True
        assert "mmproj" in roles
        assert entry.files[0].role == "model"


def test_catalog_ids_are_unique_and_findable():
    entries = build_catalog()
    ids = [entry.id for entry in entries]
    assert len(ids) == len(set(ids))
    for model_id in EXPECTED:
        assert find_entry(entries, model_id) is not None
