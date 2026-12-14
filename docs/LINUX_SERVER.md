# RACoN on Linux: server deployment and autostart

This guide covers the Ubuntu/Debian server deployment. The supported path is the USB kit at
`RACON-LINUX-KIT`, which contains the source snapshot, prebuilt images, installer and the
migrated PostgreSQL dump.

The tree on the Linux machine is `/opt/racon`. The USB is only needed for the install; the
server runs from the local disk and survives reboots without it.

---

## 1. What runs

| Compose service | Container | Port | Purpose |
|---|---|---|---|
| `racn-postgres` | `racn-postgres` | internal | Durable nodes, jobs, API keys and routing events |
| `racn-coordinator` | `racn-coordinator` | 8765 | Desktop API, worker ingress, admin API, scheduler |
| `racn-webapp` | `racn-webapp` | 3000 | React desktop UI behind nginx |
| `racn-site` | `racon-site` | 80 (configurable) | Public website and installer downloads |
| `racn-model-registry` | `racn-model-registry` | 8001 | Shared GGUF model view |
| `racn-llama` | `racn-llama` | 8080 | llama.cpp proxy (backend configured by env) |

All services use `restart: unless-stopped`. PostgreSQL, models, coordinator data and the
website downloads are Docker volumes or host directories, not the USB.

The Linux-only website service comes from `docker-compose.linux.yml`. The base
`docker-compose.yml` stays compatible with the Windows deployment.

## 2. Install

1. Boot Ubuntu 24.04 or newer on the server machine.
2. Plug in the USB drive and open a terminal.
3. Locate the kit:

   ```bash
   lsblk -o NAME,LABEL,SIZE,MOUNTPOINT
   find /media -maxdepth 4 -type d -name RACON-LINUX-KIT 2>/dev/null
   ```

4. Run the installer:

   ```bash
   cd /media/$USER/<usb>/RACON-LINUX-KIT
   sudo bash install.sh
   ```

The installer is idempotent. On a fresh machine it:

- installs Docker Engine and the Compose plugin, plus base packages;
- extracts the source into `/opt/racon`;
- creates `/opt/racon/.env` with the migrated secrets and a generated PostgreSQL password;
- restores the Windows PostgreSQL dump into a fresh database;
- copies the GGUF models found on the USB root and in `kit/models`;
- loads the shipped Docker images, or builds from source if they are missing;
- starts the stack and waits for the coordinator;
- installs `racon-stack.service` and the `racon-watchdog.timer`;
- disables suspend and hibernate so the machine stays online;
- opens ports in `ufw` when the firewall is active;
- installs Tailscale when requested or already present;
- installs the Cloudflare tunnel when its credentials are in the kit;
- writes `/opt/racon/CREDENTIALS.txt` and runs the verification script.

Options:

```bash
sudo bash install.sh --site-port 8080
sudo bash install.sh --no-tailscale
sudo bash install.sh --no-cloudflared
sudo bash install.sh --build
sudo bash install.sh --skip-models
sudo bash install.sh --restore-db /path/to/racon-postgres.sql
```

`--dry-run` validates the kit without changing the system.

## 3. Autostart and recovery

Two systemd units make the stack return after every boot:

```bash
systemctl status racon-stack.service
systemctl list-timers racon-watchdog.timer
```

- `racon-stack.service` runs `docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d`
  after Docker and the network are ready. It is enabled in `multi-user.target`.
- `racon-watchdog.timer` runs every two minutes. It restarts containers that are stopped,
  unhealthy or missing, and it restarts the coordinator or website when their HTTP check
  fails.
- Docker itself is enabled at boot. Containers use `restart: unless-stopped`.
- Suspend, hibernate and lid-close sleep are masked by default. Use `--allow-sleep` to keep
  the normal desktop behavior.

To check a reboot actually recovered everything:

```bash
sudo reboot
# after the machine returns:
sudo /opt/racon/deploy/linux/status.sh
sudo /opt/racon/deploy/linux/verify.sh
```

