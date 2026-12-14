from __future__ import annotations

import pytest
from pydantic import ValidationError

from researchmesh.jobspec_helpers import one_task
from researchmesh.protocol import JobSpec, TaskSpec


def test_job_spec_rejects_cycles() -> None:
    with pytest.raises(ValidationError):
        JobSpec(
            name="cycle",
            tasks=[
                TaskSpec(name="a", image="alpine", depends_on=["b"]),
                TaskSpec(name="b", image="alpine", depends_on=["a"]),
            ],
        )


def test_job_spec_rejects_duplicate_names() -> None:
    with pytest.raises(ValidationError):
        JobSpec(
            name="dupes",
            tasks=[TaskSpec(name="a", image="alpine"), TaskSpec(name="a", image="alpine")],
        )


def test_task_rejects_path_traversal() -> None:
    with pytest.raises(ValidationError):
        TaskSpec(name="a", image="alpine", output_path="../escape")


def test_task_rejects_bad_artifact_id() -> None:
    with pytest.raises(ValidationError):
        TaskSpec(name="a", image="alpine", inputs=["../../etc/passwd"])


def test_job_spec_topological_order() -> None:
    job = JobSpec(
        name="pipeline",
        tasks=[
            TaskSpec(name="c", image="alpine", depends_on=["b"]),
            TaskSpec(name="a", image="alpine"),
            TaskSpec(name="b", image="alpine", depends_on=["a"]),
        ],
    )
    order = [task.name for task in job._topological_order()]
    assert order == ["a", "b", "c"]


def test_one_task_helper() -> None:
    spec = one_task("demo", "python:3.11-slim", ["python", "-c", "print(1)"])
    assert isinstance(spec, JobSpec)
    assert spec.tasks[0].command[-1] == "print(1)"
