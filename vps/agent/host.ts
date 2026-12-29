import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { RunnerSize } from "../../server/sponsor.ts";
import { computeNodeCapacity, MIN_HOST_RESERVED_MEM_GIB } from "../../server/vps-store.ts";

export { computeNodeCapacity, MIN_HOST_RESERVED_MEM_GIB };

/** Parses Linux /proc/swaps text; true only when no swap device or file is active. */
export function parseProcSwaps(content: string): boolean {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // Header is "Filename Type Size Used Priority"; any additional non-empty line is an active swap entry.
  return lines.length <= 1;
}

export function isSwapOff(procSwapsPath = "/proc/swaps"): boolean {
  if (!existsSync(procSwapsPath)) return false;
  try {
    return parseProcSwaps(readFileSync(procSwapsPath, "utf8"));
  } catch {
    return false;
  }
}

export type DirectBootVmSpec = {
  jobId: string;
  vsockCid: number;
  vsockPort: number;
  vcpu: number;
  memoryGiB: number;
  kernelPath: string;
  initrdPath: string;
  overlayPath: string;
  tapIfname: string;
  macAddr: string;
  guestIp?: string;
  guestPrefix?: number;
  guestGateway?: string;
  guestDns?: string;
};

export type ParsedBridgeCidr = {
  cidr: string;
  gateway: string;
  gatewayInt: number;
  prefix: number;
  networkInt: number;
  broadcastInt: number;
  subnet: string;
};

const BRIDGE_CIDR_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\/(1[6-9]|2[0-4])$/;

function intToIpv4(n: number): string {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

/**
 * Validates and parses `VPS_BRIDGE_CIDR` (e.g. `10.200.0.1/16` or `10.210.5.1/20`),
 * enforcing canonical decimal octets (no octal leading zeros), RFC1918/CGNAT range, and `/16../24` prefix (C-5).
 */
export function parseBridgeCidr(raw: string): ParsedBridgeCidr {
  const m = BRIDGE_CIDR_RE.exec(raw);
  if (!m) throw new Error(`invalid VPS_BRIDGE_CIDR (require canonical decimal IPv4 with /16../24): ${raw}`);
  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  const o3 = Number(m[3]);
  const o4 = Number(m[4]);
  const prefix = Number(m[5]);
  if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) {
    throw new Error(`out-of-range VPS_BRIDGE_CIDR: ${raw}`);
  }
  const isPrivate = o1 === 10
    || (o1 === 172 && o2 >= 16 && o2 <= 31)
    || (o1 === 192 && o2 === 168)
    || (o1 === 100 && o2 >= 64 && o2 <= 127);
  if (!isPrivate) {
    throw new Error(`VPS_BRIDGE_CIDR must be in RFC1918 or CGNAT private range: ${raw}`);
  }
  const gatewayInt = (((o1 << 24) | (o2 << 16) | (o3 << 8) | o4) >>> 0);
  const maskInt = ((0xFFFFFFFF << (32 - prefix)) >>> 0);
  const networkInt = ((gatewayInt & maskInt) >>> 0);
  const broadcastInt = ((networkInt | (~maskInt >>> 0)) >>> 0);
  if (gatewayInt === networkInt || gatewayInt === broadcastInt) {
    throw new Error(`VPS_BRIDGE_CIDR host IP cannot be network or broadcast address: ${raw}`);
  }
  return {
    cidr: raw,
    gateway: intToIpv4(gatewayInt),
    gatewayInt,
    prefix,
    networkInt,
    broadcastInt,
    subnet: `${intToIpv4(networkInt)}/${prefix}`,
  };
}

/**
 * Deterministically maps a vsock CID in [3, 60000] to a unique usable IPv4 address inside `bridgeCidr`
 * without colliding with the network, broadcast, or bridge gateway IP (C-5).
 */
export function deterministicGuestIp(cid: number, bridgeCidr = "10.200.0.1/16"): string {
  if (!Number.isSafeInteger(cid) || cid < 3 || cid > 60_000) {
    throw new Error("vsockCid must be an integer between 3 and 60000");
  }
  if (bridgeCidr === "10.200.0.1/16") {
    const third = Math.floor(cid / 250) + 1;
    const fourth = (cid % 250) + 2;
    return `10.200.${third}.${fourth}`;
  }
  const parsed = parseBridgeCidr(bridgeCidr);
  const totalHosts = (parsed.broadcastInt - parsed.networkInt) - 1;
  // Exclude gateway from usable pool -> totalHosts - 1 usable guest addresses.
  const usable = totalHosts - 1;
  const slot = ((cid - 3) % usable);
  let ipInt = (parsed.networkInt + 1 + slot) >>> 0;
  if (ipInt >= parsed.gatewayInt) ipInt = (ipInt + 1) >>> 0;
  return intToIpv4(ipInt);
}

