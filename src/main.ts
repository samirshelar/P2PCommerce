/**
 * Browser entry point — bootstraps the P2P chat application.
 *
 * Replaces the WebSocket bridge with direct libp2p calls.
 * Initializes: IndexedDB storage, crypto keys, browser libp2p node, then UI.
 */

import { initStorage, getPeerId, savePeerId, getNick, saveNick, getE2eKeys, saveE2eKeys, getTokenKeys, saveTokenKeys, getAppState, saveAppState, getInbox, saveInbox, clearInbox as storageClearInbox } from './storage'
import {
  generateX25519KeyPair, generateEd25519KeyPair,
  deserializeX25519KeyPair, deserializeEd25519KeyPair,
  deriveSharedKey, encryptEnvelope, decryptEnvelope,
  importX25519PublicKeyFromB64, importEd25519PublicKeyFromB64,
  signData, verifySignature, sha256,
  randomBytes, randomUUID, uint8ToBase64, base64ToUint8,
  type X25519KeyPair, type Ed25519KeyPair, type EncryptedPayload
} from './crypto'
import {
  createBrowserNode, publishToTopic, sendDirectMessage,
  dialPeer, getConnectedPeers, getMultiaddrs,
  onDM, onPubsubMessage, onPeerConnect, onPeerDisconnect,
  createEd25519PeerId, exportToProtobuf
} from './node'
import { validateMsg, isRecord, isBase64, decodedB64ByteLength, peerIdFromTarget, formatPeerShort } from './validate'
import {
  type AnyMsg, type InboxItem, type EncryptedPeerMap,
  type MarketListing, type MarketBid, type PendingMintRequest, type OutgoingMintRequest,
  type PersistedAppState,
  GOSSIPSUB_TOPIC, INBOX_MAX, TOKEN_SELF_MINT_MAX, APP_STATE_VERSION,
  E2E_HANDSHAKE_MIN_INTERVAL_MS,
} from './types'

// Import the UI module — registers window.__on* callbacks synchronously
import './app'

// ── State ──

let selfId = ''
let nick = ''
let topic = GOSSIPSUB_TOPIC

let e2eKeys: X25519KeyPair
let tokenKeys: Ed25519KeyPair
let selfPublicKeyFingerprint = ''

const inbox: InboxItem[] = []
const peerNicks = new Map<string, string>()
const peerPublicKeyB64ByPeer = new Map<string, string>()
const peerSharedKeys = new Map<string, Uint8Array>()
const handshakeSentAt = new Map<string, number>()
const decryptWarnAt = new Map<string, number>()
const peerTokenPubKeys = new Map<string, string>()
const seenTokenTransfers = new Set<string>()

const listings = new Map<string, MarketListing>()
const bids = new Map<string, MarketBid>()
const incomingMintRequests = new Map<string, PendingMintRequest>()
let outgoingMintRequest: OutgoingMintRequest | null = null
let walletBalance = 0
let mintedSelf = 0

let persistTimer: ReturnType<typeof setTimeout> | null = null
let persistDirty = false

// ── Persistence helpers ──

function snapshotPersistedState(): PersistedAppState {
  return {
    version: APP_STATE_VERSION,
    peerId: selfId,
    walletBalance,
    mintedSelf,
    peerTokenPubKeys: Object.fromEntries(peerTokenPubKeys),
    seenTokenTransfers: Array.from(seenTokenTransfers),
    listings: Array.from(listings.values()),
    bids: Array.from(bids.values()),
    incomingMintRequests: Array.from(incomingMintRequests.values()),
    outgoingMintRequest,
  }
}

function schedulePersistedState() {
  persistDirty = true
  if (persistTimer) return
  persistTimer = setTimeout(async () => {
    persistTimer = null
    if (!persistDirty) return
    persistDirty = false
    try {
      await saveAppState(snapshotPersistedState())
      await saveInbox(inbox)
    } catch (err) {
      console.warn('[persist] save failed:', err)
    }
  }, 300)
}

// ── Crypto helpers ──

async function registerPeerPublicKey(peerId: string, pubKeyB64: string): Promise<boolean> {
  const remoteRaw = importX25519PublicKeyFromB64(pubKeyB64)
  if (!remoteRaw) return false
  const prev = peerPublicKeyB64ByPeer.get(peerId)
  const hadShared = peerSharedKeys.has(peerId)
  peerPublicKeyB64ByPeer.set(peerId, pubKeyB64)
  const shared = await deriveSharedKey(e2eKeys.privateKey, remoteRaw, selfId, peerId)
  peerSharedKeys.set(peerId, shared)
  return prev !== pubKeyB64 || !hadShared
}

async function encryptPeerPayload(peerId: string, payload: unknown): Promise<EncryptedPayload> {
  const key = peerSharedKeys.get(peerId)
  if (!key) throw new Error(`Secure handshake not ready with ${formatPeerShort(peerId)}`)
  return await encryptEnvelope(key, payload)
}

async function encryptForConnectedPeers(payload: unknown): Promise<EncryptedPeerMap | null> {
  const peers = getConnectedPeers().filter(p => p !== selfId)
  if (!peers.length) return null
  const out: EncryptedPeerMap = {}
  for (const peer of peers) {
    const key = peerSharedKeys.get(peer)
    if (!key) continue
    out[peer] = await encryptEnvelope(key, payload)
  }
  return Object.keys(out).length ? out : null
}

