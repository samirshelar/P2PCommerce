/**
 * Message validation - shared between browser and relay.
 * Extracted from index.ts validateMsg() and helpers.
 */

import {
  type AnyMsg,
  type EncryptedPayload,
  type EncryptedPeerMap,
  E2E_VERSION,
  E2E_ALGO,
  E2E_IV_BYTES,
  E2E_TAG_BYTES,
  E2E_PUBLIC_KEY_MAX_BYTES,
  MAX_FILE_BYTES,
  MAX_ENCRYPTED_BYTES,
  TOKEN_SELF_MINT_MAX,
} from './types'

export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null
}

export function isBase64(s: string): boolean {
  if (s.length < 1 || s.length % 4 !== 0) return false
  return /^[A-Za-z0-9+/]+={0,2}$/.test(s)
}

export function decodedB64ByteLength(s: string): number {
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0
  return Math.floor((s.length * 3) / 4) - pad
}

export function validateEncryptedPayload(obj: unknown): EncryptedPayload | null {
  if (!isRecord(obj)) return null
  if (obj.v !== E2E_VERSION) return null
  if (obj.alg !== E2E_ALGO) return null
  if (typeof obj.iv !== 'string' || !isBase64(obj.iv) || decodedB64ByteLength(obj.iv) !== E2E_IV_BYTES) return null
  if (typeof obj.ct !== 'string' || !isBase64(obj.ct)) return null
  if (decodedB64ByteLength(obj.ct) < 1 || decodedB64ByteLength(obj.ct) > MAX_ENCRYPTED_BYTES) return null
  if (typeof obj.tag !== 'string' || !isBase64(obj.tag) || decodedB64ByteLength(obj.tag) !== E2E_TAG_BYTES) return null
  return { v: E2E_VERSION, alg: E2E_ALGO, iv: obj.iv, ct: obj.ct, tag: obj.tag }
}

export function validateEncryptedPeerMap(obj: unknown): EncryptedPeerMap | null {
  if (!isRecord(obj)) return null
  const entries = Object.entries(obj)
  if (entries.length < 1 || entries.length > 1024) return null
  const out: EncryptedPeerMap = {}
  for (const [peerId, payload] of entries) {
    if (typeof peerId !== 'string' || peerId.length < 1) return null
    const enc = validateEncryptedPayload(payload)
    if (!enc) return null
    out[peerId] = enc
  }
  return out
}

