import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadVpsAgentConfig } from "./config.ts";
import { QemuKvmDriver, startBootstrapRelaySocket, VpsAgent } from "./agent.ts";

const config = loadVpsAgentConfig(process.env);
mkdirSync(config.overlayDir, { recursive: true });
mkdirSync(dirname(config.relaySocketPath), { recursive: true });

const driver = new QemuKvmDriver(config.qemuBin, config.qemuImgBin, config.tapBridge, "ip", config.egressRateMbit);
let vsockBridgeHealthy = !config.vsockBridge;
const agent = new VpsAgent({ config, driver, checkVsockBridge: () => vsockBridgeHealthy });

const cleaned = agent.cleanupOrphans();
if (cleaned.length > 0) {
  console.error(`vps-agent[${config.nodeId}]: removed ${cleaned.length} orphan overlay(s) on startup`);
}
const cleanedTaps = await agent.cleanupOrphanTaps();
if (cleanedTaps.length > 0) {
  console.error(`vps-agent[${config.nodeId}]: removed ${cleanedTaps.length} orphan TAP device(s) on startup`);
}

const server = Bun.serve({
  hostname: config.listenHost,
  port: config.listenPort,
  fetch: (req) => agent.fetch(req),
});

const relay = startBootstrapRelaySocket(config.relaySocketPath, agent);

const peerScript = join(dirname(fileURLToPath(import.meta.url)), "vsock-peer.ts");
let vsockBridge: ReturnType<typeof Bun.spawn> | null = null;
if (config.vsockBridge) {
  vsockBridge = Bun.spawn(
    [
      config.socatBin,
      "-t",
      "20",
      "-T",
      "15",
      `VSOCK-LISTEN:${config.vsockPort},reuseaddr,fork,max-children=32`,
      `EXEC:${process.execPath} ${peerScript}`,
    ],
    {
      env: { ...process.env, VPS_RELAY_SOCKET: config.relaySocketPath },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  vsockBridgeHealthy = true;
  void vsockBridge.exited.then((code) => {
    vsockBridgeHealthy = false;
    console.error(`vps-agent[${config.nodeId}]: vsock socat bridge exited unexpectedly (code=${code}); marking node unhealthy`);
  });
}

const beat = () => {
  void agent.sendHeartbeat().catch((error) => {
    console.error(`vps-agent[${config.nodeId}]: heartbeat pending (${error instanceof Error ? error.message : String(error)})`);
  });
};
const heartbeatTimer = setInterval(beat, config.heartbeatIntervalMs);
beat();

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeatTimer);
  try {
    vsockBridge?.kill("SIGTERM");
  } catch {
    // Ignore if already exited.
  }
  relay.stop(true);
  await server.stop(true);
  await agent.stopAll();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

console.error(`vps-agent[${config.nodeId}]: listening on http://${config.listenHost}:${server.port}, relay=${config.relaySocketPath}`);
