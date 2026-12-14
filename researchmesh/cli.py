"""Command line interface for ResearchMesh."""
from __future__ import annotations

import json
import logging
import os
import shlex
import socket
import sys
import time
from pathlib import Path
from typing import List, Optional

import httpx
import typer
from rich.console import Console
from rich.table import Table

from researchmesh.config import DEFAULT_SERVER_URL, Settings
from researchmesh.protocol import JobSpec, TaskResources
from researchmesh.version import __version__
from researchmesh.worker import agent as agent_module
from researchmesh.worker.executor import DockerExecutor

app = typer.Typer(help="ResearchMesh: distributed compute sharing for research.", no_args_is_help=True)
provider_app = typer.Typer(help="Enroll and run a compute provider.", no_args_is_help=True)
job_app = typer.Typer(help="Submit and inspect research jobs.", no_args_is_help=True)
nodes_app = typer.Typer(help="Inspect and moderate providers.", no_args_is_help=True)
keys_app = typer.Typer(help="Manage API keys and credits.", no_args_is_help=True)
artifacts_app = typer.Typer(help="Upload input artifacts.", no_args_is_help=True)

app.add_typer(provider_app, name="provider")
app.add_typer(job_app, name="job")
app.add_typer(nodes_app, name="nodes")
app.add_typer(keys_app, name="keys")
app.add_typer(artifacts_app, name="artifacts")

console = Console()


def _version_option(value: bool) -> None:
    if value:
        console.print(f"ResearchMesh {__version__}")
        raise typer.Exit(code=0)


@app.callback()
def _root(
    version: bool = typer.Option(
        False,
        "--version",
        is_eager=True,
        callback=_version_option,
        help="Print the version and exit.",
    ),
) -> None:
    return None


def _die(message: str) -> None:
    console.print(f"[red]{message}[/red]")
    raise typer.Exit(1)


def _resolve_token(token: Optional[str]) -> str:
    value = token or os.environ.get("RESEARCHMESH_TOKEN") or ""
    if not value:
        path = Settings().data_dir / "admin_key.txt"
        if path.exists():
            value = path.read_text(encoding="utf-8").strip()
    if not value:
        _die("An API key is required. Pass --token or set RESEARCHMESH_TOKEN.")
    return value


def _client(server: str, token: str, timeout: float = 30.0) -> httpx.Client:
    return httpx.Client(
        base_url=server.rstrip("/"),
        headers={"Authorization": f"Bearer {token}"},
        timeout=timeout,
    )


def _error(response: httpx.Response) -> str:
    try:
        payload = response.json()
        error = payload.get("error")
        if isinstance(error, dict):
            return str(error.get("message") or error)
        return str(error or payload)
    except Exception:
        return response.text.strip()[:500] or response.reason_phrase


def _check(response: httpx.Response) -> dict:
    if response.status_code >= 400:
        _die(f"HTTP {response.status_code}: {_error(response)}")
    try:
        return response.json()
    except Exception:
        return {}


@app.command()
def version() -> None:
    """Print the ResearchMesh version."""
    console.print(f"ResearchMesh {__version__}")


