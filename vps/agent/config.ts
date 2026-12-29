import { readFileSync } from "node:fs";
import { DEFAULT_HOST_RESERVED_MEM_GIB, MIN_HOST_RESERVED_MEM_GIB } from "../../server/vps-store.ts";
import { parseBridgeCidr } from "./host.ts";

export type VpsAgentConfig = {
  nodeId: string;
  listenHost: string;
  listenPort: number;
  agentToken: string;
  controlOrigin: string;
  totalVcpu: number;
  totalMemGib: number;
  reservedMemGib: number;
  kernelPath: string;
  initrdPath: string;
  baseImagePath: string;
  overlayDir: string;
  qemuBin: string;
  qemuImgBin: string;
  socatBin: string;
  tapBridge: string;
  bridgeCidr: string;
  guestPrefix: number;
  guestGateway: string;
  guestDns: string;
  vsockPort: number;
  vsockBridge: boolean;
  relaySocketPath: string;
  requireSwapOff: boolean;
  heartbeatIntervalMs: number;
  egressRateMbit: number;
};

const NODE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function readSecret(env: Record<string, string | undefined>, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").replace(/\r?\n$/, "");
  return env[name] || undefined;
}

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

export function loadVpsAgentConfig(env: Record<string, string | undefined>): VpsAgentConfig {
  const nodeId = env.VPS_NODE_ID ?? "";
  if (!NODE_ID.test(nodeId)) throw new Error("VPS_NODE_ID must match ^[a-z0-9][a-z0-9._-]{0,63}$");
  const agentToken = readSecret(env, "VPS_AGENT_TOKEN") ?? "";
  if (agentToken.length < 32) throw new Error("VPS_AGENT_TOKEN(_FILE) must be at least 32 characters");

  const controlRaw = env.OPENCI_CONTROL_ORIGIN ?? "";
  let controlUrl: URL;
  try {
    controlUrl = new URL(controlRaw);
  } catch {
    throw new Error("OPENCI_CONTROL_ORIGIN is invalid");
  }
  if ((controlUrl.protocol !== "https:" && controlUrl.protocol !== "http:") || controlUrl.pathname !== "/" || controlUrl.username || controlUrl.password) {
    throw new Error("OPENCI_CONTROL_ORIGIN must be a bare http(s) origin");
  }

  const totalVcpu = positiveInt(env.VPS_TOTAL_VCPU, 4, "VPS_TOTAL_VCPU");
  const totalMemGib = positiveInt(env.VPS_TOTAL_MEM_GIB, 8, "VPS_TOTAL_MEM_GIB");
  const reservedMemGib = env.VPS_RESERVED_MEM_GIB ? Number(env.VPS_RESERVED_MEM_GIB) : DEFAULT_HOST_RESERVED_MEM_GIB;
  if (!Number.isFinite(reservedMemGib) || reservedMemGib < MIN_HOST_RESERVED_MEM_GIB || reservedMemGib >= totalMemGib) {
    throw new Error(`VPS_RESERVED_MEM_GIB must be >= ${MIN_HOST_RESERVED_MEM_GIB} and < VPS_TOTAL_MEM_GIB`);
  }

  const listenPort = positiveInt(env.VPS_LISTEN_PORT, 9100, "VPS_LISTEN_PORT");
  if (listenPort > 65535) throw new Error("VPS_LISTEN_PORT must be <= 65535");

  const requireSwapOffRaw = env.VPS_REQUIRE_SWAP_OFF ?? "1";
  if (requireSwapOffRaw !== "0" && requireSwapOffRaw !== "1") throw new Error("VPS_REQUIRE_SWAP_OFF must be 0 or 1");
  const vsockBridgeRaw = env.VPS_VSOCK_BRIDGE ?? "1";
  if (vsockBridgeRaw !== "0" && vsockBridgeRaw !== "1") throw new Error("VPS_VSOCK_BRIDGE must be 0 or 1");
  const bridgeParsed = parseBridgeCidr(env.VPS_BRIDGE_CIDR || "10.200.0.1/16");

  return {
    nodeId,
    listenHost: env.VPS_LISTEN_HOST || "127.0.0.1",
    listenPort,
    agentToken,
    controlOrigin: controlUrl.origin,
    totalVcpu,
    totalMemGib,
    reservedMemGib,
    kernelPath: env.VPS_KERNEL_PATH || "/var/lib/openci-vps/images/current/vmlinuz",
    initrdPath: env.VPS_INITRD_PATH || "/var/lib/openci-vps/images/current/initrd.img",
    baseImagePath: env.VPS_BASE_IMAGE_PATH || "/var/lib/openci-vps/images/current/rootfs.qcow2",
    overlayDir: env.VPS_OVERLAY_DIR || "/var/lib/openci-vps/overlays",
    qemuBin: env.VPS_QEMU_BIN || "qemu-system-x86_64",
    qemuImgBin: env.VPS_QEMU_IMG_BIN || "qemu-img",
    socatBin: env.VPS_SOCAT_BIN || "socat",
    tapBridge: env.VPS_TAP_BRIDGE || "openci-br0",
    bridgeCidr: bridgeParsed.cidr,
    guestPrefix: bridgeParsed.prefix,
    guestGateway: env.VPS_GUEST_GATEWAY || bridgeParsed.gateway,
    guestDns: env.VPS_GUEST_DNS || "1.1.1.1",
    vsockPort: positiveInt(env.VPS_VSOCK_PORT, 5252, "VPS_VSOCK_PORT"),
    vsockBridge: vsockBridgeRaw === "1",
    relaySocketPath: env.VPS_RELAY_SOCKET || "/run/openci-vps/bootstrap-relay.sock",
    requireSwapOff: requireSwapOffRaw === "1",
    heartbeatIntervalMs: positiveInt(env.VPS_HEARTBEAT_INTERVAL_MS, 30_000, "VPS_HEARTBEAT_INTERVAL_MS"),
    egressRateMbit: positiveInt(env.VPS_EGRESS_RATE_MBIT, 100, "VPS_EGRESS_RATE_MBIT"),
  };
}
