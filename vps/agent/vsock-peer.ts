const MAX_PEER_LINE_BYTES = 4096;
const PEER_READ_TIMEOUT_MS = 10_000;
const RELAY_CONNECT_TIMEOUT_MS = 20_000;

export type VsockPeerPayload =
  | { pubkey: string }
  | { event: "runner_started" };

/**
 * Authenticates a guest virtio-vsock connection using the Linux kernel's peer CID
 * exposed by `socat VSOCK-LISTEN:<port>,reuseaddr,fork` via `SOCAT_PEERADDR`.
 * Any `cid` field supplied inside the guest JSON payload is intentionally ignored so
 * one guest VM can never spoof another VM's CID.
 */
export async function handleVsockPeerLine(
  peerAddrEnv: string | undefined,
  rawLine: string,
  forward: (cid: number, pubkeyOrPayload: string, event?: "runner_started") => Promise<string>,
): Promise<string> {
  if (!peerAddrEnv || !/^\d{1,5}$/.test(peerAddrEnv.trim())) {
    return JSON.stringify({ ok: false, error: "unauthenticated vsock peer CID" });
  }
  const cid = Number(peerAddrEnv.trim());
  if (!Number.isSafeInteger(cid) || cid < 3 || cid > 60_000) {
    return JSON.stringify({ ok: false, error: "invalid vsock peer CID" });
  }
  if (rawLine.length > MAX_PEER_LINE_BYTES) {
    return JSON.stringify({ ok: false, error: "bootstrap request too large" });
  }
  let parsed: { pubkey?: unknown; event?: unknown };
  try {
    parsed = JSON.parse(rawLine) as { pubkey?: unknown; event?: unknown };
  } catch {
    return JSON.stringify({ ok: false, error: "invalid JSON request" });
  }
  if (parsed.event === "runner_started") {
    try {
      return await forward(cid, "", "runner_started");
    } catch (error) {
      return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "event relay failed" });
    }
  }
  if (typeof parsed.pubkey !== "string" || parsed.pubkey.length < 40 || parsed.pubkey.length > 96) {
    return JSON.stringify({ ok: false, error: "invalid pubkey" });
  }
  try {
    return await forward(cid, parsed.pubkey);
  } catch (error) {
    return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "bootstrap relay failed" });
  }
}

export function forwardToRelaySocket(
  socketPath: string,
  cid: number,
  pubkey: string,
  timeoutMs = RELAY_CONNECT_TIMEOUT_MS,
  event?: "runner_started",
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;
    let activeSocket: { end(): void } | null = null;
    const timer = setTimeout(() => {
      finish(() => reject(new Error("relay socket timed out")));
      activeSocket?.end();
    }, timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const msg = event === "runner_started" ? { cid, event } : { cid, pubkey };
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          activeSocket = socket;
          socket.write(`${JSON.stringify(msg)}\n`);
        },
        data(socket, chunk) {
          buf += Buffer.from(chunk).toString("utf8");
          if (buf.length > 65_536) {
            finish(() => reject(new Error("relay reply too large")));
            socket.end();
            return;
          }
          const nl = buf.indexOf("\n");
          if (nl === -1) return;
          const line = buf.slice(0, nl).trim();
          finish(() => resolve(line));
          socket.end();
        },
        error(_socket, err) {
          finish(() => reject(err));
        },
        close() {
          finish(() => reject(new Error("relay socket closed before reply")));
        },
      },
    }).catch((err) => finish(() => reject(err)));
  });
}

async function readSingleLine(maxBytes: number, timeoutMs = PEER_READ_TIMEOUT_MS): Promise<string> {
  const reader = Bun.stdin.stream().getReader();
  let buf = "";
  const timer = setTimeout(() => {
    void reader.cancel().catch(() => undefined);
  }, timeoutMs);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += Buffer.from(value).toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) return buf.slice(0, nl).trim();
      if (buf.length > maxBytes) return buf;
    }
    return buf.trim();
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

if (import.meta.main) {
  const socketPath = process.env.VPS_RELAY_SOCKET || "/run/openci-vps/bootstrap-relay.sock";
  const line = await readSingleLine(MAX_PEER_LINE_BYTES);
  const reply = await handleVsockPeerLine(
    process.env.SOCAT_PEERADDR,
    line,
    (cid, pubkey, event) => forwardToRelaySocket(socketPath, cid, pubkey, RELAY_CONNECT_TIMEOUT_MS, event),
  );
  process.stdout.write(`${reply}\n`);
}