/**
 * Builds QEMU-KVM arguments for direct kernel boot (-kernel / -initrd, no BIOS/GRUB/cloud-init)
 * with a disposable qcow2 CoW overlay and virtio-vsock CID.
 * Neither jitconfig nor bootToken is ever passed on argv or kernel cmdline, so host `ps` exposes zero secrets.
 */
export function buildQemuDirectBootArgs(spec: DirectBootVmSpec): string[] {
  if (!Number.isSafeInteger(spec.vsockCid) || spec.vsockCid < 3 || spec.vsockCid > 60_000) {
    throw new Error("vsockCid must be an integer between 3 and 60000");
  }
  const memMib = Math.floor(spec.memoryGiB * 1024);
  const guestIp = spec.guestIp ?? deterministicGuestIp(spec.vsockCid);
  const guestPrefix = spec.guestPrefix ?? 16;
  const guestGateway = spec.guestGateway ?? "10.200.0.1";
  const guestDns = spec.guestDns ?? "1.1.1.1";
  const append = [
    "console=ttyS0",
    "root=/dev/vda",
    "rw",
    "quiet",
    "noswap",
    "net.ifnames=0",
    "biosdevname=0",
    "systemd.unit=openci-bootstrap.target",
    `openci.vsock_port=${spec.vsockPort}`,
    `openci.ip=${guestIp}/${guestPrefix}`,
    `openci.gw=${guestGateway}`,
    `openci.dns=${guestDns}`,
  ].join(" ");
  return [
    "-name", `openci-${spec.jobId}`,
    "-machine", "q35,accel=kvm,usb=off,dump-guest-core=off",
    "-cpu", "host",
    "-smp", String(spec.vcpu),
    "-m", `${memMib}M`,
    "-nodefaults",
    "-nographic",
    "-no-reboot",
    "-kernel", spec.kernelPath,
    "-initrd", spec.initrdPath,
    "-append", append,
    "-drive", `file=${spec.overlayPath},format=qcow2,if=virtio,cache=writeback,discard=unmap`,
    "-device", `vhost-vsock-pci,guest-cid=${spec.vsockCid}`,
    "-netdev", `tap,id=net0,ifname=${spec.tapIfname},script=no,downscript=no`,
    "-device", `virtio-net-pci,netdev=net0,mac=${spec.macAddr}`,
    "-serial", "stdio",
  ];
}

export function overlayPathFor(overlayDir: string, jobId: string): string {
  if (!/^vps_[A-Za-z0-9_-]{8,64}$/.test(jobId)) throw new Error("invalid jobId");
  return join(overlayDir, `${jobId}.qcow2`);
}

export function removeOverlayFile(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Deletes leftover .qcow2 overlay files not owned by any currently tracked active job. */
export function cleanOrphanOverlays(overlayDir: string, activeJobIds: ReadonlySet<string>): string[] {
  if (!existsSync(overlayDir)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(overlayDir)) {
    if (!name.endsWith(".qcow2")) continue;
    const jobId = name.slice(0, -".qcow2".length);
    if (activeJobIds.has(jobId)) continue;
    const full = join(overlayDir, name);
    if (removeOverlayFile(full)) removed.push(full);
  }
  return removed;
}

export function canFitVm(
  host: { totalVcpu: number; totalMemGib: number; reservedMemGib: number },
  active: readonly RunnerSize[],
  requested: RunnerSize,
): boolean {
  const cap = computeNodeCapacity(host, active);
  return cap.freeVcpu >= requested.minVcpu && cap.freeMemGib >= requested.minMemoryGiB;
}

export function deterministicMac(cid: number): string {
  const hi = (cid >> 8) & 0xff;
  const lo = cid & 0xff;
  return `52:54:00:0c:${hi.toString(16).padStart(2, "0")}:${lo.toString(16).padStart(2, "0")}`;
}