async function decryptPeerPayload(peerId: string, payload: EncryptedPayload): Promise<unknown | null> {
  const key = peerSharedKeys.get(peerId)
  if (!key) return null
  try { return await decryptEnvelope(key, payload) } catch { return null }
}

function bindPeerTokenPubKey(peerId: string, pubKeyB64: string): boolean {
  if (!importEd25519PublicKeyFromB64(pubKeyB64)) return false
  const existing = peerTokenPubKeys.get(peerId)
  if (existing && existing !== pubKeyB64) return false
  peerTokenPubKeys.set(peerId, pubKeyB64)
  return true
}

function mintPayloadString(requesterPeer: string, requesterPubKey: string, requestId: string, nonce: string, tokenIndex: number) {
  return `mint|${requesterPeer}|${requesterPubKey}|${requestId}|${nonce}|${tokenIndex}`
}

function transferPayloadString(fromPeer: string, toPeer: string, txId: string, listingId: string, bidId: string, amount: number, fromPubKey: string) {
  return `transfer|${fromPeer}|${toPeer}|${txId}|${listingId}|${bidId}|${amount}|${fromPubKey}`
}

function signTokenPayload(payload: string): string {
  return signData(tokenKeys.privateKey, new TextEncoder().encode(payload))
}

function verifyTokenPayload(pubKeyB64: string, payload: string, signatureB64: string): boolean {
  const key = importEd25519PublicKeyFromB64(pubKeyB64)
  if (!key) return false
  if (!isBase64(signatureB64)) return false
  return verifySignature(key, signatureB64, new TextEncoder().encode(payload))
}

// ── Inbox helpers ──

function makeInboxItem(item: Omit<InboxItem, 'id'>): InboxItem {
  return { id: randomUUID(), ...item }
}

function pushInboxItem(item: Omit<InboxItem, 'id'>): InboxItem {
  const full = makeInboxItem(item)
  inbox.push(full)
  if (inbox.length > INBOX_MAX) inbox.splice(0, inbox.length - INBOX_MAX)
  schedulePersistedState()
  // Notify the UI
  if ((window as any).__onInboxItem) (window as any).__onInboxItem(full)
  return full
}

function pushSystem(text: string) {
  pushInboxItem({ ts: Date.now(), kind: 'system', direction: 'system', from: selfId, nick, text })
}

function noteDecryptFailure(kind: string, fromPeer: string) {
  const key = `${kind}:${fromPeer}`
  const now = Date.now()
  const last = decryptWarnAt.get(key) ?? 0
  if (now - last < 5000) return
  decryptWarnAt.set(key, now)
  pushSystem(`Could not decrypt ${kind} from ${formatPeerShort(fromPeer)}. Key exchange may be needed.`)
}

// ── Messaging ──

async function sendKeyExchange(target: string, force = false) {
  const targetPeer = peerIdFromTarget(target)
  if (!targetPeer) throw new Error('Target must include peer ID')
  const now = Date.now()
  const last = handshakeSentAt.get(targetPeer) ?? 0
  if (!force && now - last < E2E_HANDSHAKE_MIN_INTERVAL_MS) return
  handshakeSentAt.set(targetPeer, now)

  const msg = validateMsg({
    type: 'keyx', from: selfId, to: targetPeer, nick, ts: now,
    pubKey: e2eKeys.publicKeyB64,
  })
  if (!msg || msg.type !== 'keyx') throw new Error('Invalid key exchange')
  await sendDirectMessage(target, msg)
}

async function ensurePeerHandshake(target: string, targetPeer: string) {
  if (peerSharedKeys.has(targetPeer)) return
  await sendKeyExchange(target, true).catch(() => {})
  throw new Error(`Secure handshake with ${formatPeerShort(targetPeer)} is not ready. Retry in a moment.`)
}

function trackPeerNick(peerId: string, peerNick: string) {
  if (!peerId || !peerNick || peerId === selfId) return
  const prev = peerNicks.get(peerId)
  if (prev !== peerNick) {
    peerNicks.set(peerId, peerNick)
    if ((window as any).__onPeerNicksUpdated) (window as any).__onPeerNicksUpdated(Object.fromEntries(peerNicks))
  }
}

function countSecureConnectedPeers(): number {
  let count = 0
  for (const peer of getConnectedPeers()) {
    if (peerSharedKeys.has(peer)) count++
  }
  return count
}

function getE2eState() {
  return {
    enabled: true, mode: 'public-key', fingerprint: selfPublicKeyFingerprint,
    securePeers: countSecureConnectedPeers(), connectedPeers: getConnectedPeers().length,
  }
}

function getWalletState() {
  return {
    balance: walletBalance, mintedSelf, maxSelfMint: TOKEN_SELF_MINT_MAX,
    pendingMintRequest: outgoingMintRequest != null, tokenPubKey: tokenKeys.publicKeyB64,
  }
}

function getMarketState() {
  return {
    listings: Array.from(listings.values()).sort((a, b) => b.ts - a.ts),
    bids: Array.from(bids.values()).sort((a, b) => b.ts - a.ts),
    pendingMintRequests: Array.from(incomingMintRequests.values()).sort((a, b) => b.ts - a.ts),
  }
}

