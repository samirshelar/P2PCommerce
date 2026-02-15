/**
 * Browser-compatible cryptography module.
 *
 * Replaces Node.js `crypto` with:
 * - @noble/curves for X25519 (ECDH) and Ed25519 (signing)
 * - Web Crypto API (crypto.subtle) for AES-256-GCM and SHA-256
 * - crypto.getRandomValues / crypto.randomUUID for randomness
 */

import { x25519, ed25519 } from '@noble/curves/ed25519.js'

// ── Constants ──

const E2E_VERSION = 1
const E2E_ALGO = 'aes-256-gcm' as const
const E2E_KEY_BYTES = 32
const E2E_IV_BYTES = 12
const E2E_TAG_BYTES = 16
const E2E_SHARED_KEY_CONTEXT = 'ipv6-p2p-chat:e2e:x25519:v1'
const E2E_PUBLIC_KEY_MAX_BYTES = 256

// SPKI DER prefixes for 32-byte raw public keys
// X25519: OID 1.3.101.110
const X25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00
])
// Ed25519: OID 1.3.101.112
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00
])

// ── Types ──

export type EncryptedPayload = {
  v: 1
  alg: 'aes-256-gcm'
  iv: string   // base64
  ct: string   // base64
  tag: string  // base64
}

export type X25519KeyPair = {
  privateKey: Uint8Array
  publicKey: Uint8Array
  publicKeyB64: string  // SPKI DER base64 for wire compatibility
}

export type Ed25519KeyPair = {
  privateKey: Uint8Array
  publicKey: Uint8Array
  publicKeyB64: string  // SPKI DER base64 for wire compatibility
}

// ── Helpers: base64 ──

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

// ── Helpers: SPKI DER encoding/decoding ──

function wrapRawKeyInSpki(rawKey: Uint8Array, prefix: Uint8Array): Uint8Array {
  const result = new Uint8Array(prefix.length + rawKey.length)
  result.set(prefix, 0)
  result.set(rawKey, prefix.length)
  return result
}

function unwrapRawKeyFromSpki(
  der: Uint8Array,
  prefix: Uint8Array
): Uint8Array | null {
  if (der.length !== prefix.length + 32) return null
  for (let i = 0; i < prefix.length; i++) {
    if (der[i] !== prefix[i]) return null
  }
  return der.slice(prefix.length)
}

// ── Randomness ──

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n))
}

export function randomUUID(): string {
  return crypto.randomUUID()
}

// ── SHA-256 ──

// Helper to work around TS strict Uint8Array/BufferSource incompatibility.
// Uint8Array.buffer is typed as ArrayBufferLike (which includes SharedArrayBuffer),
// but Web Crypto APIs require ArrayBuffer. This creates a proper ArrayBuffer view.
function buf(u8: Uint8Array): ArrayBuffer {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const hash = await crypto.subtle.digest('SHA-256', buf(data))
  return new Uint8Array(hash)
}

// ── X25519 Key Exchange ──

export function generateX25519KeyPair(): X25519KeyPair {
  const privateKey = randomBytes(32)
  const publicKey = x25519.getPublicKey(privateKey)
  const spki = wrapRawKeyInSpki(publicKey, X25519_SPKI_PREFIX)
  return {
    privateKey,
    publicKey,
    publicKeyB64: uint8ToBase64(spki)
  }
}

/**
 * Derive a shared AES key from X25519 ECDH + HKDF-like construction.
 * Matches the backend's derivePeerSharedKey: SHA-256(secret | "|" | context | "|" | sortedPeerIds)
 */
export async function deriveSharedKey(
  selfPrivateKey: Uint8Array,
  remotePublicKey: Uint8Array,
  selfPeerId: string,
  remotePeerId: string
): Promise<Uint8Array> {
  const secret = x25519.getSharedSecret(selfPrivateKey, remotePublicKey)
  const scope = [selfPeerId, remotePeerId].sort().join('|')

  const encoder = new TextEncoder()
  const parts = [
    secret,
    encoder.encode('|'),
    encoder.encode(E2E_SHARED_KEY_CONTEXT),
    encoder.encode('|'),
    encoder.encode(scope)
  ]

  const totalLen = parts.reduce((acc, p) => acc + p.length, 0)
  const combined = new Uint8Array(totalLen)
  let offset = 0
  for (const part of parts) {
    combined.set(part, offset)
    offset += part.length
  }

  const digest = await sha256(combined)
  return digest.slice(0, E2E_KEY_BYTES)
}

// ── AES-256-GCM Encryption/Decryption ──

export async function encryptEnvelope(
  key: Uint8Array,
  payload: unknown
): Promise<EncryptedPayload> {
  const iv = randomBytes(E2E_IV_BYTES)
  const plaintext = new TextEncoder().encode(JSON.stringify(payload))

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    buf(key),
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  )

  const ciphertextWithTag = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: buf(iv), tagLength: E2E_TAG_BYTES * 8 },
    cryptoKey,
    buf(plaintext)
  )

  // Web Crypto appends the auth tag to the ciphertext
  const result = new Uint8Array(ciphertextWithTag)
  const ct = result.slice(0, result.length - E2E_TAG_BYTES)
  const tag = result.slice(result.length - E2E_TAG_BYTES)

  return {
    v: E2E_VERSION,
    alg: E2E_ALGO,
    iv: uint8ToBase64(iv),
    ct: uint8ToBase64(ct),
    tag: uint8ToBase64(tag)
  }
}

