from __future__ import annotations

import hashlib
import time

import pytest
from protocols.crypto import (
    generate_keypair,
    load_public_key_from_hex,
    public_key_to_hex,
    sign_message,
    verify_signature,
)
from researchmesh.protocol import (
    JobSpec,
    NodeCapabilities,
    TaskAssignment,
    TaskResultRequest,
    TaskSpec,
    WorkerEnrollRequest,
    WorkerHeartbeat,
)


def _submit(client, headers, spec: JobSpec):
    return client.post("/api/v1/jobs", json=spec.model_dump(mode="json"), headers=headers)


def _claim(client, provider):
    response = client.post("/worker/v1/tasks/claim", headers=provider.headers)
    assert response.status_code == 200, response.text
    return response.json().get("task")


def _heartbeat(client, provider, active_task_id=None):
    message = WorkerHeartbeat(
        node_id=provider.node_id,
        timestamp=time.time(),
        nonce="b" * 16,
        cpu_util_pct=4.0,
        ram_available_mb=30000.0,
        gpu_util_pct=None,
        active_task_id=active_task_id,
        signature="0" * 128,
    )
    message.signature = sign_message(provider.private_key, message.payload_bytes())
    return client.post(
        "/worker/v1/heartbeat",
        json=message.model_dump(mode="json"),
        headers=provider.headers,
    )


def _report(
    client,
    provider,
    assignment: TaskAssignment,
    *,
    status: str = "completed",
    exit_code: int | None = 0,
    error: str | None = None,
    artifact_id: str | None = None,
    signature_override: str | None = None,
):
    payload = TaskResultRequest(
        task_id=assignment.task_id,
        node_id=provider.node_id,
        status=status,
        exit_code=exit_code,
        error=error,
        output_artifact_id=artifact_id,
        metrics={"engine": "test"},
        signature="0" * 128,
    )
    payload.signature = signature_override or sign_message(
        provider.private_key, payload.payload_bytes()
    )
    return client.post(
        f"/worker/v1/tasks/{assignment.task_id}/result",
        json=payload.model_dump(mode="json"),
        headers=provider.headers,
    )


def _upload(client, provider, task_id: str, content: bytes, name: str = "results.txt"):
    digest = hashlib.sha256(content).hexdigest()
    return client.post(
        f"/worker/v1/tasks/{task_id}/artifact",
        files={"file": (name, content, "application/octet-stream")},
        data={"sha256": digest, "name": name},
        headers=provider.headers,
    )


def _single_task_spec(**overrides) -> JobSpec:
    values = {
        "name": "demo job",
        "max_credits": 2.0,
        "tasks": [
            TaskSpec(
                name="main",
                image="python:3.11-slim",
                command=["python", "-c", "print('hello')"],
                timeout_s=120,
            )
        ],
    }
    values.update(overrides)
    return JobSpec(**values)


def test_health_and_dashboard(client) -> None:
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"
    dashboard = client.get("/dashboard")
    assert dashboard.status_code == 200
    assert "ResearchMesh" in dashboard.text
    assert client.get("/api/v1/info").status_code == 401


