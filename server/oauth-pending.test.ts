import { expect, test } from "bun:test";
import { MAX_PENDING_STATE_LENGTH, PendingLogins } from "./oauth-pending";

const SECRET = "client-secret-value";
const NOW = 1_700_000_000_000;

test("sealed pending state round-trips verifier and next", () => {
  const logins = new PendingLogins(SECRET, () => NOW);
  const { state, verifier } = logins.start("/ko/app/runs/a-b");
  expect(state.length).toBeLessThanOrEqual(MAX_PENDING_STATE_LENGTH);
  expect(logins.take(state)).toEqual({ verifier, next: "/ko/app/runs/a-b", expiresAt: NOW + 600_000 });
});

test("a pending state is single-use", () => {
  const logins = new PendingLogins(SECRET, () => NOW);
  const { state } = logins.start("/app/");
  expect(logins.take(state)).toBeDefined();
  expect(logins.take(state)).toBeUndefined();
  expect(logins.take(`${state}=`)).toBeUndefined();
  const next = logins.start("/app/").state;
  expect(logins.take(` ${next}`)).toBeUndefined();
  expect(logins.take(next)).toBeDefined();
});

test("expired, tampered or foreign-sealed states are rejected", () => {
  let now = NOW;
  const logins = new PendingLogins(SECRET, () => now);
  const { state } = logins.start("/app/");
  now += 10 * 60_000 + 1;
  expect(logins.take(state)).toBeUndefined();

  now = NOW;
  const foreign = new PendingLogins("another-secret", () => now).start("/app/");
  expect(logins.take(foreign.state)).toBeUndefined();
  const tampered = state.slice(0, -2) + (state.endsWith("A") ? "BB" : "AA");
  expect(logins.take(tampered)).toBeUndefined();
  expect(logins.take("not-a-state")).toBeUndefined();
});

test("a 200-character next path still fits in one state token", () => {
  const next = "/app/runs/" + "a".repeat(200 - "/app/runs/".length);
  const { state } = new PendingLogins(SECRET, () => NOW).start(next);
  expect(state.length).toBeLessThanOrEqual(MAX_PENDING_STATE_LENGTH);
});

test("accepts states sealed with previousSecret during key rotation and seals new states with primary secret", () => {
  const oldLogins = new PendingLogins("old-secret", () => NOW);
  const { state: oldState, verifier: oldVerifier } = oldLogins.start("/app/runs");

  const rotated = new PendingLogins("new-secret", () => NOW, "old-secret");
  expect(rotated.take(oldState)).toEqual({ verifier: oldVerifier, next: "/app/runs", expiresAt: NOW + 600_000 });
  expect(rotated.take(oldState)).toBeUndefined();

  const { state: newState } = rotated.start("/app/");
  expect(oldLogins.take(newState)).toBeUndefined();
});