function updateOutboundMessageStatus(msgId: string, status: 'delivered' | 'read', fromPeer: string): InboxItem | null {
  const statusRank = { sent: 0, delivered: 1, read: 2 } as Record<string, number>
  for (let i = inbox.length - 1; i >= 0; i--) {
    const item = inbox[i]
    if (item.direction !== 'out' || item.msgId !== msgId) continue
    if (item.kind !== 'dm' && item.kind !== 'file') continue
    if (item.to != null && !item.to.startsWith('/') && item.to !== fromPeer) continue
    const current = item.status ?? 'sent'
    if (statusRank[status] <= statusRank[current]) return item
    item.status = status
    schedulePersistedState()
    if ((window as any).__onInboxUpdate) (window as any).__onInboxUpdate(item)
    return item
  }
  return null
}

function upsertListing(msg: any) {
  const prev = listings.get(msg.listingId)
  listings.set(msg.listingId, {
    listingId: msg.listingId, owner: msg.from, ownerNick: msg.nick,
    title: msg.title, description: msg.description, price: msg.price,
    lat: msg.lat, lon: msg.lon, ts: msg.ts,
    status: prev?.status ?? 'open',
    ...(prev?.acceptedBidId ? { acceptedBidId: prev.acceptedBidId } : {}),
    ...(prev?.workerId ? { workerId: prev.workerId } : {}),
    ...(prev?.workerNick ? { workerNick: prev.workerNick } : {}),
  })
}

function rejectOtherPendingBids(listingId: string, exceptBidId: string) {
  for (const bid of bids.values()) {
    if (bid.listingId === listingId && bid.bidId !== exceptBidId && bid.status === 'pending') bid.status = 'rejected'
  }
}

// ── Public API exposed to UI (window.__p2p) ──

function publishStateToUI() {
  if ((window as any).__onStateUpdate) {
    (window as any).__onStateUpdate({
      selfId, nick, topic,
      peers: getConnectedPeers(),
      inbox: [...inbox],
      multiaddrs: getMultiaddrs(),
      peerNicks: Object.fromEntries(peerNicks),
      e2e: getE2eState(),
      wallet: getWalletState(),
      market: getMarketState(),
    })
  }
}

function publishPeers() {
  if ((window as any).__onPeersUpdated) (window as any).__onPeersUpdated(getConnectedPeers())
  publishStateToUI()
}

function publishE2eState() {
  if ((window as any).__onE2eUpdated) (window as any).__onE2eUpdated(getE2eState())
}

function publishWallet() {
  schedulePersistedState()
  if ((window as any).__onWalletUpdated) (window as any).__onWalletUpdated(getWalletState())
}

function publishMarket() {
  schedulePersistedState()
  if ((window as any).__onMarketUpdated) (window as any).__onMarketUpdated(getMarketState())
}

// ── Command handlers (replaces WebSocket cmd dispatch) ──

