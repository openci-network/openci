import type { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

export const PENDING_REVOKE_TTL_MS = 7 * 86_400_000;
export const PENDING_REVOKE_RETRY_BASE_MS = 60_000;
export const PENDING_REVOKE_RETRY_MAX_MS = 3_600_000;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

type Row = { token_hash: string; sealed: Uint8Array };

// 계정을 지우거나 로그아웃하거나 세션이 만료될 때 GitHub 토큰을 폐기가 끝날 때까지 DB 에 암호화해 둔다.
// 세션과 같은 키 파생(AES-256-GCM)을 쓰되, 토큰 해시를 AAD 로 묶어 행을 바꿔치기할 수 없게 한다.
export class PendingRevocations {
  private keys: Buffer[];

  constructor(
    private db: Database,
    secret: string,
    private now: () => number,
    previousSecret?: string,
  ) {
    this.keys = [
      Buffer.from(hkdfSync("sha256", secret, "", "openci-pending-revoke-v1", 32)),
      ...(previousSecret && previousSecret !== secret
        ? [Buffer.from(hkdfSync("sha256", previousSecret, "", "openci-pending-revoke-v1", 32))]
        : []),
    ];
  }

  // 부른 쪽이 곧바로 한 번 폐기를 시도하면 틱은 기본 백오프 뒤에 이어받는다. 시도하지 않으면 delayMs 를 0 으로 준다.
  add(token: string, delayMs = PENDING_REVOKE_RETRY_BASE_MS): void {
    const now = this.now();
    const hash = hashToken(token);
    this.db
      .query(
        `INSERT INTO pending_revocations (token_hash, sealed, created_at, expires_at, attempts, next_attempt_at)
         VALUES (?, ?, ?, ?, 0, ?)
         ON CONFLICT(token_hash) DO UPDATE SET next_attempt_at = MIN(pending_revocations.next_attempt_at, excluded.next_attempt_at)`,
      )
      .run(hash, this.seal(hash, token), now, now + PENDING_REVOKE_TTL_MS, now + delayMs);
  }

  // 지금 폐기할 토큰 하나. 없으면 undefined.
  next(): string | undefined {
    return this.due(1)[0];
  }

  // 지금 폐기할 서로 다른 토큰을 최대 limit 개까지 읽는다. 손상된 행은 즉시 제거한다.
  due(limit: number): string[] {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const now = this.now();
    const out: string[] = [];
    const seen = new Set<string>();
    for (;;) {
      const rows = this.db
        .query<Row, [number, number, string, number]>(
          `SELECT token_hash, sealed FROM pending_revocations
           WHERE next_attempt_at <= ? AND expires_at > ?
             AND token_hash NOT IN (SELECT value FROM json_each(?))
           ORDER BY next_attempt_at, token_hash LIMIT ?`,
        )
        .all(now, now, JSON.stringify([...seen]), limit - out.length);
      if (rows.length === 0) return out;
      let removed = false;
      for (const row of rows) {
        const token = this.open(row.token_hash, row.sealed);
        if (token !== undefined) {
          seen.add(row.token_hash);
          out.push(token);
        } else {
          // 앱 비밀값이 바뀌었거나 값이 손상된 행은 풀 수 없으므로 폐기할 수도 없다. 버린다.
          this.remove(row.token_hash);
          removed = true;
        }
      }
      if (!removed || out.length >= limit) return out;
    }
  }

  has(token: string): boolean {
    return this.db.query("SELECT 1 FROM pending_revocations WHERE token_hash = ?").get(hashToken(token)) !== null;
  }

  isDue(token: string): boolean {
    const now = this.now();
    return this.db.query(
      "SELECT 1 FROM pending_revocations WHERE token_hash = ? AND next_attempt_at <= ? AND expires_at > ?",
    ).get(hashToken(token), now, now) !== null;
  }

  done(token: string): void {
    this.remove(hashToken(token));
  }

  failed(token: string): void {
    const now = this.now();
    this.db
      .query(
        `UPDATE pending_revocations
         SET attempts = attempts + 1,
             next_attempt_at = ? + MIN(?, ? * (1 << MIN(attempts, 16)))
         WHERE token_hash = ?`,
      )
      .run(now, PENDING_REVOKE_RETRY_MAX_MS, PENDING_REVOKE_RETRY_BASE_MS, hashToken(token));
  }

  sweep(): number {
    return this.db.query("DELETE FROM pending_revocations WHERE expires_at <= ?").run(this.now()).changes;
  }

  private remove(tokenHash: string): void {
    this.db.query("DELETE FROM pending_revocations WHERE token_hash = ?").run(tokenHash);
  }

  private seal(hash: string, token: string): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.keys[0]!, iv).setAAD(Buffer.from(hash));
    const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  private open(hash: string, sealed: Uint8Array): string | undefined {
    const data = Buffer.from(sealed);
    for (const key of this.keys) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
          .setAAD(Buffer.from(hash))
          .setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
        const body = decipher.update(data.subarray(IV_BYTES + TAG_BYTES));
        return Buffer.concat([body, decipher.final()]).toString("utf8");
      } catch {
        continue;
      }
    }
    return undefined;
  }
}