export async function decryptEnvelope(
  key: Uint8Array,
  payload: EncryptedPayload
): Promise<unknown> {
  const iv = base64ToUint8(payload.iv)
  const ct = base64ToUint8(payload.ct)
  const tag = base64ToUint8(payload.tag)

  // Web Crypto expects ciphertext + tag concatenated
  const ciphertextWithTag = new Uint8Array(ct.length + tag.length)
  ciphertextWithTag.set(ct, 0)
  ciphertextWithTag.set(tag, ct.length)

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    buf(key),
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  )

  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf(iv), tagLength: E2E_TAG_BYTES * 8 },
    cryptoKey,
    buf(ciphertextWithTag)
  )

  const plaintext = new TextDecoder().decode(plainBuffer)
  return JSON.parse(plaintext)
}

// ── Ed25519 Signing ──

export function generateEd25519KeyPair(): Ed25519KeyPair {
  const privateKey = randomBytes(32)
  const publicKey = ed25519.getPublicKey(privateKey)
  const spki = wrapRawKeyInSpki(publicKey, ED25519_SPKI_PREFIX)
  return {
    privateKey,
    publicKey,
    publicKeyB64: uint8ToBase64(spki)
  }
}

export function signData(privateKey: Uint8Array, data: Uint8Array): string {
  const sig = ed25519.sign(data, privateKey)
  return uint8ToBase64(sig)
}

export function verifySignature(
  publicKey: Uint8Array,
  signatureB64: string,
  data: Uint8Array
): boolean {
  try {
    const sig = base64ToUint8(signatureB64)
    return ed25519.verify(sig, data, publicKey)
  } catch {
    return false
  }
}

// ── Public Key Import ──

/**
 * Import a public key from base64-encoded SPKI DER, returning the raw 32-byte key.
 * Compatible with the backend's importPeerPublicKeyFromB64 / importTokenPublicKeyFromB64.
 */
export function importX25519PublicKeyFromB64(pubKeyB64: string): Uint8Array | null {
  try {
    const der = base64ToUint8(pubKeyB64)
    if (der.length < 16 || der.length > E2E_PUBLIC_KEY_MAX_BYTES) return null
    return unwrapRawKeyFromSpki(der, X25519_SPKI_PREFIX)
  } catch {
    return null
  }
}

export function importEd25519PublicKeyFromB64(pubKeyB64: string): Uint8Array | null {
  try {
    const der = base64ToUint8(pubKeyB64)
    if (der.length < 16 || der.length > E2E_PUBLIC_KEY_MAX_BYTES) return null
    return unwrapRawKeyFromSpki(der, ED25519_SPKI_PREFIX)
  } catch {
    return null
  }
}

/**
 * Generic import that tries both X25519 and Ed25519 SPKI formats.
 */
export function importPublicKeyFromB64(
  pubKeyB64: string,
  algorithm: 'x25519' | 'ed25519'
): Uint8Array | null {
  if (algorithm === 'x25519') return importX25519PublicKeyFromB64(pubKeyB64)
  if (algorithm === 'ed25519') return importEd25519PublicKeyFromB64(pubKeyB64)
  return null
}

// ── Serialization helpers for IndexedDB persistence ──

/**
 * Serialize an X25519 key pair to JSON-safe format for storage.
 */
export function serializeX25519KeyPair(kp: X25519KeyPair): {
  privateKeyB64: string
  publicKeyB64: string
} {
  return {
    privateKeyB64: uint8ToBase64(kp.privateKey),
    publicKeyB64: kp.publicKeyB64
  }
}

/**
 * Deserialize an X25519 key pair from stored format.
 */
export function deserializeX25519KeyPair(data: {
  privateKeyB64: string
  publicKeyB64: string
}): X25519KeyPair {
  const privateKey = base64ToUint8(data.privateKeyB64)
  const publicKey = x25519.getPublicKey(privateKey)
  return {
    privateKey,
    publicKey,
    publicKeyB64: data.publicKeyB64
  }
}

/**
 * Serialize an Ed25519 key pair to JSON-safe format for storage.
 */
export function serializeEd25519KeyPair(kp: Ed25519KeyPair): {
  privateKeyB64: string
  publicKeyB64: string
} {
  return {
    privateKeyB64: uint8ToBase64(kp.privateKey),
    publicKeyB64: kp.publicKeyB64
  }
}

/**
 * Deserialize an Ed25519 key pair from stored format.
 */
export function deserializeEd25519KeyPair(data: {
  privateKeyB64: string
  publicKeyB64: string
}): Ed25519KeyPair {
  const privateKey = base64ToUint8(data.privateKeyB64)
  const publicKey = ed25519.getPublicKey(privateKey)
  return {
    privateKey,
    publicKey,
    publicKeyB64: data.publicKeyB64
  }
}

// Re-export base64 helpers for use by other modules
export { uint8ToBase64, base64ToUint8 }