const commands: Record<string, (args: any) => Promise<void>> = {
  async 'set-nick'(args) {
    const n = args.nick
    if (typeof n !== 'string' || n.trim().length < 1) throw new Error('Invalid nick')
    nick = n.trim()
    await saveNick(nick)
    publishStateToUI()
    pushSystem(`Nick changed to ${nick}`)
  },

  async 'send-chat'(args) {
    const text = args.text
    if (typeof text !== 'string' || text.trim().length < 1) throw new Error('Message is empty')
    const connectedPeers = getConnectedPeers().filter(p => p !== selfId)
    const encPeers = await encryptForConnectedPeers({ text })
    for (const peer of connectedPeers) {
      if (!peerSharedKeys.has(peer)) sendKeyExchange(peer, true).catch(() => {})
    }
    if (connectedPeers.length > 0 && !encPeers) throw new Error('Secure handshakes not ready')
    const msg = validateMsg({
      type: 'chat', from: selfId, nick, ts: Date.now(),
      ...(encPeers ? { encPeers } : { text }),
    })
    if (!msg || msg.type !== 'chat') throw new Error('Invalid message')
    await publishToTopic(topic, msg)
    pushInboxItem({ ts: (msg as any).ts, kind: 'chat', direction: 'out', from: selfId, nick, text })
  },

  async 'send-dm'(args) {
    const { target, text } = args
    if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
    if (typeof text !== 'string' || text.trim().length < 1) throw new Error('Message is empty')
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Invalid target')
    await ensurePeerHandshake(target, targetPeer)
    const enc = await encryptPeerPayload(targetPeer, { text })
    const msg = validateMsg({
      type: 'dm', from: selfId, id: randomUUID(), to: targetPeer, nick, ts: Date.now(), enc,
    })
    if (!msg || msg.type !== 'dm') throw new Error('Invalid DM')
    await sendDirectMessage(target, msg)
    pushInboxItem({ ts: (msg as any).ts, kind: 'dm', direction: 'out', from: selfId, to: targetPeer, msgId: (msg as any).id, status: 'sent', nick, text })
  },

  async 'send-file'(args) {
    const { target, name, mime, dataB64 } = args
    if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Invalid target')
    await ensurePeerHandshake(target, targetPeer)
    const enc = await encryptPeerPayload(targetPeer, { name, mime, dataB64 })
    const msg = validateMsg({
      type: 'file', from: selfId, id: randomUUID(), to: targetPeer, nick, ts: Date.now(), enc,
    })
    if (!msg || msg.type !== 'file') throw new Error('Invalid file')
    await sendDirectMessage(target, msg)
    pushInboxItem({ ts: (msg as any).ts, kind: 'file', direction: 'out', from: selfId, to: targetPeer, msgId: (msg as any).id, status: 'sent', nick, fileName: name, mime, size: decodedB64ByteLength(dataB64) })
  },

  async 'share-location'(args) {
    const lat = Number(args.lat)
    const lon = Number(args.lon)
    const accuracy = args.accuracy != null ? Number(args.accuracy) : undefined
    const locationPayload = { lat, lon, ...(accuracy != null && Number.isFinite(accuracy) ? { accuracy } : {}) }
    const connectedPeers = getConnectedPeers().filter(p => p !== selfId)
    const encPeers = await encryptForConnectedPeers(locationPayload)
    for (const peer of connectedPeers) {
      if (!peerSharedKeys.has(peer)) sendKeyExchange(peer, true).catch(() => {})
    }
    if (connectedPeers.length > 0 && !encPeers) throw new Error('Secure handshakes not ready')
    const msg = validateMsg({
      type: 'location', from: selfId, nick, ts: Date.now(),
      ...(encPeers ? { encPeers } : { lat, lon, ...(accuracy != null && Number.isFinite(accuracy) ? { accuracy } : {}) }),
    })
    if (!msg || msg.type !== 'location') throw new Error('Invalid location')
    await publishToTopic(topic, msg)
    pushInboxItem({ ts: (msg as any).ts, kind: 'location', direction: 'out', from: selfId, nick, lat, lon, ...(accuracy != null ? { accuracy } : {}) })
  },

  async 'dial'(args) {
    const target = args.target
    if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
    await dialPeer(target)
    publishPeers()
    pushSystem(`Dialed ${target}`)
  },

  async 'typing'(args) {
    const { target, isTyping } = args
    if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Invalid target')
    const msg = validateMsg({ type: 'typing', from: selfId, to: targetPeer, nick, ts: Date.now(), isTyping })
    if (!msg) throw new Error('Invalid typing')
    await sendDirectMessage(target, msg)
  },

  async 'mark-read'(args) {
    const { target, msgIds } = args
    if (typeof target !== 'string' || !Array.isArray(msgIds)) throw new Error('Invalid')
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Invalid target')
    for (const id of msgIds) {
      if (typeof id !== 'string' || id.length < 1) continue
      const msg = validateMsg({ type: 'receipt', from: selfId, to: targetPeer, nick, ts: Date.now(), msgId: id, status: 'read' })
      if (msg) await sendDirectMessage(target, msg).catch(() => {})
    }
  },

  async 'call-signal'(args) {
    const { target, callType, signalType, data } = args
    if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Invalid target')
    const msg = validateMsg({
      type: 'signal', from: selfId, to: targetPeer, nick, ts: Date.now(),
      callType, signalType, ...(data !== undefined ? { data } : {}),
    })
    if (!msg) throw new Error('Invalid signal')
    await sendDirectMessage(target, msg)
  },

  async 'clear-inbox'() {
    inbox.splice(0, inbox.length)
    await storageClearInbox()
    if ((window as any).__onInboxCleared) (window as any).__onInboxCleared()
  },

  async 'create-listing'(args) {
    const { title, description, price, lat, lon } = args
    const msg = validateMsg({
      type: 'market-listing', from: selfId, nick, ts: Date.now(),
      listingId: randomUUID(), title: String(title).trim(), description: String(description ?? '').trim(),
      price: Number(price), lat: Number(lat), lon: Number(lon),
    })
    if (!msg || msg.type !== 'market-listing') throw new Error('Invalid listing')
    await publishToTopic(topic, msg)
    upsertListing(msg)
    publishMarket()
    pushSystem(`Listing published: "${(msg as any).title}" for ${(msg as any).price} tokens`)
  },

  async 'place-bid'(args) {
    const { listingId, amount, note } = args
    const listing = listings.get(listingId)
    if (!listing) throw new Error('Listing not found')
    if (listing.owner === selfId) throw new Error('Cannot bid on own listing')
    if (listing.status !== 'open') throw new Error('Not open')
    const msg = validateMsg({
      type: 'market-bid', from: selfId, nick, ts: Date.now(),
      to: listing.owner, listingId, bidId: randomUUID(), amount: Number(amount),
      ...(note && String(note).trim() ? { note: String(note).trim() } : {}),
    })
    if (!msg || msg.type !== 'market-bid') throw new Error('Invalid bid')
    await sendDirectMessage(listing.owner, msg)
    bids.set((msg as any).bidId, {
      bidId: (msg as any).bidId, listingId, amount: (msg as any).amount,
      ...((msg as any).note ? { note: (msg as any).note } : {}),
      bidder: selfId, bidderNick: nick, owner: listing.owner, ts: (msg as any).ts, status: 'pending',
    })
    publishMarket()
    pushSystem(`Bid placed on "${listing.title}"`)
  },

  async 'decide-bid'(args) {
    const { listingId, bidId, decision } = args
    const listing = listings.get(listingId)
    if (!listing || listing.owner !== selfId) throw new Error('Not owner')
    const bid = bids.get(bidId)
    if (!bid || bid.listingId !== listingId || bid.status !== 'pending') throw new Error('Bid not pending')
    const msg = validateMsg({
      type: 'market-bid-decision', from: selfId, nick, ts: Date.now(),
      to: bid.bidder, listingId, bidId, decision,
    })
    if (!msg) throw new Error('Invalid')
    await sendDirectMessage(bid.bidder, msg)
    bid.status = decision === 'accepted' ? 'accepted' : 'rejected'
    if (decision === 'accepted') {
      rejectOtherPendingBids(listingId, bidId)
      listing.status = 'assigned'
      listing.acceptedBidId = bidId
      listing.workerId = bid.bidder
      listing.workerNick = bid.bidderNick
    }
    publishMarket()
    pushSystem(`Bid ${decision} for "${listing.title}"`)
  },

  async 'mark-work-done'(args) {
    const { listingId, bidId, note } = args
    const listing = listings.get(listingId)
    if (!listing || listing.workerId !== selfId || listing.acceptedBidId !== bidId) throw new Error('Not worker')
    const msg = validateMsg({
      type: 'market-work-done', from: selfId, nick, ts: Date.now(),
      to: listing.owner, listingId, bidId,
      ...(note && String(note).trim() ? { note: String(note).trim() } : {}),
    })
    if (!msg) throw new Error('Invalid')
    await sendDirectMessage(listing.owner, msg)
    listing.status = 'work-done'
    publishMarket()
    pushSystem(`Marked work done for "${listing.title}"`)
  },

  async 'release-payment'(args) {
    const { listingId, bidId, amount: rawAmount } = args
    const amount = Number(rawAmount)
    const listing = listings.get(listingId)
    if (!listing || listing.owner !== selfId) throw new Error('Not owner')
    if (listing.acceptedBidId !== bidId || !listing.workerId) throw new Error('No worker')
    if (listing.status !== 'work-done') throw new Error('Work not done')
    if (walletBalance < amount) throw new Error('Insufficient balance')
    const txId = randomUUID()
    const payload = transferPayloadString(selfId, listing.workerId, txId, listingId, bidId, amount, tokenKeys.publicKeyB64)
    const signature = signTokenPayload(payload)
    const msg = validateMsg({
      type: 'token-transfer', from: selfId, nick, ts: Date.now(),
      to: listing.workerId, txId, listingId, bidId, amount,
      fromPubKey: tokenKeys.publicKeyB64, signature,
    })
    if (!msg) throw new Error('Invalid transfer')
    await sendDirectMessage(listing.workerId, msg)
    walletBalance -= amount
    listing.status = 'paid'
    publishWallet()
    publishMarket()
    pushSystem(`Released ${amount} token(s) for "${listing.title}"`)
  },

  async 'request-mint'(args) {
    const { target } = args
    const approver = peerIdFromTarget(target)
    if (!approver || approver === selfId) throw new Error('Invalid approver')
    if (outgoingMintRequest) throw new Error('Already pending')
    if (mintedSelf >= TOKEN_SELF_MINT_MAX) throw new Error('Limit reached')
    const tokenIndex = mintedSelf + 1
    const requestId = randomUUID()
    const nonce = uint8ToBase64(randomBytes(24))
    const msg = validateMsg({
      type: 'token-mint-request', from: selfId, nick, ts: Date.now(),
      to: approver, requestId, requesterPubKey: tokenKeys.publicKeyB64, nonce, tokenIndex,
    })
    if (!msg) throw new Error('Invalid mint request')
    await sendDirectMessage(target, msg)
    outgoingMintRequest = { requestId, approver, requesterPubKey: tokenKeys.publicKeyB64, nonce, tokenIndex }
    publishWallet()
    pushSystem(`Mint request sent to ${formatPeerShort(approver)}`)
  },

  async 'respond-mint-request'(args) {
    const { requestId, requester, approve } = args
    const pending = incomingMintRequests.get(requestId)
    if (!pending || pending.requester !== requester) throw new Error('Not found')
    if (!bindPeerTokenPubKey(pending.requester, pending.requesterPubKey)) {
      incomingMintRequests.delete(requestId)
      publishMarket()
      throw new Error('Key mismatch')
    }
    const approval: any = {
      type: 'token-mint-approval', from: selfId, nick, ts: Date.now(),
      to: pending.requester, requestId: pending.requestId,
      requesterPubKey: pending.requesterPubKey, tokenIndex: pending.tokenIndex,
      approved: approve, approverPubKey: tokenKeys.publicKeyB64,
    }
    if (approve) {
      const payload = mintPayloadString(pending.requester, pending.requesterPubKey, pending.requestId, pending.nonce, pending.tokenIndex)
      approval.signature = signTokenPayload(payload)
    } else {
      approval.reason = 'Rejected by peer'
    }
    const msg = validateMsg(approval)
    if (!msg) throw new Error('Invalid approval')
    await sendDirectMessage(pending.requester, msg)
    incomingMintRequests.delete(requestId)
    publishMarket()
    pushSystem(`${approve ? 'Approved' : 'Rejected'} mint request`)
  },

  async 'regenerate-peer-id'() {
    const newPeerId = await createEd25519PeerId()
    const protobuf = exportToProtobuf(newPeerId)
    await savePeerId(new Uint8Array(protobuf))
    pushSystem(`Peer ID regenerated. Reloading...`)
    setTimeout(() => window.location.reload(), 500)
  },

  async 'get-state'() {
    publishStateToUI()
  },
}

