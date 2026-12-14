from __future__ import annotations

from researchmesh.protocol import JobSpec, TaskSpec


def _job(**overrides) -> JobSpec:
    values = {
        "name": "api-job",
        "max_credits": 2.0,
        "tasks": [TaskSpec(name="main", image="alpine:3.20")],
    }
    values.update(overrides)
    return JobSpec(**values)


def test_job_submission_validation_envelope(client, admin_headers) -> None:
    response = client.post(
        "/api/v1/jobs",
        json={"name": "bad", "max_credits": 1.0, "tasks": []},
        headers=admin_headers,
    )
    assert response.status_code == 422
    body = response.json()
    assert body["error"]["code"] == "validation_error"


def test_job_budget_must_be_covered(client, admin_headers) -> None:
    too_big = _job(max_credits=5000.0)
    response = client.post(
        "/api/v1/jobs", json=too_big.model_dump(mode="json"), headers=admin_headers
    )
    assert response.status_code == 402
    assert response.json()["error"]["code"] == "insufficient_credits"


def test_job_ownership_filters(client, admin_headers) -> None:
    created = client.post(
        "/api/v1/admin/keys",
        json={"name": "other", "scopes": ["submit", "read"], "credits": 50.0},
        headers=admin_headers,
    ).json()
    other_headers = {"Authorization": f"Bearer {created['token']}"}
    job = client.post(
        "/api/v1/jobs", json=_job().model_dump(mode="json"), headers=other_headers
    ).json()
    assert client.get(f"/api/v1/jobs/{job['id']}", headers=admin_headers).status_code == 200
    assert client.get(f"/api/v1/jobs/{job['id']}", headers=other_headers).status_code == 200

    third = client.post(
        "/api/v1/admin/keys",
        json={"name": "third", "scopes": ["read"], "credits": 0.0},
        headers=admin_headers,
    ).json()
    third_headers = {"Authorization": f"Bearer {third['token']}"}
    assert client.get(f"/api/v1/jobs/{job['id']}", headers=third_headers).status_code == 404
