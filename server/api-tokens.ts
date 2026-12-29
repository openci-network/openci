import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

export const MAX_ACTIVE_TOKENS = 5;
export const MAX_TOKEN_NAME = 64;
const PREFIX = "oci_";
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SHAPE = /^oci_[0-9A-Za-z]{32}$/;
const LAST_USED_UPDATE_MS = 60_000;

export type ApiToken = { id: number; name: string; hint: string; createdAt: number; lastUsedAt: number | null };
// user-missing: 계정이 이미 삭제됨(호출자는 401). limit: 활성 토큰 5개 초과(호출자는 409).
export type CreateTokenResult = { ok: true; token: string; info: ApiToken } | { ok: false; reason: "user-missing" | "limit" };
type Row = { id: number; name: string; hint: string; created_at: number; last_used_at: number | null };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const toToken = (row: Row): ApiToken => ({ id: row.id, name: row.name, hint: row.hint, createdAt: row.created_at, lastUsedAt: row.last_used_at });

// 62 = 248 / 4 이므로 248 이상인 바이트를 버리면 글자가 고르게 나온다(나머지 연산 편향 없음).
function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (byte < 248 && out.length < length) out += ALPHABET[byte % 62];
    }
  }
  return out;
}

export class ApiTokens {
  constructor(private db: Database, private now: () => number) {}

  list(userId: number): ApiToken[] {
    return this.db.query<Row, [number]>("SELECT id, name, hint, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY id").all(userId).map(toToken);
  }

  // 번호는 다시 쓰지 않는다(#511). 원문 토큰은 여기서 한 번만 돌려준다. 계정 확인과 INSERT 를 같은 트랜잭션으로 묶어 삭제와 경쟁해도 FK 오류(500)를 내지 않는다.
  create(userId: number, name: string): CreateTokenResult {
    return this.db.transaction((): CreateTokenResult => {
      if (!this.db.query<{ id: number }, [number]>("SELECT id FROM users WHERE id = ?").get(userId)) return { ok: false, reason: "user-missing" };
      const active = this.db.query<{ n: number }, [number]>("SELECT COUNT(*) n FROM api_tokens WHERE user_id = ?").get(userId)!.n;
      if (active >= MAX_ACTIVE_TOKENS) return { ok: false, reason: "limit" };
      const token = PREFIX + randomBase62(32);
      const row = this.db
        .query<Row, [number, string, string, string, number]>(
          "INSERT INTO api_tokens(id, user_id, token_hash, name, hint, created_at) VALUES ((SELECT last + 1 FROM api_token_ids), ?, ?, ?, ?, ?) RETURNING id, name, hint, created_at, last_used_at",
        )
        .get(userId, sha256(token), name, token.slice(-4), this.now())!;
      return { ok: true, token, info: toToken(row) };
    }).immediate();
  }

  revoke(userId: number, id: number): boolean {
    return this.db.query("DELETE FROM api_tokens WHERE id = ? AND user_id = ?").run(id, userId).changes === 1;
  }

  // Authorization 헤더 값으로 토큰 주인을 찾는다. 형식이 틀리거나 모르는(폐기된) 토큰이거나 삭제된 계정의 토큰이면 null.
  authenticate(header: string): { userId: number; tokenId: number; tokenHash: string } | null {
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!SHAPE.test(token)) return null;
    const hash = sha256(token);
    // Read-only lookup first so unknown/revoked tokens never acquire a SQLite write lock.
    const row = this.db
      .query<{ id: number; user_id: number; last_used_at: number | null }, [string]>(
        "SELECT t.id, t.user_id, t.last_used_at FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?",
      )
      .get(hash);
    if (!row) return null;
    const now = this.now();
    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_UPDATE_MS) {
      const stillValid = this.db.transaction(() => {
        const current = this.db
          .query<{ id: number }, [number]>(
            "SELECT t.id FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = ?",
          )
          .get(row.id);
        if (!current) return false;
        this.db.query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now, row.id);
        return true;
      }).immediate();
      if (!stillValid) return null;
    }
    return { userId: row.user_id, tokenId: row.id, tokenHash: hash };
  }
}