The expected result is every container `running`/`healthy` and every check `PASS`.

## 4. Access and credentials

```bash
sudo cat /opt/racon/CREDENTIALS.txt
```

| Surface | URL |
|---|---|
| Website | `http://<server-ip>/` |
| Desktop UI | `http://<server-ip>:3000/?token=<client-token>` |
| Admin console | `http://<server-ip>:8765/admin` |
| OpenAI-compatible API | `http://<server-ip>:8765/v1` |
| Model registry | `http://<server-ip>:8001` |
| Public site | `https://racon.metademic.org` |

The admin token is `AUTH_TOKEN` in `/opt/racon/.env`. The client token is
`RACON_CLIENT_TOKEN`. Keep both out of screenshots, chat and public repositories.

The web UI needs the client token in the URL once. The admin console prompts for the admin
token and keeps it in `sessionStorage`.

## 5. Tailscale

The installer installs Tailscale and enables `tailscaled`. If no auth key is available, sign
in once:

```bash
sudo tailscale up
tailscale status
tailscale ip -4
```

After the first login the node stays authenticated across reboots. The tailnet address can
be used for the desktop UI, the admin console and worker enrollment:

```bash
http://<tailscale-ip>:3000/?token=<client-token>
http://<tailscale-ip>:8765
```

To authenticate non-interactively, put `TS_AUTHKEY` in `/opt/racon/.env` or pass
`--tailscale-authkey`. The node hostname defaults to `racon-server`; set `TS_HOSTNAME` in
`.env` to change it.

The old Windows node keeps its own hostname. Do not reuse the Windows hostname for the Linux
node. Remove the old node from the Tailscale admin console only after the Linux server is
verified.

## 6. Cloudflare tunnel and the public website

The kit includes the existing tunnel credentials for `racon.metademic.org`. When
`cloudflared/` is present, `install.sh` installs the `cloudflared` package, writes
`/etc/cloudflared/config.yml` and enables the service.

The tunnel routes:

- `/v1/*`, `/health`, `/admin`, `/api/*`, `/chat/completions` and `/models` to `127.0.0.1:8765`;
- everything else to the website on `127.0.0.1:80` (or the configured site port).

Check it:

```bash
systemctl status cloudflared
journalctl -u cloudflared -n 50 --no-pager
curl -I https://racon.metademic.org/
curl -fsS https://racon.metademic.org/health
```

Only one connector is needed. If the Windows cloudflared process is still running, stop it
so public traffic is served by the Linux host. Two connectors on the same tunnel are
load-balanced by Cloudflare, which can send requests to the machine that is about to go
offline.

If `--no-cloudflared` was used, the local website still works on port 80 and the public
domain remains pointed at the tunnel configuration.

## 7. PostgreSQL migration

The kit includes a dump made from the live Windows stack:

```
db/racon-postgres.sql
```

It contains the schema and data, including API keys (stored as SHA-256 hashes), nodes, jobs,
tasks and routing events. The installer restores it only when the new database has no RACoN
tables. Re-running the installer never overwrites an existing database.

Manual restore, if needed:

```bash
docker exec -i racn-postgres psql -v ON_ERROR_STOP=1 -U racon -d racon \
  < /opt/racon/backups/racon-postgres.sql
```

The restored file is kept at `/opt/racon/backups/` with mode 600.

The database password is generated by the installer and written to
`/opt/racon/.env` as `POSTGRES_PASSWORD`. It is not the Windows development password.

## 8. Models

The installer copies `*.gguf` files from the USB root and `kit/models` into
`/opt/racon/models`, then copies them into the shared `racon-models` Docker volume. Existing
files are never overwritten.

The llama.cpp adapter discovers GGUF files by filename in the model directory, so files
copied this way are servable by name even when they are not part of the built-in catalog.
The catalog entries in Model Hub are separate and still download from Hugging Face.

Add a model later:

```bash
sudo cp /path/to/model.gguf /opt/racon/models/
docker cp /opt/racon/models/model.gguf racn-coordinator:/models/
docker restart racn-coordinator
```

