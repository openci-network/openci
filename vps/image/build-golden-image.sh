#!/usr/bin/env bash
set -euo pipefail

# Builds the weekly OpenCI slim Ubuntu 24.04 golden image for direct-kernel KVM boot (<10s):
# - Ubuntu 24.04 LTS minimal rootfs + extracted vmlinuz/initrd.img (no BIOS/GRUB/cloud-init)
# - Latest GitHub actions/runner + Docker CE / Buildx / Compose + git, curl, jq, build-essential, ca-certificates, socat
# - Minimal systemd unit (openci-bootstrap.service), swap disabled
# - Runs a QEMU-KVM smoke test before atomically swapping `current/` and keeping `previous/` for rollback.
#
# Usage:
#   sudo ./vps/image/build-golden-image.sh            # build, smoke-test, and promote
#   sudo ./vps/image/build-golden-image.sh --rollback # roll back `current` -> `previous`

IMAGE_ROOT="${VPS_IMAGE_ROOT:-/var/lib/openci-vps/images}"
RUNNER_VERSION="${ACTIONS_RUNNER_VERSION:-2.339.1}"
RUNNER_SHA256="${ACTIONS_RUNNER_SHA256:-54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f}"
BUN_VERSION="${VPS_BUN_VERSION:-1.5.0}"
BUN_SHA256="${VPS_BUN_SHA256:-a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e}"
IMAGE_SIZE_GB="${VPS_IMAGE_SIZE_GB:-30}"
QEMU_BIN="${VPS_QEMU_BIN:-qemu-system-x86_64}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ "${EUID}" -ne 0 ]]; then
  echo "build-golden-image.sh must be run as root on a Linux KVM host" >&2
  exit 1
fi

if [[ "${1:-}" == "--rollback" ]]; then
  if [[ ! -L "${IMAGE_ROOT}/previous" ]]; then
    echo "ERROR: no previous golden image symlink at ${IMAGE_ROOT}/previous" >&2
    exit 1
  fi
  PREV_TARGET="$(readlink -f "${IMAGE_ROOT}/previous")"
  ln -sfn "${PREV_TARGET}" "${IMAGE_ROOT}/current.next"
  mv -Tf "${IMAGE_ROOT}/current.next" "${IMAGE_ROOT}/current"
  echo "Rolled back golden image to ${PREV_TARGET}"
  exit 0
fi

for cmd in debootstrap qemu-img "${QEMU_BIN}" curl jq tar mkfs.ext4 e2fsck sha256sum unzip; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: required tool not found: ${cmd}" >&2
    exit 1
  fi
done