def test_full_job_lifecycle(client, admin_headers, enroll_provider) -> None:
    submitted = _submit(client, admin_headers, _single_task_spec())
    assert submitted.status_code == 202, submitted.text
    job = submitted.json()
    assert job["status"] == "queued"
    assert job["max_credits"] == 2.0

    info = client.get("/api/v1/info", headers=admin_headers).json()
    assert info["key"]["credit_balance"] == 998.0

    provider = enroll_provider()
    assignment_raw = _claim(client, provider)
    assert assignment_raw is not None
    assignment = TaskAssignment.model_validate(assignment_raw)
    assert assignment.task_id == job["tasks"][0]["id"]
    assert verify_signature(
        load_public_key_from_hex(provider.coordinator_public),
        assignment.payload_bytes(),
        assignment.coordinator_signature,
    )

    logs = client.post(
        f"/worker/v1/tasks/{assignment.task_id}/logs",
        json={
            "task_id": assignment.task_id,
            "chunks": [
                {"seq": 0, "stream": "stdout", "chunk": "hello\n"},
                {"seq": 1, "stream": "stderr", "chunk": "warning\n"},
            ],
        },
        headers=provider.headers,
    )
    assert logs.status_code == 200, logs.text

    content = b"metric,value\naccuracy,0.98\n"
    uploaded = _upload(client, provider, assignment.task_id, content)
    assert uploaded.status_code == 200, uploaded.text
    artifact_id = uploaded.json()["id"]

    reported = _report(client, provider, assignment, artifact_id=artifact_id)
    assert reported.status_code == 200, reported.text
    result = reported.json()
    assert result["accepted"] is True
    assert result["charged"] > 0

    detail = client.get(f"/api/v1/jobs/{job['id']}", headers=admin_headers).json()
    assert detail["status"] == "completed"
    assert detail["tasks"][0]["status"] == "completed"
    assert detail["credits_spent"] > 0
    assert detail["budget_remaining"] == pytest.approx(2.0 - detail["credits_spent"])

    balance = client.get("/api/v1/info", headers=admin_headers).json()["key"]["credit_balance"]
    assert balance == pytest.approx(1000.0 - detail["credits_spent"])

    downloaded = client.get(f"/api/v1/artifacts/{artifact_id}", headers=admin_headers)
    assert downloaded.status_code == 200
    assert downloaded.content == content

    task_logs = client.get(
        f"/api/v1/tasks/{assignment.task_id}/logs", headers=admin_headers
    ).json()
    assert [chunk["chunk"] for chunk in task_logs["chunks"]] == ["hello\n", "warning\n"]

    stats = client.get("/api/v1/admin/stats", headers=admin_headers).json()
    assert stats["credits"]["research_charges"] == pytest.approx(detail["credits_spent"])
    assert stats["credits"]["provider_rewards"] > 0
    assert stats["nodes"]["online"] == 1


def test_bad_signature_and_scope(client, admin_headers, enroll_provider) -> None:
    provider = enroll_provider(name="scope-provider")
    submitted = _submit(client, admin_headers, _single_task_spec())
    assert submitted.status_code == 202
    assignment = TaskAssignment.model_validate(_claim(client, provider))
    bad = _report(client, provider, assignment, signature_override="0" * 128)
    assert bad.status_code == 401

    created = client.post(
        "/api/v1/admin/keys",
        json={"name": "read-only", "scopes": ["read"], "credits": 5.0},
        headers=admin_headers,
    )
    assert created.status_code == 201
    read_headers = {"Authorization": f"Bearer {created.json()['token']}"}
    forbidden = _submit(client, read_headers, _single_task_spec(name="not allowed"))
    assert forbidden.status_code == 403
    assert client.get("/api/v1/jobs", headers=read_headers).status_code == 200


def test_invalid_invite_and_revoked_provider(client, admin_headers, enroll_provider) -> None:
    private, _public = generate_keypair()
    request = WorkerEnrollRequest(
        node_name="bad-invite",
        public_key_hex=public_key_to_hex(private.public_key()),
        invite_code="wrong-invite",
        capabilities=NodeCapabilities(cpu_cores=4, ram_total_mb=8000, docker_available=True),
        signature="0" * 128,
    )
    request.signature = sign_message(private, request.payload_bytes())
    response = client.post("/worker/v1/enroll", json=request.model_dump(mode="json"))
    assert response.status_code == 403

    provider = enroll_provider(name="revoke-me")
    revoked = client.patch(
        f"/api/v1/admin/nodes/{provider.node_id}",
        json={"status": "revoked"},
        headers=admin_headers,
    )
    assert revoked.status_code == 200
    _submit(client, admin_headers, _single_task_spec(name="after revoke"))
    assert client.post("/worker/v1/tasks/claim", headers=provider.headers).status_code == 403