export function validateMsg(obj: unknown): AnyMsg | null {
  if (!isRecord(obj)) return null

  const type = obj.type
  const from = obj.from
  const nick = obj.nick
  const ts = obj.ts

  const validTypes = [
    'chat', 'location', 'dm', 'file', 'signal', 'typing', 'receipt', 'keyx',
    'market-listing', 'market-bid', 'market-bid-decision', 'market-work-done',
    'token-mint-request', 'token-mint-approval', 'token-transfer',
  ]
  if (typeof type !== 'string' || !validTypes.includes(type)) return null
  if (typeof from !== 'string' || from.length < 1) return null
  if (typeof nick !== 'string') return null
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null

  if (type === 'keyx') {
    if (typeof obj.to !== 'string' || (obj.to as string).length < 1) return null
    if (typeof obj.pubKey !== 'string' || !isBase64(obj.pubKey as string)) return null
    const bytes = decodedB64ByteLength(obj.pubKey as string)
    if (bytes < 16 || bytes > E2E_PUBLIC_KEY_MAX_BYTES) return null
    return { type, from, nick, ts, to: obj.to, pubKey: obj.pubKey } as AnyMsg
  }

  if (type === 'market-listing') {
    const { listingId, title, description, price, lat, lon } = obj as any
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof title !== 'string' || title.trim().length < 1 || title.length > 160) return null
    if (typeof description !== 'string' || description.length > 2000) return null
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return null
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null
    if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) return null
    return { type, from, nick, ts, listingId, title, description, price, lat, lon } as AnyMsg
  }

  if (type === 'market-bid') {
    const { to, listingId, bidId, amount, note } = obj as any
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null
    if (note !== undefined && (typeof note !== 'string' || note.length > 500)) return null
    return { type, from, nick, ts, to, listingId, bidId, amount, ...(note !== undefined ? { note } : {}) } as AnyMsg
  }

  if (type === 'market-bid-decision') {
    const { to, listingId, bidId, decision } = obj as any
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (decision !== 'accepted' && decision !== 'rejected') return null
    return { type, from, nick, ts, to, listingId, bidId, decision } as AnyMsg
  }

  if (type === 'market-work-done') {
    const { to, listingId, bidId, note } = obj as any
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (note !== undefined && (typeof note !== 'string' || note.length > 500)) return null
    return { type, from, nick, ts, to, listingId, bidId, ...(note !== undefined ? { note } : {}) } as AnyMsg
  }

  if (type === 'token-mint-request') {
    const { to, requestId, requesterPubKey, nonce, tokenIndex } = obj as any
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof requestId !== 'string' || requestId.length < 1) return null
    if (typeof requesterPubKey !== 'string' || !isBase64(requesterPubKey)) return null
    if (typeof nonce !== 'string' || !isBase64(nonce)) return null
    if (typeof tokenIndex !== 'number' || !Number.isInteger(tokenIndex) || tokenIndex < 1 || tokenIndex > TOKEN_SELF_MINT_MAX) return null
    return { type, from, nick, ts, to, requestId, requesterPubKey, nonce, tokenIndex } as AnyMsg
  }

  if (type === 'token-mint-approval') {
    const { to, requestId, requesterPubKey, tokenIndex, approved, approverPubKey, signature, reason } = obj as any
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof requestId !== 'string' || requestId.length < 1) return null
    if (typeof requesterPubKey !== 'string' || !isBase64(requesterPubKey)) return null
    if (typeof tokenIndex !== 'number' || !Number.isInteger(tokenIndex) || tokenIndex < 1 || tokenIndex > TOKEN_SELF_MINT_MAX) return null
    if (typeof approved !== 'boolean') return null
    if (typeof approverPubKey !== 'string' || !isBase64(approverPubKey)) return null
    if (approved) {
      if (typeof signature !== 'string' || !isBase64(signature)) return null
      return { type, from, nick, ts, to, requestId, requesterPubKey, tokenIndex, approved, approverPubKey, signature } as AnyMsg
    }
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 300)) return null
    return { type, from, nick, ts, to, requestId, requesterPubKey, tokenIndex, approved, approverPubKey, ...(reason !== undefined ? { reason } : {}) } as AnyMsg
  }

  if (type === 'token-transfer') {
    const { to, txId, listingId, bidId, amount, fromPubKey, signature } = obj as any
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof txId !== 'string' || txId.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null
    if (typeof fromPubKey !== 'string' || !isBase64(fromPubKey)) return null
    if (typeof signature !== 'string' || !isBase64(signature)) return null
    return { type, from, nick, ts, to, txId, listingId, bidId, amount, fromPubKey, signature } as AnyMsg
  }

  if (type === 'chat') {
    const enc = validateEncryptedPayload(obj.enc)
    const encPeers = validateEncryptedPeerMap(obj.encPeers)
    if (typeof obj.text === 'string' && (obj.text as string).length > 0 && obj.enc === undefined && obj.encPeers === undefined) {
      return { type, from, nick, ts, text: obj.text } as AnyMsg
    }
    if (enc && obj.text === undefined && obj.encPeers === undefined) return { type, from, nick, ts, enc } as AnyMsg
    if (encPeers && obj.text === undefined && obj.enc === undefined) return { type, from, nick, ts, encPeers } as AnyMsg
    return null
  }

  if (type === 'dm') {
    const { id, to, text } = obj as any
    const enc = validateEncryptedPayload(obj.enc)
    if (typeof id !== 'string' || id.length < 1) return null
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof text === 'string' && text.length > 0 && obj.enc === undefined) return { type, from, nick, ts, id, to, text } as AnyMsg
    if (enc && obj.text === undefined) return { type, from, nick, ts, id, to, enc } as AnyMsg
    return null
  }

  if (type === 'file') {
    const { id, to, name, mime, dataB64 } = obj as any
    const enc = validateEncryptedPayload(obj.enc)
    if (typeof id !== 'string' || id.length < 1) return null
    if (typeof to !== 'string' || to.length < 1) return null
    if (enc && obj.name === undefined && obj.mime === undefined && obj.dataB64 === undefined) {
      return { type, from, nick, ts, id, to, enc } as AnyMsg
    }
    if (typeof name !== 'string' || name.length < 1) return null
    if (typeof mime !== 'string' || mime.length < 1) return null
    if (typeof dataB64 !== 'string' || !isBase64(dataB64)) return null
    if (decodedB64ByteLength(dataB64) > MAX_FILE_BYTES) return null
    return { type, from, nick, ts, id, to, name, mime, dataB64 } as AnyMsg
  }

  if (type === 'typing') {
    if (typeof obj.to !== 'string' || (obj.to as string).length < 1) return null
    if (typeof obj.isTyping !== 'boolean') return null
    return { type, from, nick, ts, to: obj.to, isTyping: obj.isTyping } as AnyMsg
  }

  if (type === 'receipt') {
    if (typeof obj.to !== 'string' || (obj.to as string).length < 1) return null
    if (typeof obj.msgId !== 'string' || (obj.msgId as string).length < 1) return null
    if (obj.status !== 'delivered' && obj.status !== 'read') return null
    return { type, from, nick, ts, to: obj.to, msgId: obj.msgId, status: obj.status } as AnyMsg
  }

  if (type === 'signal') {
    const { to, callType, signalType, data } = obj as any
    if (typeof to !== 'string' || to.length < 1) return null
    if (callType !== 'audio' && callType !== 'video') return null
    if (signalType !== 'offer' && signalType !== 'answer' && signalType !== 'ice' && signalType !== 'hangup') return null
    return { type, from, nick, ts, to, callType, signalType, ...(data !== undefined ? { data } : {}) } as AnyMsg
  }

  // location type
  const enc = validateEncryptedPayload(obj.enc)
  const encPeers = validateEncryptedPeerMap(obj.encPeers)
  if (enc && obj.lat === undefined && obj.lon === undefined && obj.accuracy === undefined) {
    return { type: 'location', from, nick, ts, enc } as AnyMsg
  }
  if (encPeers && obj.lat === undefined && obj.lon === undefined && obj.accuracy === undefined && obj.enc === undefined) {
    return { type: 'location', from, nick, ts, encPeers } as AnyMsg
  }
  if (obj.enc !== undefined || obj.encPeers !== undefined) return null

  const lat = obj.lat
  const lon = obj.lon
  const accuracy = obj.accuracy
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) return null
  if (accuracy !== undefined && (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || (accuracy as number) < 0)) return null
  return { type: 'location', from, nick, ts, lat, lon, accuracy } as AnyMsg
}

export function peerIdFromTarget(target: string): string | null {
  if (!target.startsWith('/')) return target
  try {
    const parts = target.split('/p2p/')
    if (parts.length >= 2) return parts[parts.length - 1]
  } catch { /* ignore */ }
  return null
}

export function formatPeerShort(id: string): string {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id
}