// Expose sendCmd for the UI
;(window as any).__sendCmd = async (cmd: string, payload: any = {}) => {
  const handler = commands[cmd]
  if (!handler) {
    console.warn('[main] unknown command:', cmd)
    return
  }
  try {
    await handler(payload)
  } catch (err: any) {
    console.error(`[main] command ${cmd} failed:`, err)
    if ((window as any).__onError) (window as any).__onError(err?.message ?? String(err))
  }
}

// ── DM handler ──

async function handleIncomingDM(parsed: any, remotePeerId: string) {
  const valid = validateMsg(parsed)
  if (!valid) return
  const remote = remotePeerId || valid.from
  trackPeerNick(remote, valid.nick)

  // Check 'to' field
  if ('to' in valid && (valid as any).to !== selfId) return

  if (valid.type === 'keyx') {
    const changed = await registerPeerPublicKey(remote, (valid as any).pubKey)
    if (changed) publishE2eState()
    sendKeyExchange(remote).catch(() => {})
    return
  }

  if (valid.type === 'market-bid') {
    const m = valid as any
    const listing = listings.get(m.listingId)
    if (!listing || listing.owner !== selfId || listing.status !== 'open') return
    bids.set(m.bidId, { bidId: m.bidId, listingId: m.listingId, amount: m.amount, ...(m.note ? { note: m.note } : {}), bidder: remote, bidderNick: valid.nick, owner: selfId, ts: valid.ts, status: 'pending' })
    publishMarket()
    pushSystem(`New bid on "${listing.title}" from ${valid.nick}`)
    return
  }

  if (valid.type === 'market-bid-decision') {
    const m = valid as any
    const bid = bids.get(m.bidId)
    if (!bid || bid.listingId !== m.listingId || bid.bidder !== selfId) return
    bid.status = m.decision === 'accepted' ? 'accepted' : 'rejected'
    const listing = listings.get(m.listingId)
    if (listing && m.decision === 'accepted') {
      listing.status = 'assigned'
      listing.acceptedBidId = m.bidId
      listing.workerId = selfId
      listing.workerNick = nick
      rejectOtherPendingBids(m.listingId, m.bidId)
    }
    publishMarket()
    pushSystem(`Your bid was ${m.decision}`)
    return
  }

  if (valid.type === 'market-work-done') {
    const m = valid as any
    const listing = listings.get(m.listingId)
    if (!listing || listing.owner !== selfId || listing.acceptedBidId !== m.bidId || listing.workerId !== remote) return
    listing.status = 'work-done'
    publishMarket()
    pushSystem(`Work done by ${valid.nick} for "${listing.title}"`)
    return
  }

  if (valid.type === 'token-mint-request') {
    const m = valid as any
    if (!bindPeerTokenPubKey(remote, m.requesterPubKey)) return
    incomingMintRequests.set(m.requestId, {
      requestId: m.requestId, requester: remote, requesterNick: valid.nick,
      requesterPubKey: m.requesterPubKey, nonce: m.nonce, tokenIndex: m.tokenIndex, ts: valid.ts,
    })
    publishMarket()
    return
  }

  if (valid.type === 'token-mint-approval') {
    const m = valid as any
    if (!outgoingMintRequest || outgoingMintRequest.requestId !== m.requestId || outgoingMintRequest.approver !== remote) return
    if (m.requesterPubKey !== outgoingMintRequest.requesterPubKey || m.tokenIndex !== outgoingMintRequest.tokenIndex) return
    if (!bindPeerTokenPubKey(remote, m.approverPubKey)) { outgoingMintRequest = null; publishWallet(); return }
    if (m.approved) {
      const payload = mintPayloadString(selfId, outgoingMintRequest.requesterPubKey, outgoingMintRequest.requestId, outgoingMintRequest.nonce, outgoingMintRequest.tokenIndex)
      if (!verifyTokenPayload(m.approverPubKey, payload, m.signature)) { outgoingMintRequest = null; publishWallet(); return }
      if (mintedSelf < TOKEN_SELF_MINT_MAX && outgoingMintRequest.tokenIndex === mintedSelf + 1) { mintedSelf += 1; walletBalance += 1 }
      pushSystem(`Minted 1 token with approval from ${valid.nick}`)
    } else {
      pushSystem(`Mint rejected by ${valid.nick}`)
    }
    outgoingMintRequest = null
    publishWallet()
    return
  }

  if (valid.type === 'token-transfer') {
    const m = valid as any
    if (seenTokenTransfers.has(m.txId)) return
    if (!bindPeerTokenPubKey(remote, m.fromPubKey)) return
    const payload = transferPayloadString(remote, selfId, m.txId, m.listingId, m.bidId, m.amount, m.fromPubKey)
    if (!verifyTokenPayload(m.fromPubKey, payload, m.signature)) return
    seenTokenTransfers.add(m.txId)
    walletBalance += m.amount
    const listing = listings.get(m.listingId)
    if (listing && listing.acceptedBidId === m.bidId) listing.status = 'paid'
    publishWallet()
    publishMarket()
    pushSystem(`Received ${m.amount} token(s) from ${valid.nick}`)
    return
  }

  if (valid.type === 'dm') {
    const m = valid as any
    let text: string | null = null
    if (m.enc) {
      const dec = await decryptPeerPayload(remote, m.enc)
      if (!isRecord(dec) || typeof (dec as any).text !== 'string') { noteDecryptFailure('dm', remote); return }
      text = (dec as any).text
    } else if (typeof m.text === 'string') { text = m.text }
    if (!text) return
    pushInboxItem({ ts: valid.ts, kind: 'dm', direction: 'in', from: remote, to: selfId, msgId: m.id, nick: valid.nick, text })
    commands['mark-read']?.({ target: remote, msgIds: [m.id] }).catch(() => {})
    return
  }

  if (valid.type === 'file') {
    const m = valid as any
    let name: string | null = null, mime: string | null = null, dataB64: string | null = null
    if (m.enc) {
      const dec = await decryptPeerPayload(remote, m.enc)
      if (!isRecord(dec)) { noteDecryptFailure('file', remote); return }
      const d = dec as any
      if (typeof d.name !== 'string' || typeof d.mime !== 'string' || typeof d.dataB64 !== 'string') { noteDecryptFailure('file', remote); return }
      name = d.name; mime = d.mime; dataB64 = d.dataB64
    } else if (typeof m.name === 'string' && typeof m.mime === 'string' && typeof m.dataB64 === 'string') {
      name = m.name; mime = m.mime; dataB64 = m.dataB64
    }
    if (!name || !mime || !dataB64) return
    const fileId = randomUUID()
    pushInboxItem({ ts: valid.ts, kind: 'file', direction: 'in', from: remote, to: selfId, msgId: m.id, nick: valid.nick, fileName: name, mime, size: decodedB64ByteLength(dataB64), fileId })
    if ((window as any).__onFileReceived) (window as any).__onFileReceived({ fileId, from: remote, nick: valid.nick, ts: valid.ts, name, mime, dataB64 })
    commands['mark-read']?.({ target: remote, msgIds: [m.id] }).catch(() => {})
    return
  }

  if (valid.type === 'signal') {
    const m = valid as any
    if ((window as any).__onCallSignal) (window as any).__onCallSignal({ from: remote, nick: valid.nick, ts: valid.ts, callType: m.callType, signalType: m.signalType, data: m.data })
    return
  }

  if (valid.type === 'typing') {
    const m = valid as any
    if ((window as any).__onTyping) (window as any).__onTyping({ from: remote, nick: valid.nick, isTyping: m.isTyping, ts: valid.ts })
    return
  }

  if (valid.type === 'receipt') {
    const m = valid as any
    updateOutboundMessageStatus(m.msgId, m.status, remote)
    return
  }
}

