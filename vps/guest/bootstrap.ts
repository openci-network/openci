import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { generateEphemeralKeyPair, openForGuest, zeroizeBuffer, type SealedBootstrap } from "../../server/vps-crypto.ts";

export type GuestBootstrapTransport = (pubkeyDerB64: string) => Promise<{
  runId: string;
  nodeId: string;
  tokenHash: string;
  envelope: SealedBootstrap;
}>;

export type RunnerExecutor = (jitConfigBytes: Buffer) => Promise<number>;
export type RunnerStartedNotifier = () => Promise<void>;

const IPV4_CIDR = /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const IPV4_ADDR = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** Self-contained Linux /proc/swaps check (zero dependency on host/server store modules). */
export function isGuestSwapOff(procSwapsPath = "/proc/swaps"): boolean {
  if (!existsSync(procSwapsPath)) return false;
  try {
    const lines = readFileSync(procSwapsPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.length <= 1;
  } catch {
    return false;
  }
}

function parseBootstrapReply(line: string): {
  runId: string;
  nodeId: string;
  tokenHash: string;
  envelope: SealedBootstrap;
} {
  const parsed = JSON.parse(line) as {
    ok?: boolean;
    error?: string;
    runId?: string;
    nodeId?: string;
    tokenHash?: string;
    envelope?: SealedBootstrap;
  };
  if (!parsed.ok || !parsed.runId || !parsed.nodeId || !parsed.tokenHash || !parsed.envelope) {
    throw new Error(parsed.error || "bootstrap relay failed");
  }
  return {
    runId: parsed.runId,
    nodeId: parsed.nodeId,
    tokenHash: parsed.tokenHash,
    envelope: parsed.envelope,
  };
}

/**
 * Guest VM bootstrap flow:
 * 1. Verifies guest swap is OFF so decrypted jitconfig can never be paged to disk.
 * 2. Generates an ephemeral X25519 keypair in RAM.
 * 3. Fetches the X25519-sealed jitconfig over virtio-vsock relay.
 * 4. Decrypts strictly in RAM, hands off to actions/runner, and zeroes plaintext buffers immediately.
 */
export async function runGuestBootstrap(opts: {
  transport: GuestBootstrapTransport;
  execRunner: RunnerExecutor;
  checkSwapOff?: () => boolean;
}): Promise<number> {
  const swapOff = (opts.checkSwapOff ?? (() => isGuestSwapOff()))();
  if (!swapOff) {
    throw new Error("refusing bootstrap: guest swap must be disabled");
  }
  let keypair: ReturnType<typeof generateEphemeralKeyPair> | null = generateEphemeralKeyPair();
  const sealed = await opts.transport(keypair.publicKeyDerB64);
  const plainBuf = openForGuest(keypair.privateKey, sealed.envelope, {
    runId: sealed.runId,
    nodeId: sealed.nodeId,
    tokenHash: sealed.tokenHash,
  });
  // Release ephemeral private key reference immediately after ECDH decryption.
  keypair = null;
  try {
    return await opts.execRunner(plainBuf);
  } finally {
    zeroizeBuffer(plainBuf);
  }
}

/**
 * Spawns actions/runner with jitconfig passed via stdin pipe into ACTIONS_RUNNER_INPUT_JITCONFIG
 * (never on argv / `/proc/<pid>/cmdline`), zeroing `plainBuf` immediately after pipe write (VPS-B4).
 */
export async function spawnRunnerWithPipe(
  plainBuf: Buffer,
  runnerUser: string,
  runnerDir: string,
  onStarted?: RunnerStartedNotifier,
): Promise<number> {
  if (!existsSync(`${runnerDir}/run.sh`)) {
    zeroizeBuffer(plainBuf);
    throw new Error(`actions/runner entrypoint missing at ${runnerDir}/run.sh`);
  }
  const dropPriv = userInfo().username !== runnerUser;
  const cmd = [
    ...(dropPriv ? ["sudo", "-u", runnerUser, "-H", "--"] : []),
    "bash", "-c",
    'IFS= read -r ACTIONS_RUNNER_INPUT_JITCONFIG && export ACTIONS_RUNNER_INPUT_JITCONFIG && cd "$1" && exec ./run.sh',
    "_",
    runnerDir,
  ];
  const proc = Bun.spawn(cmd, {
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
  });
  // Notify host vps-agent BEFORE releasing jitconfig to stdin so a failed/stalled runner_started ack
  // aborts cleanly without ever letting the runner pick up a GitHub job and then get powered off (N-4).
  if (onStarted) {
    try {
      await onStarted();
    } catch (error) {
      zeroizeBuffer(plainBuf);
      try { await proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      await proc.exited.catch(() => undefined);
      throw error;
    }
  }
  try {
    proc.stdin.write(plainBuf);
    proc.stdin.write("\n");
    await proc.stdin.end();
  } finally {
    zeroizeBuffer(plainBuf);
  }
  return proc.exited;
}

/** Sends `{ event: "runner_started" }` over virtio-vsock so host transitions VM from starting -> running. */
export function vsockNotifyStarted(vsockPort: number, hostCid = 2, socatBin = "socat"): RunnerStartedNotifier {
  return async () => {
    const proc = Bun.spawn([socatBin, "-t", "10", "-", `VSOCK-CONNECT:${hostCid}:${vsockPort}`], {
      stdin: new Response(`${JSON.stringify({ event: "runner_started" })}\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const line = out.split("\n")[0]?.trim() ?? "";
    const parsed = line ? JSON.parse(line) as { ok?: boolean; error?: string } : { ok: false };
    if (!parsed.ok) {
      throw new Error(`runner_started notify failed (exit ${code}): ${parsed.error || err.trim() || "empty response"}`);
    }
  };
}

/** Sends `{ cid?, event: "runner_started" }` over Unix socket relay (used in tests or explicit Unix socket mode). */
export function unixSocketNotifyStarted(socketPath: string, cid?: number): RunnerStartedNotifier {
  return () => new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const payload = cid === undefined ? { event: "runner_started" } : { cid, event: "runner_started" };
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.write(`${JSON.stringify(payload)}\n`);
        },
        data(socket, chunk) {
          buf += Buffer.from(chunk).toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl === -1) return;
          const line = buf.slice(0, nl).trim();
          try {
            const parsed = JSON.parse(line) as { ok?: boolean; error?: string };
            if (!parsed.ok) throw new Error(parsed.error || "runner_started rejected");
            finish(() => resolve());
          } catch (error) {
            finish(() => reject(error));
          } finally {
            socket.end();
          }
        },
        error(_socket, err) {
          finish(() => reject(err));
        },
        close() {
          finish(() => reject(new Error("relay closed before acknowledging runner_started")));
        },
      },
    }).catch((err) => finish(() => reject(err)));
  });
}

/**
 * One-shot virtio-vsock transport using `socat - VSOCK-CONNECT:<hostCid>:<port>`.
 * The guest sends ONLY `{ pubkey }`; the host kernel enforces the peer CID (`SOCAT_PEERADDR`).
 */
export function vsockSocatTransport(vsockPort: number, hostCid = 2, socatBin = "socat"): GuestBootstrapTransport {
  return async (pubkey) => {
    // Use -t 20 so socat waits up to 20s after stdin EOF for the control plane + GitHub jitConfig reply.
    const proc = Bun.spawn([socatBin, "-t", "20", "-", `VSOCK-CONNECT:${hostCid}:${vsockPort}`], {
      stdin: new Response(`${JSON.stringify({ pubkey })}\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const line = out.split("\n")[0]?.trim() ?? "";
    if (!line) {
      throw new Error(`vsock bootstrap failed (exit ${code}): ${err.trim() || "empty response"}`);
    }
    return parseBootstrapReply(line);
  };
}

/** Sends `{ cid?, pubkey }\n` to a Unix socket relay and parses one JSON reply line (used in tests or explicit Unix socket mode). */
export function unixSocketTransport(socketPath: string, cid?: number): GuestBootstrapTransport {
  return (pubkey) => new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const payload = cid === undefined ? { pubkey } : { cid, pubkey };
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.write(`${JSON.stringify(payload)}\n`);
        },
        data(socket, chunk) {
          buf += Buffer.from(chunk).toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl === -1) return;
          const line = buf.slice(0, nl).trim();
          try {
            const reply = parseBootstrapReply(line);
            finish(() => resolve(reply));
          } catch (error) {
            finish(() => reject(error));
          } finally {
            socket.end();
          }
        },
        error(_socket, err) {
          finish(() => reject(err));
        },
        close() {
          finish(() => reject(new Error("bootstrap relay closed before responding")));
        },
      },
    }).catch((err) => finish(() => reject(err)));
  });
}

