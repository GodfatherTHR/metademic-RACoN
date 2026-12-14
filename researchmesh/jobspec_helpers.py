"""Small constructors used by examples and tests."""
from __future__ import annotations

from researchmesh.protocol import JobSpec, TaskResources, TaskSpec


def one_task(
    name: str,
    image: str,
    command: list[str] | None = None,
    *,
    cpu_cores: float = 1.0,
    ram_mb: int = 512,
    gpu_count: int = 0,
    timeout_s: float = 600.0,
    max_credits: float = 5.0,
    inputs: list[str] | None = None,
    network: str = "none",
) -> JobSpec:
    return JobSpec(
        name=name,
        max_credits=max_credits,
        tasks=[
            TaskSpec(
                name="main",
                image=image,
                command=command or [],
                resources=TaskResources(
                    cpu_cores=cpu_cores,
                    ram_mb=ram_mb,
                    gpu_count=gpu_count,
                    network=network,
                ),
                timeout_s=timeout_s,
                inputs=inputs or [],
            )
        ],
    )