Use the same model id on the coordinator and on any worker.

## 9. Operations

```bash
# State and URLs
sudo /opt/racon/deploy/linux/status.sh

# Full verification
sudo /opt/racon/deploy/linux/verify.sh

# Rebuild after changing source
sudo /opt/racon/deploy/linux/update.sh

# Pull newer base images during the rebuild
sudo /opt/racon/deploy/linux/update.sh --pull

# Database and configuration backup
sudo /opt/racon/deploy/linux/backup.sh
sudo /opt/racon/deploy/linux/backup.sh --with-models
```

Backups land in `/opt/racon/backups/<timestamp>/` with a SHA-256 manifest.

Logs:

```bash
docker compose -f /opt/racon/docker-compose.yml -f /opt/racon/docker-compose.linux.yml logs -f
docker logs racn-coordinator --tail 100
journalctl -u racon-stack.service -u racon-watchdog.timer -n 100 --no-pager
journalctl -u cloudflared -n 100 --no-pager
```

## 10. Uninstall

```bash
# Stop the stack and disable autostart, keep /opt/racon and all data
sudo /opt/racon/deploy/linux/uninstall.sh

# Delete /opt/racon, backups and the Docker volumes
sudo /opt/racon/deploy/linux/uninstall.sh --purge
```

The `--purge` path asks for explicit confirmation. It never touches the USB kit.

## 11. Troubleshooting

| Symptom | Check |
|---|---|
| Port 80 already in use | `sudo ss -ltnp \| grep ':80 '`; stop the other web server or reinstall with `--site-port 8080` |
| Coordinator not healthy | `docker logs racn-coordinator --tail 100`; verify `POSTGRES_PASSWORD` has not changed since the volume was created |
| Website loads but health says offline | `curl -s http://127.0.0.1:80/health`; confirm `racon-site` and `racn-coordinator` share `racon-net` |
| Admin returns 401 | Use `AUTH_TOKEN`, not the client token. The client token is rejected with 403 |
| Worker cannot enroll | `RACON_COORDINATOR_URL=http://<server-ip>:8765`, matching `RACON_JOIN_CODE`, and port 8765 reachable |
| Public domain fails | `systemctl status cloudflared`; confirm DNS still points at tunnel `<your-tunnel-id>` |
| Autostart after reboot fails | `systemctl status racon-stack.service`; `journalctl -u racon-stack.service -n 100` |
| Docker permission denied | Log out and back in after the installer adds the user to the `docker` group, or use `sudo` |
| Images missing after moving the USB | The server does not need the USB after install; rebuild with `/opt/racon/deploy/linux/update.sh` |

## 12. Security notes

- `/opt/racon/.env` and `/opt/racon/CREDENTIALS.txt` are mode 600. The USB copy of the `.env`
  is on unencrypted FAT32: keep the drive physically secure, and rotate `AUTH_TOKEN`,
  `RACON_CLIENT_TOKEN`, the Together API key and the Supabase secret if it is lost.
- The worker ingress on 8765 is intentionally reachable by enrolled workers. Do not expose
  it to the public internet without TLS and a reverse proxy.
- PostgreSQL is not published on the host. Use `docker exec` for administration.
- The admin API requires the admin token. The client token cannot call `/api/v1/admin/*`.
- The Cloudflare tunnel credentials in the kit can create connectors for the tunnel. Treat
  them like a private key.

## 13. Handoff for the next session

The kit and the installed tree contain:

- `HANDOFF.md`: current state, decisions, open items and exact paths;
- `AGENT-PROMPT.txt`: a ready prompt for a new Command Code session;
- `KIT-MANIFEST.md`: kit contents, versions and checksums;
- `docs/LINUX_SERVER.md` (this file) and the rest of `docs/`.

After install, the same files are in `/opt/racon`. A new session can start with:

```bash
cat /opt/racon/HANDOFF.md
sudo /opt/racon/deploy/linux/verify.sh
```