function readKernelParam(name: string, cmdlinePath = "/proc/cmdline"): string | null {
  if (!existsSync(cmdlinePath)) return null;
  const cmdline = readFileSync(cmdlinePath, "utf8");
  const match = new RegExp(`(?:^|\\s)${name}=([^\\s]+)`).exec(cmdline);
  return match?.[1] ?? null;
}

/** Configures deterministic guest eth0 IPv4, default route, and /etc/resolv.conf from kernel cmdline params. */
async function configureGuestNetwork(cmdlinePath = "/proc/cmdline"): Promise<void> {
  const ip = process.env.OPENCI_GUEST_IP ?? readKernelParam("openci.ip", cmdlinePath);
  const gw = process.env.OPENCI_GUEST_GW ?? readKernelParam("openci.gw", cmdlinePath);
  const dns = process.env.OPENCI_GUEST_DNS ?? readKernelParam("openci.dns", cmdlinePath);
  if (!ip || !gw) return;
  if (!IPV4_CIDR.test(ip) || !IPV4_ADDR.test(gw)) {
    throw new Error("invalid guest network parameters in kernel cmdline");
  }
  const run = async (cmd: string[]) => {
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
    const code = await proc.exited;
    if (code !== 0) {
      const err = await new Response(proc.stderr).text().catch(() => "");
      throw new Error(`${cmd.join(" ")} failed (${code}): ${err.trim()}`);
    }
  };
  await run(["ip", "addr", "replace", ip, "dev", "eth0"]);
  await run(["ip", "link", "set", "eth0", "up"]);
  await run(["ip", "route", "replace", "default", "via", gw]);
  if (dns && IPV4_ADDR.test(dns)) {
    writeFileSync("/etc/resolv.conf", `nameserver ${dns}\nnameserver 8.8.8.8\n`, "utf8");
  }
}

