#!/usr/bin/env bash
set -euo pipefail

# Host bootstrap for OpenCI KVM VPS runner node:
# 1. Enforces host swap OFF (zero plaintext memory paging to disk).
# 2. Creates guest bridge (default `openci-br0`) with IPv4 forwarding.
# 3. Applies nftables isolation dynamically bound to VPS_TAP_BRIDGE & VPS_BRIDGE_CIDR
#    (metadata/RFC1918/CGNAT/host-port/SMTP block + L2 anti-spoof bridge table).
# 4. Applies egress bandwidth limit via tc (default 100mbit).

BRIDGE="${VPS_TAP_BRIDGE:-openci-br0}"
BRIDGE_CIDR="${VPS_BRIDGE_CIDR:-10.200.0.1/16}"
EGRESS_RATE_MBIT="${VPS_EGRESS_RATE_MBIT:-100}"
EGRESS_RATE="${VPS_EGRESS_RATE:-${EGRESS_RATE_MBIT}mbit}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! "${BRIDGE}" =~ ^[a-zA-Z0-9_-]{1,15}$ ]]; then
  echo "ERROR: invalid VPS_TAP_BRIDGE: ${BRIDGE}" >&2
  exit 1
fi

if [[ ! "${BRIDGE_CIDR}" =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})/(1[6-9]|2[0-4])$ ]]; then
  echo "ERROR: invalid VPS_BRIDGE_CIDR (require canonical decimal IPv4 with /16../24): ${BRIDGE_CIDR}" >&2
  exit 1
fi
O1=$((10#${BASH_REMATCH[1]}))
O2=$((10#${BASH_REMATCH[2]}))
O3=$((10#${BASH_REMATCH[3]}))
O4=$((10#${BASH_REMATCH[4]}))
PREFIX=$((10#${BASH_REMATCH[5]}))
if (( O1 > 255 || O2 > 255 || O3 > 255 || O4 > 255 )); then
  echo "ERROR: out-of-range VPS_BRIDGE_CIDR: ${BRIDGE_CIDR}" >&2
  exit 1
fi
# Restrict guest bridge subnet to RFC1918 or CGNAT private ranges (reject 0.0.0.0/8, 255.255.255.255, public space, C-5).
IS_PRIVATE=0
if (( O1 == 10 )); then IS_PRIVATE=1; fi
if (( O1 == 172 && O2 >= 16 && O2 <= 31 )); then IS_PRIVATE=1; fi
if (( O1 == 192 && O2 == 168 )); then IS_PRIVATE=1; fi
if (( O1 == 100 && O2 >= 64 && O2 <= 127 )); then IS_PRIVATE=1; fi
if (( IS_PRIVATE == 0 )); then
  echo "ERROR: VPS_BRIDGE_CIDR must be in RFC1918 or CGNAT private range: ${BRIDGE_CIDR}" >&2
  exit 1
fi

# Compute canonical network CIDR (e.g. 10.200.0.1/16 -> 10.200.0.0/16) in pure bash.
IP_INT=$(( (O1 << 24) | (O2 << 16) | (O3 << 8) | O4 ))
MASK_INT=$(( (0xFFFFFFFF << (32 - PREFIX)) & 0xFFFFFFFF ))
NET_INT=$(( IP_INT & MASK_INT ))
BCAST_INT=$(( NET_INT | ((~MASK_INT) & 0xFFFFFFFF) ))
if (( IP_INT == NET_INT || IP_INT == BCAST_INT )); then
  echo "ERROR: VPS_BRIDGE_CIDR host IP cannot be network or broadcast address: ${BRIDGE_CIDR}" >&2
  exit 1
fi
BRIDGE_SUBNET="$(( (NET_INT >> 24) & 255 )).$(( (NET_INT >> 16) & 255 )).$(( (NET_INT >> 8) & 255 )).$(( NET_INT & 255 ))/${PREFIX}"

render_nftables() {
  sed \
    -e "s|^define OPENCI_BRIDGE = .*|define OPENCI_BRIDGE = \"${BRIDGE}\"|" \
    -e "s|^define OPENCI_SUBNET = .*|define OPENCI_SUBNET = ${BRIDGE_SUBNET}|" \
    "${SCRIPT_DIR}/nftables.conf"
}

if [[ "${1:-}" == "--render-nft" ]]; then
  render_nftables
  exit 0
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "setup-net.sh must be run as root" >&2
  exit 1
fi

# 1. Disable host swap and verify /proc/swaps is empty.
swapoff -a || true
if [[ "$(wc -l < /proc/swaps)" -gt 1 ]]; then
  echo "ERROR: host swap is still active in /proc/swaps" >&2
  exit 1
fi

# 2. Create bridge if missing, and reconcile its IPv4 address with VPS_BRIDGE_CIDR on every start (C-5/B4).
if ! ip link show "${BRIDGE}" >/dev/null 2>&1; then
  ip link add name "${BRIDGE}" type bridge
fi
EXISTING_ADDRS="$(ip -4 -o addr show dev "${BRIDGE}" | awk '{print $4}')"
ip addr replace "${BRIDGE_CIDR}" dev "${BRIDGE}"
while IFS= read -r existing_cidr; do
  if [[ -n "${existing_cidr}" && "${existing_cidr}" != "${BRIDGE_CIDR}" ]]; then
    ip addr del "${existing_cidr}" dev "${BRIDGE}"
  fi
done <<< "${EXISTING_ADDRS}"
ip link set "${BRIDGE}" up

sysctl -w net.ipv4.ip_forward=1 >/dev/null
sysctl -w net.bridge.bridge-nf-call-iptables=0 >/dev/null 2>&1 || true
modprobe vhost_vsock 2>/dev/null || true

# 3. Apply nftables rules in a single atomic kernel transaction bound to the active bridge & subnet.
render_nftables | nft -f -

# 4. Cap guest download bandwidth on bridge egress (host -> guests) and aggregate guest upload on bridge ingress (guests -> host/WAN).
# Individual VM upload rates are also enforced per-TAP via ingress policing in QemuKvmDriver.setupTap().
tc qdisc replace dev "${BRIDGE}" root tbf rate "${EGRESS_RATE}" burst 256kbit latency 50ms
tc qdisc replace dev "${BRIDGE}" handle ffff: ingress
tc filter del dev "${BRIDGE}" parent ffff: 2>/dev/null || true
tc filter replace dev "${BRIDGE}" parent ffff: protocol all prio 1 u32 match u32 0 0 police rate "${EGRESS_RATE}" burst 256k drop flowid :1

echo "openci-vps network ready: bridge=${BRIDGE} subnet=${BRIDGE_SUBNET} egress=${EGRESS_RATE} swap=off"