@app.command()
def server(
    host: str = typer.Option("0.0.0.0", "--host", help="Bind address."),
    port: int = typer.Option(8766, "--port", help="Listen port."),
    data_dir: Optional[Path] = typer.Option(None, "--data-dir", help="Server data directory."),
    invite: Optional[str] = typer.Option(None, "--invite", help="Override the provider invite code."),
    auto_approve: bool = typer.Option(
        True, "--auto-approve/--no-auto-approve", help="Approve providers that use a valid invite."
    ),
) -> None:
    """Run the ResearchMesh server."""
    import uvicorn

    from researchmesh.server.app import create_app

    kwargs: dict = {"host": host, "port": port, "auto_approve_workers": auto_approve}
    if data_dir is not None:
        kwargs["data_dir"] = data_dir
    if invite:
        kwargs["invite_code"] = invite
    settings = Settings(**kwargs)
    settings.ensure_dirs()
    application = create_app(settings)
    runtime = application.state.runtime
    console.print(f"[bold]ResearchMesh {__version__}[/bold] listening on http://{host}:{port}")
    console.print(f"Data directory: {settings.data_dir}")
    console.print(f"Console: http://127.0.0.1:{port}/dashboard")
    console.print(f"Invite code: [cyan]{runtime.invite_code}[/cyan]")
    if runtime.bootstrap_admin_key:
        console.print(f"Admin API key: [cyan]{runtime.bootstrap_admin_key}[/cyan]")
    key_path = settings.data_dir / "admin_key.txt"
    if key_path.exists() and not runtime.bootstrap_admin_key:
        console.print(f"Admin key file: {key_path}")
    console.print("Provider command:")
    console.print(
        f"  rmesh provider enroll --server http://<this-host>:{port} "
        f'--invite {runtime.invite_code} --name "Lab GPU"'
    )
    uvicorn.run(application, host=host, port=port, log_level="info")


@app.command()
def doctor(
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    data_dir: Optional[Path] = typer.Option(None, "--data-dir", help="Local data directory."),
) -> None:
    """Check Docker, the server and the local provider configuration."""
    table = Table(title="ResearchMesh doctor")
    table.add_column("Check")
    table.add_column("Result")
    table.add_column("Detail")

    ok, detail = DockerExecutor().available()
    table.add_row("Docker", "ok" if ok else "failed", detail)

    try:
        response = httpx.get(f"{server.rstrip('/')}/health", timeout=8.0)
        payload = response.json() if response.status_code == 200 else {}
        table.add_row(
            "Server",
            "ok" if response.status_code == 200 else "failed",
            f"HTTP {response.status_code} version={payload.get('version', '?')}",
        )
    except httpx.HTTPError as exc:
        table.add_row("Server", "failed", str(exc))

    config = agent_module.load_worker_config(data_dir)
    if config:
        table.add_row(
            "Provider config",
            "ok",
            f"{config.get('node_id')} -> {config.get('server_url')} ({config.get('trust_state')})",
        )
    else:
        table.add_row("Provider config", "missing", "run rmesh provider enroll")

    key_path = agent_module.worker_dir(data_dir) / "worker_key.bin"
    table.add_row("Provider key", "ok" if key_path.exists() else "missing", str(key_path))
    console.print(table)


# --------------------------------------------------------------------- provider


@provider_app.command("enroll")
def provider_enroll(
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    invite: str = typer.Option(..., "--invite", help="Server invite code."),
    name: str = typer.Option("", "--name", help="Display name for this provider."),
    data_dir: Optional[Path] = typer.Option(None, "--data-dir", help="Local data directory."),
    allow_network: bool = typer.Option(
        True, "--allow-network/--deny-network", help="Allow jobs that request bridge networking."
    ),
    max_concurrent: int = typer.Option(1, "--max-concurrent", min=1, max=1),
) -> None:
    """Enroll this machine as a compute provider."""
    display = name.strip() or socket.gethostname()
    try:
        config = agent_module.enroll(
            server_url=server,
            invite_code=invite,
            name=display,
            data_dir=data_dir,
            allow_network=allow_network,
            max_concurrent_tasks=max_concurrent,
        )
    except RuntimeError as exc:
        _die(str(exc))
    console.print(f"Enrolled as [bold]{config['node_id']}[/bold] ({config['trust_state']})")
    console.print(f"Server: {config['server_url']}")
    console.print(f"Config: {agent_module.config_path(data_dir)}")
    if not config.get("docker_available"):
        console.print(
            "[yellow]Docker was not reachable during enrollment. "
            "Start Docker before running tasks.[/yellow]"
        )
    if config["trust_state"] == "pending":
        console.print("This provider is waiting for operator approval in the console.")
    else:
        console.print("Start it with: rmesh provider run")