// ── Pubsub handler ──

async function handlePubsubMessage(parsed: any) {
  const valid = validateMsg(parsed)
  if (!valid || valid.from === selfId) return
  trackPeerNick(valid.from, valid.nick)

  if (valid.type === 'chat') {
    const m = valid as any
    let text: string | null = null
    if (m.encPeers) {
      const recipientPayload = m.encPeers[selfId]
      if (!recipientPayload) return
      const dec = await decryptPeerPayload(valid.from, recipientPayload)
      if (!isRecord(dec) || typeof (dec as any).text !== 'string') { noteDecryptFailure('chat', valid.from); return }
      text = (dec as any).text
    } else if (m.enc) {
      const dec = await decryptPeerPayload(valid.from, m.enc)
      if (!isRecord(dec) || typeof (dec as any).text !== 'string') { noteDecryptFailure('chat', valid.from); return }
      text = (dec as any).text
    } else if (typeof m.text === 'string') { text = m.text }
    if (!text) return
    pushInboxItem({ ts: valid.ts, kind: 'chat', direction: 'in', from: valid.from, nick: valid.nick, text })
  }

  if (valid.type === 'location') {
    const m = valid as any
    let lat: number | null = null, lon: number | null = null, accuracy: number | undefined
    if (m.encPeers) {
      const p = m.encPeers[selfId]
      if (!p) return
      const dec = await decryptPeerPayload(valid.from, p)
      if (!isRecord(dec)) { noteDecryptFailure('location', valid.from); return }
      const d = dec as any
      if (typeof d.lat !== 'number' || typeof d.lon !== 'number') { noteDecryptFailure('location', valid.from); return }
      lat = d.lat; lon = d.lon; accuracy = d.accuracy
    } else if (m.enc) {
      const dec = await decryptPeerPayload(valid.from, m.enc)
      if (!isRecord(dec)) { noteDecryptFailure('location', valid.from); return }
      const d = dec as any
      if (typeof d.lat !== 'number' || typeof d.lon !== 'number') { noteDecryptFailure('location', valid.from); return }
      lat = d.lat; lon = d.lon; accuracy = d.accuracy
    } else if (typeof m.lat === 'number' && typeof m.lon === 'number') {
      lat = m.lat; lon = m.lon; accuracy = m.accuracy
    }
    if (lat == null || lon == null) return
    pushInboxItem({ ts: valid.ts, kind: 'location', direction: 'in', from: valid.from, nick: valid.nick, lat, lon, ...(accuracy != null ? { accuracy } : {}) })
  }

  if (valid.type === 'market-listing') {
    upsertListing(valid)
    publishMarket()
  }
}

