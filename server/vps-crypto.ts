import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

const HKDF_INFO = Buffer.from("openci-vps-bootstrap-v1", "utf8");
const X25519_SPKI_DER_BYTES = 44;
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const CANONICAL_X25519_B64 = /^[A-Za-z0-9+/]{59}=$/;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const PROBE_PRIVATE_KEY = generateKeyPairSync("x25519").privateKey;

function isAllZero(buf: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < buf.length; i++) acc |= buf[i]!;
  return acc === 0;
}

export type BootstrapAad = {
  runId: string;
  nodeId: string;
  tokenHash: string;
};

export type SealedBootstrap = {
  version: 1;
  /** Base64-encoded sender ephemeral X25519 SPKI DER public key (44 bytes). */
  epk: string;
  /** Base64-encoded 12-byte AES-256-GCM nonce. */
  nonce: string;
  /** Base64-encoded AES-256-GCM ciphertext. */
  ciphertext: string;
  /** Base64-encoded 16-byte AES-256-GCM authentication tag. */
  tag: string;
};

export type EphemeralKeyPair = {
  publicKeyDerB64: string;
  privateKey: KeyObject;
};

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function zeroizeBuffer(buf: Uint8Array): void {
  buf.fill(0);
}

function encodeAad(aad: BootstrapAad): Buffer {
  return Buffer.from(JSON.stringify([aad.runId, aad.nodeId, aad.tokenHash]), "utf8");
}

function parseX25519PublicKey(spkiDerB64: string): KeyObject {
  if (!CANONICAL_X25519_B64.test(spkiDerB64)) {
    throw new Error("invalid X25519 public key encoding");
  }
  const der = Buffer.from(spkiDerB64, "base64");
  if (der.length !== X25519_SPKI_DER_BYTES || der.toString("base64") !== spkiDerB64) {
    throw new Error("invalid X25519 public key length");
  }
  if (!der.subarray(0, X25519_SPKI_PREFIX.length).equals(X25519_SPKI_PREFIX)) {
    throw new Error("invalid X25519 SPKI header");
  }
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "x25519") {
    throw new Error("public key must be X25519");
  }
  // RFC 7748 §6.1: reject low-order points (e.g. all-zero) before minting any GitHub JIT runner.
  const probe = diffieHellman({ privateKey: PROBE_PRIVATE_KEY, publicKey: key });
  try {
    if (isAllZero(probe)) throw new Error("low-order X25519 public key");
  } finally {
    zeroizeBuffer(probe);
  }
  return key;
}

export function isValidX25519PublicKey(spkiDerB64: unknown): spkiDerB64 is string {
  if (typeof spkiDerB64 !== "string" || spkiDerB64.length !== 60) return false;
  try {
    parseX25519PublicKey(spkiDerB64);
    return true;
  } catch {
    return false;
  }
}

export function generateEphemeralKeyPair(): EphemeralKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return { publicKeyDerB64: spki.toString("base64"), privateKey };
}

function deriveKey(sharedSecret: Buffer, aadBytes: Buffer): Buffer {
  const salt = createHash("sha256").update(aadBytes).digest();
  return Buffer.from(hkdfSync("sha256", sharedSecret, salt, HKDF_INFO, 32));
}

/**
 * Encrypts a JIT runner config for one specific guest VM ephemeral X25519 public key.
 * Uses a fresh sender ephemeral keypair per message (forward secrecy) and binds the
 * ciphertext to (runId, nodeId, tokenHash) via HKDF salt and AES-256-GCM AAD.
 */
export function sealForGuest(guestPubDerB64: string, plaintext: string, aad: BootstrapAad): SealedBootstrap {
  const guestPub = parseX25519PublicKey(guestPubDerB64);
  const sender = generateKeyPairSync("x25519");
  const senderPubDer = sender.publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const aadBytes = encodeAad(aad);
  const shared = diffieHellman({ privateKey: sender.privateKey, publicKey: guestPub });
  if (isAllZero(shared)) {
    zeroizeBuffer(shared);
    throw new Error("low-order X25519 shared secret");
  }
  const key = deriveKey(shared, aadBytes);
  const nonce = randomBytes(NONCE_BYTES);
  const plainBuf = Buffer.from(plaintext, "utf8");
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aadBytes);
    const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: 1,
      epk: senderPubDer.toString("base64"),
      nonce: nonce.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      tag: tag.toString("base64"),
    };
  } finally {
    zeroizeBuffer(shared);
    zeroizeBuffer(key);
    zeroizeBuffer(plainBuf);
  }
}

/**
 * Decrypts a sealed bootstrap envelope inside the guest VM using its in-memory
 * ephemeral X25519 private key. Throws if the envelope or AAD was tampered with.
 */
export function openForGuest(guestPrivateKey: KeyObject, envelope: SealedBootstrap, aad: BootstrapAad): Buffer {
  if (envelope.version !== 1) throw new Error("unsupported bootstrap envelope version");
  const senderPub = parseX25519PublicKey(envelope.epk);
  const nonce = Buffer.from(envelope.nonce, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("invalid bootstrap envelope parameters");
  }
  const aadBytes = encodeAad(aad);
  const shared = diffieHellman({ privateKey: guestPrivateKey, publicKey: senderPub });
  if (isAllZero(shared)) {
    zeroizeBuffer(shared);
    throw new Error("low-order X25519 shared secret");
  }
  const key = deriveKey(shared, aadBytes);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aadBytes);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    zeroizeBuffer(shared);
    zeroizeBuffer(key);
  }
}