@provider_app.command("run")
def provider_run(
    data_dir: Optional[Path] = typer.Option(None, "--data-dir", help="Local data directory."),
    poll_interval: float = typer.Option(2.0, "--poll", min=0.5, max=60.0),
    keep_work: bool = typer.Option(False, "--keep-work/--clean-work"),
) -> None:
    """Run the provider agent and execute assigned tasks."""
    config = agent_module.load_worker_config(data_dir)
    if not config:
        _die("No provider configuration found. Run rmesh provider enroll first.")
    worker = agent_module.WorkerAgent(config, data_dir=data_dir, keep_work=keep_work)
    console.print(
        f"Provider {config.get('node_id')} starting against {config.get('server_url')}"
    )
    try:
        worker.run(poll_interval=poll_interval)
    except KeyboardInterrupt:
        console.print("Stopping provider.")
    except RuntimeError as exc:
        _die(str(exc))


@provider_app.command("status")
def provider_status(
    data_dir: Optional[Path] = typer.Option(None, "--data-dir", help="Local data directory."),
) -> None:
    """Show the saved provider configuration."""
    config = agent_module.load_worker_config(data_dir)
    if not config:
        _die("No provider configuration found. Run rmesh provider enroll first.")
    table = Table(title="Provider")
    table.add_column("Field")
    table.add_column("Value")
    for key in (
        "node_id",
        "name",
        "server_url",
        "trust_state",
        "docker_available",
        "docker_version",
        "gpu_docker",
        "agent_version",
    ):
        table.add_row(key, str(config.get(key)))
    console.print(table)


# -------------------------------------------------------------------------- jobs


def _upload_input(client: httpx.Client, path: Path) -> str:
    if not path.exists():
        _die(f"Input file not found: {path}")
    with path.open("rb") as handle:
        response = client.post(
            "/api/v1/artifacts",
            files={"file": (path.name, handle, "application/octet-stream")},
            timeout=600.0,
        )
    payload = _check(response)
    console.print(f"Uploaded {path.name} as [cyan]{payload['id']}[/cyan]")
    return str(payload["id"])


@job_app.command("submit")
def job_submit(
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    token: Optional[str] = typer.Option(None, "--token", help="API key."),
    spec_file: Optional[Path] = typer.Option(None, "--spec", help="JSON JobSpec file."),
    name: Optional[str] = typer.Option(None, "--name", help="Job name."),
    image: Optional[str] = typer.Option(None, "--image", help="Container image."),
    command: str = typer.Option("", "--command", help="Container command."),
    cpu: float = typer.Option(1.0, "--cpu", min=0.1),
    ram_mb: int = typer.Option(512, "--ram-mb", min=64),
    gpu: int = typer.Option(0, "--gpu", min=0, max=8),
    gpu_vram_mb: int = typer.Option(0, "--gpu-vram-mb", min=0),
    network: str = typer.Option("none", "--network", help="none or bridge."),
    timeout: float = typer.Option(600.0, "--timeout", min=10.0),
    max_credits: float = typer.Option(5.0, "--max-credits", min=0.0001),
    priority: int = typer.Option(0, "--priority", min=-100, max=100),
    inputs: List[Path] = typer.Option([], "--input", help="Input file (repeatable)."),
) -> None:
    """Submit a single-container job or a JSON job pipeline."""
    api_token = _resolve_token(token)
    with _client(server, api_token, timeout=600.0) as client:
        if spec_file:
            try:
                spec = JobSpec.model_validate(json.loads(spec_file.read_text(encoding="utf-8")))
            except Exception as exc:
                _die(f"Invalid job spec: {exc}")
        else:
            if not name or not image:
                _die("--name and --image are required unless --spec is used.")
            artifact_ids = [_upload_input(client, path) for path in inputs]
            try:
                spec = JobSpec(
                    name=name,
                    max_credits=max_credits,
                    priority=priority,
                    tasks=[
                        {
                            "name": "main",
                            "image": image,
                            "command": shlex.split(command, posix=True),
                            "resources": TaskResources(
                                cpu_cores=cpu,
                                ram_mb=ram_mb,
                                gpu_count=gpu,
                                gpu_vram_mb=gpu_vram_mb,
                                network=network,
                            ),
                            "timeout_s": timeout,
                            "inputs": artifact_ids,
                        }
                    ],
                )
            except Exception as exc:
                _die(f"Invalid job: {exc}")
        response = client.post("/api/v1/jobs", json=spec.model_dump(mode="json"))
        payload = _check(response)
    console.print(f"Submitted [bold]{payload['id']}[/bold] ({payload['status']})")
    console.print(f"Budget: {payload['max_credits']} credits")