def test_downstream_tasks_are_cancelled(client, admin_headers, enroll_provider) -> None:
    spec = JobSpec(
        name="pipeline",
        max_credits=2.0,
        tasks=[
            TaskSpec(name="prepare", image="alpine:3.20", command=["false"]),
            TaskSpec(name="train", image="alpine:3.20", depends_on=["prepare"]),
        ],
    )
    submitted = _submit(client, admin_headers, spec)
    assert submitted.status_code == 202, submitted.text
    job = submitted.json()
    provider = enroll_provider(name="pipeline-provider")
    assignment = TaskAssignment.model_validate(_claim(client, provider))
    failed = _report(client, provider, assignment, status="failed", exit_code=1, error="prepare failed")
    assert failed.status_code == 200, failed.text

    detail = client.get(f"/api/v1/jobs/{job['id']}", headers=admin_headers).json()
    statuses = {task["name"]: task["status"] for task in detail["tasks"]}
    assert statuses["prepare"] == "failed"
    assert statuses["train"] == "cancelled"
    assert detail["status"] == "failed"


def test_retry_on_failure(client, admin_headers, enroll_provider) -> None:
    spec = _single_task_spec(
        name="retry job",
        tasks=[
            TaskSpec(
                name="main",
                image="alpine:3.20",
                command=["true"],
                max_attempts=2,
                retry_on_failure=True,
            )
        ],
    )
    job = _submit(client, admin_headers, spec).json()
    provider = enroll_provider(name="retry-provider")
    first = TaskAssignment.model_validate(_claim(client, provider))
    client.post(
        f"/worker/v1/tasks/{first.task_id}/logs",
        json={
            "task_id": first.task_id,
            "chunks": [{"seq": 0, "stream": "stdout", "chunk": "attempt-one\n"}],
        },
        headers=provider.headers,
    )
    failed = _report(client, provider, first, status="failed", exit_code=1, error="transient")
    assert failed.status_code == 200, failed.text
    assert failed.json().get("retry") is True

    second = TaskAssignment.model_validate(_claim(client, provider))
    assert second.attempt == 2
    client.post(
        f"/worker/v1/tasks/{second.task_id}/logs",
        json={
            "task_id": second.task_id,
            "chunks": [{"seq": 0, "stream": "stdout", "chunk": "attempt-two\n"}],
        },
        headers=provider.headers,
    )
    done = _report(client, provider, second)
    assert done.status_code == 200, done.text
    detail = client.get(f"/api/v1/jobs/{job['id']}", headers=admin_headers).json()
    assert detail["status"] == "completed"
    assert detail["tasks"][0]["attempts"] == 2
    logs = client.get(
        f"/api/v1/tasks/{first.task_id}/logs", headers=admin_headers
    ).json()
    chunks = [chunk["chunk"] for chunk in logs["chunks"]]
    assert "attempt-one\n" in chunks
    assert any("attempt 1 failed" in chunk for chunk in chunks)
    assert "attempt-two\n" in chunks


def test_downstream_receives_upstream_artifact(client, admin_headers, enroll_provider) -> None:
    spec = JobSpec(
        name="data pipeline",
        max_credits=5.0,
        tasks=[
            TaskSpec(name="prepare", image="alpine:3.20", command=["true"]),
            TaskSpec(
                name="analyse",
                image="alpine:3.20",
                command=["cat", "/workspace/input/results.txt"],
                depends_on=["prepare"],
            ),
        ],
    )
    job = _submit(client, admin_headers, spec).json()
    provider = enroll_provider(name="pipeline-data-provider")
    prepare = TaskAssignment.model_validate(_claim(client, provider))
    uploaded = _upload(client, provider, prepare.task_id, b"upstream-data\n")
    assert uploaded.status_code == 200, uploaded.text
    artifact_id = uploaded.json()["id"]
    assert _report(client, provider, prepare, artifact_id=artifact_id).status_code == 200

    analyse = TaskAssignment.model_validate(_claim(client, provider))
    assert analyse.task_name == "analyse"
    assert [item.id for item in analyse.inputs] == [artifact_id]
    downloaded = client.get(f"/worker/v1/artifacts/{artifact_id}", headers=provider.headers)
    assert downloaded.status_code == 200
    assert downloaded.content == b"upstream-data\n"
    assert _report(client, provider, analyse).status_code == 200
    detail = client.get(f"/api/v1/jobs/{job['id']}", headers=admin_headers).json()
    assert detail["status"] == "completed"
    assert [artifact["id"] for artifact in detail["artifacts"]] == [artifact_id]


