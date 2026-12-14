# Linux deployment scripts

These scripts run the RACoN stack on Ubuntu or Debian. The supported entry point is the
USB kit installer, which copies this folder to `/opt/racon/deploy/linux`:

```bash
sudo bash install.sh
```

After installation:

| Command | Purpose |
|---|---|
| `sudo /opt/racon/deploy/linux/status.sh` | Container state, health and URLs |
| `sudo /opt/racon/deploy/linux/verify.sh` | Real HTTP and auth checks |
| `sudo /opt/racon/deploy/linux/update.sh` | Rebuild images and restart the stack |
| `sudo /opt/racon/deploy/linux/backup.sh` | PostgreSQL dump and configuration backup |
| `sudo /opt/racon/deploy/linux/uninstall.sh` | Stop the stack, keep data by default |
| `sudo /opt/racon/deploy/linux/backup.sh --with-models` | Backup plus the model volume |

The systemd units are installed by `install.sh`:

- `racon-stack.service` runs `docker compose up -d` at boot.
- `racon-watchdog.timer` checks containers and health every two minutes.

Full guide: `docs/LINUX_SERVER.md`.