@job_app.command("list")
def job_list(
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    token: Optional[str] = typer.Option(None, "--token", help="API key."),
    status: Optional[str] = typer.Option(None, "--status", help="Filter by status."),
    limit: int = typer.Option(50, "--limit", min=1, max=200),
) -> None:
    """List jobs visible to this key."""
    with _client(server, _resolve_token(token)) as client:
        query = f"/api/v1/jobs?limit={limit}"
        if status:
            query += f"&status={status}"
        payload = _check(client.get(query))
    table = Table(title="Jobs")
    for column in ("ID", "Name", "Status", "Tasks", "Spent", "Created"):
        table.add_column(column)
    for job in payload.get("jobs", []):
        table.add_row(
            job["id"],
            job["name"],
            job["status"],
            f"{job['completed_tasks']}/{job['total_tasks']}",
            f"{job['credits_spent']:.4f}",
            time.strftime("%Y-%m-%d %H:%M", time.localtime(job["created_at"])),
        )
    console.print(table)


def _job_detail(client: httpx.Client, job_id: str) -> dict:
    return _check(client.get(f"/api/v1/jobs/{job_id}"))


@job_app.command("status")
def job_status(
    job_id: str = typer.Argument(..., help="Job ID."),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    token: Optional[str] = typer.Option(None, "--token", help="API key."),
) -> None:
    """Show a job and its tasks."""
    with _client(server, _resolve_token(token)) as client:
        job = _job_detail(client, job_id)
    console.print(
        f"[bold]{job['name']}[/bold] {job['id']} status={job['status']} "
        f"spent={job['credits_spent']:.4f}/{job['max_credits']:.4f}"
    )
    table = Table(title="Tasks")
    for column in ("ID", "Name", "Status", "Attempts", "Provider", "Exit", "Error"):
        table.add_column(column)
    for task in job.get("tasks", []):
        table.add_row(
            task["id"],
            task["name"],
            task["status"],
            f"{task['attempts']}/{task['max_attempts']}",
            task.get("node_id") or "-",
            str(task.get("exit_code") if task.get("exit_code") is not None else "-"),
            (task.get("error") or "")[:80],
        )
    console.print(table)
    if job.get("artifacts"):
        console.print("Artifacts:")
        for artifact in job["artifacts"]:
            console.print(f"  {artifact['id']}  {artifact['name']}  {artifact['size_bytes']} bytes")


@job_app.command("logs")
def job_logs(
    task_id: str = typer.Argument(..., help="Task ID."),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    token: Optional[str] = typer.Option(None, "--token", help="API key."),
    follow: bool = typer.Option(False, "--follow/--no-follow", help="Keep polling for new output."),
) -> None:
    """Print a task's logs, optionally following them."""
    seq = 0
    idle_cycles = 0
    with _client(server, _resolve_token(token)) as client:
        while True:
            payload = _check(client.get(f"/api/v1/tasks/{task_id}/logs?after_seq={seq}"))
            chunks = payload.get("chunks", [])
            for chunk in chunks:
                prefix = "[stderr] " if chunk["stream"] == "stderr" else "[system] " if chunk["stream"] == "system" else ""
                console.print(prefix + chunk["chunk"], end="", markup=False, highlight=False)
            next_seq = int(payload.get("next_seq", seq))
            if not follow:
                if payload.get("truncated"):
                    console.print("\n[yellow]Output was truncated at the server cap.[/yellow]")
                return
            if next_seq == seq and not chunks:
                idle_cycles += 1
            else:
                idle_cycles = 0
            seq = next_seq
            task = _check(client.get(f"/api/v1/tasks/{task_id}"))
            if task.get("status") in ("completed", "failed", "cancelled") and idle_cycles >= 2:
                return
            time.sleep(1.0)


