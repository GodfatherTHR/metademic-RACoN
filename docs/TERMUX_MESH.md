# Android / Termux Mesh Worker Guide

Termux cannot use a desktop llama.cpp download, so build the matching RPC pair locally once.

## 1. Install Termux packages and build llama.cpp with RPC

Copy `termux-mesh-setup.sh` and the RACoN CLI `.tgz` from the pendrive to the phone
(or download the script from the repository), then run:

```bash
pkg install -y bash
bash termux-mesh-setup.sh /path/to/metademic-racon-1.10.1.tgz
source ~/.bashrc
```

The script installs `nodejs-lts`, `git`, `cmake`, `clang`, `make`, builds `llama-server`
and `ggml-rpc-server` with `-DGGML_RPC=ON`, and writes the binary paths into `~/.bashrc`.

Verify RACoN sees them:

```bash
racon-cli mesh status
```

`RPC server:` and `llama server:` should both show paths under
`~/llama.cpp/build/`.

## 2. Join the RACoN account and share the phone

```bash
racon-cli login
racon-cli service install
racon-cli mesh share on --mesh-host <phone-private-IP> --mesh-threads 4
```

- Use the phone's Wi-Fi LAN IP (for example `192.168.1.42`) or its Tailscale `100.x`
  address. Do **not** use a public IP; RACoN rejects public RPC binds.
- Keep the phone on the same private network / tailnet as the Linux or Windows PC.
- `termux-wake-lock` is held by the worker service so Android does not sleep the RPC
  worker while a mesh session is active.

## 3. Build the cluster on the head PC

On the Linux or Windows head PC:

1. Open RACoN Desktop → **Mesh**.
2. Enable **Share this computer** if the head PC is also contributing RPC layers.
3. Choose the local GGUF model and select the online Linux/Windows/Android nodes.
4. Select **Split across all selected devices (model parallelism)** and create/plan layers.
5. Start model-parallel serving and chat with `racon-mesh`.

The Android phone only needs `ggml-rpc-server`; it does not need the GGUF model file.
The head PC holds the GGUF file and runs the loopback `llama-server --rpc ...` head.

## Troubleshooting

- `rpc-server/ggml-rpc-server not found`: rebuild with `-DGGML_RPC=ON` and confirm
  `RACON_RPC_SERVER` points at the binary (`source ~/.bashrc`).
- Cannot connect: ensure both devices can reach each other on the private LAN/tailnet
  (`ping` from the head PC to the phone IP) and that Android battery optimization is
  disabled for Termux.
- Stop sharing: `racon-cli mesh share off`.
