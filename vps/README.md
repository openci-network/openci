# OpenCI Dedicated KVM VPS Runner (`vps/`)

Paid accounts (`account_plans.tier = 'paid'`) execute GitHub Actions `runs-on` jobs on OpenCI-owned KVM VPS nodes instead of third-party Sponsor machines. Both public and private repositories are supported on free (Sponsor) and paid (VPS) tiers alike.

## Security Boundary

On standard KVM hosts (without AMD SEV-SNP / Intel TDX), this layer guarantees:
- **First-party owned host** (no third-party lender machines)
- **Zero disk/swap traces**: host and guest swap are disabled (`swapoff -a`), CoW `qcow2` overlays are deleted immediately on VM exit/stop, and `jitconfig` is decrypted strictly in guest RAM and passed via stdin pipe into `ACTIONS_RUNNER_INPUT_JITCONFIG` (zero `ps`/`cmdline` exposure)
- **Per-job VM & L2 isolation**: one disposable QEMU-KVM VM per job, direct kernel boot (`-kernel`/`-initrd`, no BIOS/GRUB/cloud-init), per-TAP `bridge_slave isolated on learning off flood off`, static bridge FDB entry, and kernel `table bridge openci_vps_l2` MAC/IP/ARP anti-spoofing rules
- **Hidden control plane & egress isolation**: guest VMs fetch X25519-sealed `jitconfig` through `virtio-vsock` relayed by `vps-agent`; `nftables` (dynamically bound to `VPS_TAP_BRIDGE` / `VPS_BRIDGE_CIDR`) blocks metadata (`169.254.169.254`), RFC1918/CGNAT, host ports, and outbound SMTP (`25`, `465`, `587`, `2525`), with per-TAP and bridge `tc` ingress/egress bandwidth capping

## Capacity & Host RAM Reservation

Every VPS node reserves at least `1.5 GiB` (`VPS_RESERVED_MEM_GIB`, default `2 GiB`) for the host OS, QEMU, and agent overhead before allocating guest VMs:
- **4 vCPU / 8 GiB node** (`6 GiB` usable): hard-capped at **1 concurrent `openci-2vcpu` (4 GiB)** VM to prevent host OOM with swap off.
- **8 vCPU / 16 GiB node** (`14 GiB` usable): runs up to **3 concurrent `openci-2vcpu` (4 GiB)** VMs or **1 `openci-4vcpu` (8 GiB)** VM (+ 1 `openci-2vcpu`).
- **24 GiB+ / 32 GiB nodes** (`22+ GiB` usable): required for **`openci-8vcpu` (16 GiB)** VMs alongside smaller tiers across the multi-node `vps_nodes` pool.

## Deployment (Ubuntu 24.04 KVM Host)

1. Install host prerequisites, pinned Bun binary (`/srv/openci/bin/bun`), and place the repository (`server/`, `vps/`, `runner/src/`) at `/srv/openci`:
   ```sh
   sudo apt-get update && sudo apt-get install -y qemu-system-x86 qemu-utils debootstrap socat unzip nftables iproute2 jq curl e2fsprogs rsync
   sudo mkdir -p /srv/openci/bin
   curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip
   echo "a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e  /tmp/bun.zip" | sha256sum -c -
   unzip -q -o /tmp/bun.zip -d /tmp/bun-unpack
   sudo install -m 0755 /tmp/bun-unpack/bun-linux-x64/bun /srv/openci/bin/bun
   rm -rf /tmp/bun.zip /tmp/bun-unpack
   sudo rsync -a --delete server vps runner /srv/openci/
   ```
2. Build and smoke-test the slim Ubuntu 24.04 golden image (pinned versions + SHA-256 verified; run weekly via cron/systemd timer):
   ```sh
   sudo /srv/openci/vps/image/build-golden-image.sh
   # Instant rollback to previous image:
   sudo /srv/openci/vps/image/build-golden-image.sh --rollback
   ```
3. Create the node's dedicated bearer token and `/etc/openci-vps/agent.env` (mode `0600`):
   ```sh
   sudo install -d -m 0700 /etc/openci-vps
   openssl rand -hex 24 | sudo tee /etc/openci-vps/agent-token >/dev/null
   sudo chmod 0600 /etc/openci-vps/agent-token
   sudo cp /srv/openci/vps/deploy/vps-agent.env.example /etc/openci-vps/agent.env
   sudo chmod 0600 /etc/openci-vps/agent.env
   # Edit /etc/openci-vps/agent.env:
   #   - Private mesh (WireGuard/Tailscale, recommended): set VPS_LISTEN_HOST=<mesh-ip> (e.g. 100.64.0.10)
   #     and register node URL as http://100.64.0.10:9100
   #   - Or keep VPS_LISTEN_HOST=127.0.0.1 behind a TLS reverse proxy (Caddy/nginx)
   #     and register node URL as https://vps-kr-01.internal:9100
   ```
4. Install and start `openci-vps-agent.service` (runs `vps/network/setup-net.sh` via `ExecStartPre`):
   ```sh
   sudo cp /srv/openci/vps/deploy/openci-vps-agent.service /etc/systemd/system/openci-vps-agent.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now openci-vps-agent.service
   ```
5. Configure the node token on the control plane (`OPENCI_VPS_NODE_TOKENS="vps-kr-01:$(cat /etc/openci-vps/agent-token)"`) and register the node using the separate admin token (`OPENCI_VPS_ADMIN_TOKEN`):
   ```sh
   # Private WireGuard/Tailscale mesh IP example (matches VPS_LISTEN_HOST=100.64.0.10):
   curl -X POST https://openci.network/internal/vps/nodes \
     -H "Authorization: Bearer $OPENCI_VPS_ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"id":"vps-kr-01","url":"http://100.64.0.10:9100","totalVcpu":4,"totalMemGib":8,"reservedMemGib":2}'
   # Or, when fronting 127.0.0.1:9100 with a TLS reverse proxy:
   #   "url": "https://vps-kr-01.internal:9100"
   ```

## Tests

```sh
bun test vps/
```