@job_app.command("cancel")
def job_cancel(
    job_id: str = typer.Argument(..., help="Job ID."),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    token: Optional[str] = typer.Option(None, "--token", help="API key."),
) -> None:
    """Cancel a job."""
    with _client(server, _resolve_token(token)) as client:
        job = _check(client.post(f"/api/v1/jobs/{job_id}/cancel"))
    console.print(f"Cancellation requested for {job['id']} (status {job['status']}).")


@job_app.command("download")
def job_download(
    job_id: str = typer.Argument(..., help="Job ID."),
    output: Path = typer.Option(Path("researchmesh-output"), "--out", help="Output directory."),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    token: Optional[str] = typer.Option(None, "--token", help="API key."),
) -> None:
    """Download every output artifact for a job."""
    api_token = _resolve_token(token)
    output.mkdir(parents=True, exist_ok=True)
    with _client(server, api_token, timeout=600.0) as client:
        job = _job_detail(client, job_id)
        artifacts = job.get("artifacts", [])
        if not artifacts:
            console.print("This job has no output artifacts.")
            return
        for artifact in artifacts:
            name = Path(artifact["name"]).name or artifact["id"]
            target = output / name
            with client.stream("GET", f"/api/v1/artifacts/{artifact['id']}") as response:
                if response.status_code != 200:
                    _die(f"Download failed for {artifact['id']}: {_error(response)}")
                with target.open("wb") as handle:
                    for chunk in response.iter_bytes(1024 * 1024):
                        handle.write(chunk)
            console.print(f"Saved {target}")


# ------------------------------------------------------------------------- nodes


@nodes_app.command("list")
def nodes_list(
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server", help="Server URL."),
    token: Optional[str] = typer.Option(None, "--token", help="API key."),
) -> None:
    """List providers."""
    with _client(server, _resolve_token(token)) as client:
        payload = _check(client.get("/api/v1/nodes?limit=500"))
    table = Table(title="Providers")
    for column in ("ID", "Name", "Status", "Online", "CPU", "GPU", "Docker", "Tasks", "Credits"):
        table.add_column(column)
    for node in payload.get("nodes", []):
        table.add_row(
            node["id"],
            node["name"],
            node["status"],
            "yes" if node["online"] else "no",
            f"{node['cpu_cores']:.0f}c/{node['ram_total_mb']:.0f}MB",
            f"{node['gpu_name'] or '-'} x{node['gpu_count']}",
            "ready" if node["docker_available"] else "missing",
            f"{node['tasks_completed']}/{node['tasks_failed']}",
            f"{node['credits_earned']:.4f}",
        )
    console.print(table)


@nodes_app.command("approve")
def nodes_approve(
    node_id: str = typer.Argument(...),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
) -> None:
    """Approve a pending provider."""
    with _client(server, _resolve_token(token)) as client:
        payload = _check(
            client.patch(f"/api/v1/admin/nodes/{node_id}", json={"status": "approved"})
        )
    console.print(f"{payload['id']} is now {payload['status']}.")


@nodes_app.command("revoke")
def nodes_revoke(
    node_id: str = typer.Argument(...),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
) -> None:
    """Revoke a provider."""
    with _client(server, _resolve_token(token)) as client:
        payload = _check(
            client.patch(f"/api/v1/admin/nodes/{node_id}", json={"status": "revoked"})
        )
    console.print(f"{payload['id']} is now {payload['status']}.")