def test_cancel_running_job(client, admin_headers, enroll_provider) -> None:
    job = _submit(client, admin_headers, _single_task_spec(name="cancel me")).json()
    provider = enroll_provider(name="cancel-provider")
    assignment = TaskAssignment.model_validate(_claim(client, provider))

    cancelled = client.post(f"/api/v1/jobs/{job['id']}/cancel", headers=admin_headers)
    assert cancelled.status_code == 200
    assert cancelled.json()["cancel_requested"] is True

    heartbeat = _heartbeat(client, provider, active_task_id=assignment.task_id)
    assert heartbeat.status_code == 200
    assert assignment.task_id in heartbeat.json()["cancel_tasks"]

    reported = _report(client, provider, assignment, status="cancelled", exit_code=None, error="cancelled by server")
    assert reported.status_code == 200, reported.text

    detail = client.get(f"/api/v1/jobs/{job['id']}", headers=admin_headers).json()
    assert detail["status"] == "cancelled"
    assert detail["tasks"][0]["status"] == "cancelled"
    balance = client.get("/api/v1/info", headers=admin_headers).json()["key"]["credit_balance"]
    assert balance == pytest.approx(1000.0 - detail["credits_spent"])


def test_worker_input_download_authorisation(client, admin_headers, enroll_provider) -> None:
    upload = client.post(
        "/api/v1/artifacts",
        files={"file": ("input.txt", b"hello input", "text/plain")},
        headers=admin_headers,
    )
    assert upload.status_code == 200, upload.text
    artifact_id = upload.json()["id"]
    spec = _single_task_spec(
        name="with input",
        tasks=[
            TaskSpec(
                name="main",
                image="alpine:3.20",
                command=["cat", "/workspace/input/input.txt"],
                inputs=[artifact_id],
            )
        ],
    )
    assert _submit(client, admin_headers, spec).status_code == 202
    provider = enroll_provider(name="input-provider")
    assignment = TaskAssignment.model_validate(_claim(client, provider))
    assert assignment.inputs[0].id == artifact_id
    allowed = client.get(f"/worker/v1/artifacts/{artifact_id}", headers=provider.headers)
    assert allowed.status_code == 200
    assert allowed.content == b"hello input"

    other_private, _ = generate_keypair()
    other_request = WorkerEnrollRequest(
        node_name="other-provider",
        public_key_hex=public_key_to_hex(other_private.public_key()),
        invite_code="test-invite",
        capabilities=NodeCapabilities(cpu_cores=4, ram_total_mb=8000, docker_available=True),
        signature="0" * 128,
    )
    other_request.signature = sign_message(other_private, other_request.payload_bytes())
    other = client.post(
        "/worker/v1/enroll", json=other_request.model_dump(mode="json")
    ).json()
    denied = client.get(
        f"/worker/v1/artifacts/{artifact_id}",
        headers={"Authorization": f"Bearer {other['node_token']}"},
    )
    assert denied.status_code == 404


def test_heartbeat_rejects_tampering(client, enroll_provider) -> None:
    provider = enroll_provider(name="tamper-provider")
    message = WorkerHeartbeat(
        node_id=provider.node_id,
        timestamp=time.time(),
        nonce="c" * 16,
        cpu_util_pct=1.0,
        ram_available_mb=1000.0,
        gpu_util_pct=None,
        active_task_id=None,
        signature="0" * 128,
    )
    message.signature = sign_message(provider.private_key, message.payload_bytes())
    message.nonce = "d" * 16
    response = client.post(
        "/worker/v1/heartbeat",
        json=message.model_dump(mode="json"),
        headers=provider.headers,
    )
    assert response.status_code == 401