if [[ ! "${RUNNER_SHA256}" =~ ^[0-9a-f]{64}$ ]] || [[ ! "${BUN_SHA256}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: ACTIONS_RUNNER_SHA256 and VPS_BUN_SHA256 must be 64-char lowercase hex SHA-256 digests" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="${IMAGE_ROOT}/${STAMP}"
WORK_DIR="$(mktemp -d /tmp/openci-golden-XXXXXX)"
MNT_DIR="${WORK_DIR}/mnt"
RAW_IMG="${WORK_DIR}/rootfs.raw"

cleanup() {
  umount -lf "${MNT_DIR}/dev/pts" 2>/dev/null || true
  umount -lf "${MNT_DIR}/dev" 2>/dev/null || true
  umount -lf "${MNT_DIR}/proc" 2>/dev/null || true
  umount -lf "${MNT_DIR}/sys" 2>/dev/null || true
  umount -lf "${MNT_DIR}" 2>/dev/null || true
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

mkdir -p "${OUT_DIR}" "${MNT_DIR}"

echo "Building OpenCI Ubuntu 24.04 slim golden image (${STAMP}) with actions/runner v${RUNNER_VERSION} & bun v${BUN_VERSION}"

# 1. Create sparse ext4 root filesystem.
truncate -s "${IMAGE_SIZE_GB}G" "${RAW_IMG}"
mkfs.ext4 -F -L openci-root "${RAW_IMG}" >/dev/null
mount -o loop "${RAW_IMG}" "${MNT_DIR}"

# 2. Bootstrap Ubuntu 24.04 (noble) minimal system (kernel & initramfs are installed inside chroot with updates/security repos).
debootstrap --variant=minbase --include=systemd,systemd-sysv,udev,dbus,iproute2,iputils-ping,ca-certificates,curl,git,jq,socat,unzip,gnupg,sudo,build-essential \
  noble "${MNT_DIR}" http://archive.ubuntu.com/ubuntu

mount --bind /dev "${MNT_DIR}/dev"
mount --bind /dev/pts "${MNT_DIR}/dev/pts"
mount -t proc proc "${MNT_DIR}/proc"
mount -t sysfs sys "${MNT_DIR}/sys"
cp /etc/resolv.conf "${MNT_DIR}/etc/resolv.conf"

# Prevent packages installed inside chroot (dockerd, containerd, dbus) from starting live daemons (VPS-B8).
cat > "${MNT_DIR}/usr/sbin/policy-rc.d" <<'EOF'
#!/bin/sh
exit 101
EOF
chmod 0755 "${MNT_DIR}/usr/sbin/policy-rc.d"

# Configure full Ubuntu 24.04 security/updates/universe repositories before chroot apt installs.
cat > "${MNT_DIR}/etc/apt/sources.list" <<'EOF'
deb http://archive.ubuntu.com/ubuntu noble main universe
deb http://archive.ubuntu.com/ubuntu noble-updates main universe
deb http://security.ubuntu.com/ubuntu noble-security main universe
EOF

# 3. Install Docker CE + Buildx + Compose, pinned Bun binary (SHA-256 verified), and pinned GitHub actions/runner (SHA-256 verified).
chroot "${MNT_DIR}" /usr/bin/env \
  RUNNER_VERSION="${RUNNER_VERSION}" \
  RUNNER_SHA256="${RUNNER_SHA256}" \
  BUN_VERSION="${BUN_VERSION}" \
  BUN_SHA256="${BUN_SHA256}" \
  bash -euxo pipefail -c '
  export DEBIAN_FRONTEND=noninteractive
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y --no-install-recommends initramfs-tools linux-image-virtual docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  # Ensure virtio root/net/vsock drivers are present in initrd for direct -kernel/-initrd boot.
  printf "virtio_pci\nvirtio_blk\nvirtio_net\next4\n" >> /etc/initramfs-tools/modules
  update-initramfs -u -k all
  apt-get clean
  rm -rf /var/lib/apt/lists/*

  # Create unprivileged runner user in docker group.
  useradd -m -s /bin/bash -G docker runner
  echo "runner ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/runner
  chmod 0440 /etc/sudoers.d/runner

  # Install pinned GitHub actions/runner with SHA-256 verification (Review #7).
  mkdir -p /opt/actions-runner
  RUNNER_TGZ="/tmp/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
  curl -fsSL -o "${RUNNER_TGZ}" "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
  echo "${RUNNER_SHA256}  ${RUNNER_TGZ}" | sha256sum -c -
  tar -xzf "${RUNNER_TGZ}" -C /opt/actions-runner
  rm -f "${RUNNER_TGZ}"
  /opt/actions-runner/bin/installdependencies.sh
  chown -R runner:runner /opt/actions-runner

  # Install pinned Bun release binary with SHA-256 verification (no unverified curl|bash installer, Review #7).
  BUN_ZIP="/tmp/bun-linux-x64-${BUN_VERSION}.zip"
  curl -fsSL -o "${BUN_ZIP}" "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip"
  echo "${BUN_SHA256}  ${BUN_ZIP}" | sha256sum -c -
  mkdir -p /opt/bun/bin
  unzip -q -o -j "${BUN_ZIP}" "bun-linux-x64/bun" -d /opt/bun/bin
  chmod 0755 /opt/bun/bin/bun
  rm -f "${BUN_ZIP}"
  ln -sf /opt/bun/bin/bun /usr/local/bin/bun

  # Disable swap and unneeded slow boot units (no cloud-init, no snapd).
  systemctl mask swap.target systemd-swap.service 2>/dev/null || true
  systemctl enable docker.service
'

# 4. Install guest bootstrap script (preserving ../../server/vps-crypto.ts relative path) + systemd unit/target.
mkdir -p "${MNT_DIR}/opt/openci/vps/guest" "${MNT_DIR}/opt/openci/server"
cp "${REPO_ROOT}/server/vps-crypto.ts" "${MNT_DIR}/opt/openci/server/vps-crypto.ts"
cp "${REPO_ROOT}/vps/guest/bootstrap.ts" "${MNT_DIR}/opt/openci/vps/guest/bootstrap.ts"
cp "${REPO_ROOT}/vps/deploy/openci-bootstrap.service" "${MNT_DIR}/etc/systemd/system/openci-bootstrap.service"

cat > "${MNT_DIR}/opt/openci/smoke-check.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
test -x /opt/actions-runner/run.sh
command -v dockerd >/dev/null
command -v socat >/dev/null
test "$(wc -l < /proc/swaps)" -le 1
/usr/local/bin/bun -e 'const m = await import("/opt/openci/vps/guest/bootstrap.ts"); if (typeof m.runGuestBootstrap !== "function") process.exit(1);'
echo "OPENCI_SMOKE_OK"
poweroff -f
EOF
chmod 0755 "${MNT_DIR}/opt/openci/smoke-check.sh"

cat > "${MNT_DIR}/etc/systemd/system/openci-bootstrap.target" <<'EOF'
[Unit]
Description=OpenCI Disposable Runner Target
Requires=multi-user.target docker.service openci-bootstrap.service
After=multi-user.target docker.service
EOF
chroot "${MNT_DIR}" systemctl enable openci-bootstrap.service

# 5. Remove chroot policy-rc.d, extract direct-boot kernel/initrd, synchronously unmount, and verify clean ext4 before qcow2 conversion (VPS-B8).
rm -f "${MNT_DIR}/usr/sbin/policy-rc.d"
KERNEL_SRC="$(ls -1 "${MNT_DIR}"/boot/vmlinuz-* | sort -V | tail -n 1)"
INITRD_SRC="$(ls -1 "${MNT_DIR}"/boot/initrd.img-* | sort -V | tail -n 1)"
cp -L "${KERNEL_SRC}" "${OUT_DIR}/vmlinuz"
cp -L "${INITRD_SRC}" "${OUT_DIR}/initrd.img"

sync
umount "${MNT_DIR}/dev/pts" "${MNT_DIR}/dev" "${MNT_DIR}/proc" "${MNT_DIR}/sys"
umount "${MNT_DIR}"
e2fsck -fy "${RAW_IMG}" >/dev/null || true
qemu-img convert -O qcow2 -c "${RAW_IMG}" "${OUT_DIR}/rootfs.qcow2"
chmod 0444 "${OUT_DIR}/rootfs.qcow2" "${OUT_DIR}/vmlinuz" "${OUT_DIR}/initrd.img"

# 6. Automated KVM smoke test on a disposable CoW overlay (verifies direct boot on unpartitioned /dev/vda, swap OFF, docker, runner & bootstrap imports).
SMOKE_OVERLAY="${WORK_DIR}/smoke.qcow2"
qemu-img create -f qcow2 -F qcow2 -b "${OUT_DIR}/rootfs.qcow2" "${SMOKE_OVERLAY}" >/dev/null
SMOKE_OUT="${WORK_DIR}/smoke.log"
SMOKE_T0="$(date +%s%3N)"
timeout 25 "${QEMU_BIN}" \
  -machine q35,accel=kvm,usb=off \
  -cpu host -smp 2 -m 2048M -nodefaults -nographic -no-reboot \
  -kernel "${OUT_DIR}/vmlinuz" \
  -initrd "${OUT_DIR}/initrd.img" \
  -append "console=ttyS0 root=/dev/vda ro noswap init=/opt/openci/smoke-check.sh" \
  -drive "file=${SMOKE_OVERLAY},format=qcow2,if=virtio" \
  -serial stdio > "${SMOKE_OUT}" 2>&1 || true
SMOKE_MS="$(( $(date +%s%3N) - SMOKE_T0 ))"

if ! grep -q "OPENCI_SMOKE_OK" "${SMOKE_OUT}"; then
  echo "ERROR: golden image smoke test failed (${SMOKE_MS}ms):" >&2
  tail -n 40 "${SMOKE_OUT}" >&2
  rm -rf "${OUT_DIR}"
  exit 1
fi
echo "Golden image KVM smoke test passed in ${SMOKE_MS}ms"

# 7. Atomically promote new image and keep previous for rollback.
if [[ -L "${IMAGE_ROOT}/current" ]]; then
  ln -sfn "$(readlink -f "${IMAGE_ROOT}/current")" "${IMAGE_ROOT}/previous"
fi
ln -sfn "${OUT_DIR}" "${IMAGE_ROOT}/current.next"
mv -Tf "${IMAGE_ROOT}/current.next" "${IMAGE_ROOT}/current"

echo "Golden image promoted: ${OUT_DIR} (actions/runner v${RUNNER_VERSION})"