if (import.meta.main) {
  await configureGuestNetwork();
  const relaySocket = process.env.OPENCI_BOOTSTRAP_SOCKET || null;
  const vsockPort = Number(process.env.OPENCI_VSOCK_PORT ?? readKernelParam("openci.vsock_port") ?? 5252);
  const runnerDir = process.env.OPENCI_RUNNER_DIR ?? "/opt/actions-runner";
  const runnerUser = process.env.OPENCI_RUNNER_USER ?? "runner";
  let transport: GuestBootstrapTransport;
  let notifyStarted: RunnerStartedNotifier;
  if (relaySocket) {
    const cidRaw = process.env.OPENCI_VSOCK_CID;
    const cid = cidRaw ? Number(cidRaw) : undefined;
    transport = unixSocketTransport(relaySocket, cid);
    notifyStarted = unixSocketNotifyStarted(relaySocket, cid);
  } else {
    if (!Number.isSafeInteger(vsockPort) || vsockPort < 1 || vsockPort > 65535) {
      console.error("openci-bootstrap: missing valid vsock port");
      process.exit(1);
    }
    transport = vsockSocatTransport(vsockPort);
    notifyStarted = vsockNotifyStarted(vsockPort);
  }
  const code = await runGuestBootstrap({
    transport,
    execRunner: (plainBuf) => spawnRunnerWithPipe(plainBuf, runnerUser, runnerDir, notifyStarted),
  });
  process.exit(code);
}