// ── Bootstrap ──

async function bootstrap() {
  console.log('[main] initializing storage...')
  await initStorage()

  // Load or create peer ID
  let peerIdProtobuf = await getPeerId()

  // Load or create E2E keys
  const storedE2e = await getE2eKeys()
  if (storedE2e) {
    e2eKeys = deserializeX25519KeyPair({
      privateKeyB64: uint8ToBase64(storedE2e.privateKey),
      publicKeyB64: '', // placeholder — will be computed from private key
    })
    // Recompute SPKI-encoded publicKeyB64 from raw public key
    const X25519_SPKI = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00])
    const spki = new Uint8Array(X25519_SPKI.length + e2eKeys.publicKey.length)
    spki.set(X25519_SPKI, 0)
    spki.set(e2eKeys.publicKey, X25519_SPKI.length)
    e2eKeys.publicKeyB64 = uint8ToBase64(spki)
  } else {
    e2eKeys = generateX25519KeyPair()
    await saveE2eKeys({ privateKey: e2eKeys.privateKey, publicKey: e2eKeys.publicKey })
  }

  // Load or create token keys
  const storedToken = await getTokenKeys()
  if (storedToken) {
    tokenKeys = deserializeEd25519KeyPair({
      privateKeyB64: uint8ToBase64(storedToken.privateKey),
      publicKeyB64: '', // placeholder
    })
    const ED25519_SPKI = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00])
    const spki = new Uint8Array(ED25519_SPKI.length + tokenKeys.publicKey.length)
    spki.set(ED25519_SPKI, 0)
    spki.set(tokenKeys.publicKey, ED25519_SPKI.length)
    tokenKeys.publicKeyB64 = uint8ToBase64(spki)
  } else {
    tokenKeys = generateEd25519KeyPair()
    await saveTokenKeys({ privateKey: tokenKeys.privateKey, publicKey: tokenKeys.publicKey })
  }

  // Compute fingerprint
  const fpBytes = await sha256(base64ToUint8(e2eKeys.publicKeyB64))
  selfPublicKeyFingerprint = Array.from(fpBytes.slice(0, 6)).map(b => b.toString(16).padStart(2, '0')).join('')

  // Load persisted app state
  const persisted = await getAppState()
  if (persisted) {
    walletBalance = persisted.walletBalance ?? 0
    mintedSelf = persisted.mintedSelf ?? 0
    if (persisted.peerTokenPubKeys) {
      for (const [k, v] of Object.entries(persisted.peerTokenPubKeys)) peerTokenPubKeys.set(k, v)
    }
    if (persisted.seenTokenTransfers) {
      for (const t of persisted.seenTokenTransfers) seenTokenTransfers.add(t)
    }
    if (persisted.listings) {
      for (const l of persisted.listings) listings.set(l.listingId, l)
    }
    if (persisted.bids) {
      for (const b of persisted.bids) bids.set(b.bidId, b)
    }
    if (persisted.incomingMintRequests) {
      for (const r of persisted.incomingMintRequests) incomingMintRequests.set(r.requestId, r)
    }
    outgoingMintRequest = persisted.outgoingMintRequest ?? null
  }

  // Load inbox
  const storedInbox = await getInbox()
  inbox.push(...storedInbox)

  // Load nick
  const storedNick = await getNick()

  // Set up handlers before creating node
  onDM(handleIncomingDM)
  onPubsubMessage(handlePubsubMessage)
  onPeerConnect((id) => {
    console.log(`[main] peer connected: ${id}`)
    publishPeers()
    publishE2eState()
    sendKeyExchange(id).catch(() => {})
    pushSystem(`Connected: ${id}`)
  })
  onPeerDisconnect((id) => {
    console.log(`[main] peer disconnected: ${id}`)
    publishPeers()
    publishE2eState()
    pushSystem(`Disconnected: ${id}`)
  })

  // Discover relay address
  let relayAddr: string | undefined
  try {
    const resp = await fetch('/api/relay-info')
    if (resp.ok) {
      const info = await resp.json()
      // Find a WebSocket multiaddr
      const wsAddrs = (info.multiaddrs as string[]).filter(a => a.includes('/ws'))
      if (wsAddrs.length > 0) relayAddr = wsAddrs[0]
      topic = info.topic ?? GOSSIPSUB_TOPIC
    }
  } catch {
    console.log('[main] no relay-info API found, running standalone')
  }

  console.log('[main] creating browser libp2p node...')
  const result = await createBrowserNode({
    peerIdProtobuf: peerIdProtobuf ?? undefined,
    relayAddr,
    topic,
  })

  selfId = result.peerId

  // Save peer ID if new
  if (!peerIdProtobuf) {
    await savePeerId(result.peerIdProtobuf)
  }

  // Set nick
  nick = storedNick || `peer-${selfId.slice(-5)}`

  console.log(`[main] ready! PeerId: ${selfId}`)

  // Publish initial state to UI
  publishStateToUI()
}

// Run
bootstrap().catch(err => {
  console.error('[main] bootstrap failed:', err)
  document.body.innerHTML = `<div style="color:red;padding:20px;font-family:monospace;">
    <h2>Failed to start P2P node</h2>
    <pre>${String(err?.message ?? err)}</pre>
    <p>Check browser console for details.</p>
  </div>`
})