@nodes_app.command("invite")
def nodes_invite(
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
    rotate: bool = typer.Option(False, "--rotate", help="Generate a new invite code."),
) -> None:
    """Show or rotate the provider invite code."""
    with _client(server, _resolve_token(token)) as client:
        payload = _check(
            client.post("/api/v1/admin/invite/rotate") if rotate else client.get("/api/v1/admin/invite")
        )
    console.print(f"Invite code: [cyan]{payload['invite_code']}[/cyan]")


# -------------------------------------------------------------------------- keys


@keys_app.command("create")
def keys_create(
    name: str = typer.Option(..., "--name", help="Label for the key."),
    scopes: List[str] = typer.Option(["submit", "read"], "--scope", help="submit, read or admin."),
    credits: float = typer.Option(0.0, "--credits", min=0.0),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
) -> None:
    """Create an API key. The secret is printed once."""
    with _client(server, _resolve_token(token)) as client:
        payload = _check(
            client.post(
                "/api/v1/admin/keys",
                json={"name": name, "scopes": scopes, "credits": credits},
            )
        )
    console.print(f"Created key [bold]{payload['key']['id']}[/bold]")
    console.print(f"Token: [cyan]{payload['token']}[/cyan]")
    console.print("Store this token now. It cannot be recovered.")


@keys_app.command("list")
def keys_list(
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
) -> None:
    """List API keys."""
    with _client(server, _resolve_token(token)) as client:
        payload = _check(client.get("/api/v1/admin/keys"))
    table = Table(title="API keys")
    for column in ("ID", "Name", "Prefix", "Scopes", "Credits", "Revoked"):
        table.add_column(column)
    for key in payload.get("keys", []):
        table.add_row(
            key["id"],
            key["name"],
            key["prefix"],
            ",".join(key["scopes"]),
            f"{key['credit_balance']:.4f}",
            "yes" if key["revoked"] else "no",
        )
    console.print(table)


@keys_app.command("grant")
def keys_grant(
    key_id: str = typer.Argument(...),
    amount: float = typer.Argument(..., min=0.0001),
    note: str = typer.Option("", "--note"),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
) -> None:
    """Grant credits to an API key."""
    with _client(server, _resolve_token(token)) as client:
        payload = _check(
            client.post(
                f"/api/v1/admin/keys/{key_id}/grant",
                json={"amount": amount, "note": note},
            )
        )
    console.print(f"{payload['id']} balance is now {payload['credit_balance']:.4f} credits.")


@keys_app.command("revoke")
def keys_revoke(
    key_id: str = typer.Argument(...),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
) -> None:
    """Revoke an API key."""
    with _client(server, _resolve_token(token)) as client:
        _check(client.delete(f"/api/v1/admin/keys/{key_id}"))
    console.print(f"Revoked {key_id}.")


# --------------------------------------------------------------------- artifacts


@artifacts_app.command("upload")
def artifacts_upload(
    path: Path = typer.Argument(..., exists=True, dir_okay=False),
    server: str = typer.Option(DEFAULT_SERVER_URL, "--server"),
    token: Optional[str] = typer.Option(None, "--token"),
) -> None:
    """Upload an input artifact for use in a job spec."""
    with _client(server, _resolve_token(token), timeout=600.0) as client:
        artifact_id = _upload_input(client, path)
    console.print(f"Artifact ID: [cyan]{artifact_id}[/cyan]")


def _configure_logging() -> None:
    level_name = os.environ.get("RESEARCHMESH_LOG_LEVEL", "INFO").upper()
    level = getattr(logging, level_name, logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)


def main() -> None:
    _configure_logging()
    try:
        app()
    except KeyboardInterrupt:
        console.print("Interrupted.")
        sys.exit(130)


if __name__ == "__main__":
    main()
