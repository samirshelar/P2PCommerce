import { createLibp2p } from 'libp2p'
import { tcp } from '@libp2p/tcp'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { gossipsub } from '@libp2p/gossipsub'
import { bootstrap } from '@libp2p/bootstrap'
import { identify } from '@libp2p/identify'
import { peerIdFromString } from '@libp2p/peer-id'
import { multiaddr } from '@multiformats/multiaddr'
import { Uint8ArrayList } from 'uint8arraylist'
import { createEd25519PeerId, createFromProtobuf, exportToProtobuf } from '@libp2p/peer-id-factory'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject
} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'

type BaseMsg = {
  type:
    | 'chat'
    | 'location'
    | 'dm'
    | 'file'
    | 'signal'
    | 'typing'
    | 'receipt'
    | 'keyx'
    | 'market-listing'
    | 'market-bid'
    | 'market-bid-decision'
    | 'market-work-done'
    | 'token-mint-request'
    | 'token-mint-approval'
    | 'token-transfer'
  from: string
  nick: string
  ts: number
}

type EncryptedPayload = {
  v: 1
  alg: 'aes-256-gcm'
  iv: string
  ct: string
  tag: string
}

type EncryptedPeerMap = Record<string, EncryptedPayload>

type ChatMsg = BaseMsg & { type: 'chat'; text?: string; enc?: EncryptedPayload; encPeers?: EncryptedPeerMap }

type DmMsg = BaseMsg & { type: 'dm'; id: string; to: string; text?: string; enc?: EncryptedPayload }

type FileMsg = BaseMsg & {
  type: 'file'
  id: string
  to: string
  name?: string
  mime?: string
  dataB64?: string
  enc?: EncryptedPayload
}

type SignalType = 'offer' | 'answer' | 'ice' | 'hangup'
type CallType = 'audio' | 'video'

type SignalMsg = BaseMsg & {
  type: 'signal'
  to: string
  callType: CallType
  signalType: SignalType
  data?: unknown
}

type TypingMsg = BaseMsg & {
  type: 'typing'
  to: string
  isTyping: boolean
}

type ReceiptStatus = 'delivered' | 'read'

type ReceiptMsg = BaseMsg & {
  type: 'receipt'
  to: string
  msgId: string
  status: ReceiptStatus
}

type LocationMsg = BaseMsg & {
  type: 'location'
  lat?: number
  lon?: number
  accuracy?: number
  enc?: EncryptedPayload
  encPeers?: EncryptedPeerMap
}

type KeyExchangeMsg = BaseMsg & {
  type: 'keyx'
  to: string
  pubKey: string
}

type MarketListingMsg = BaseMsg & {
  type: 'market-listing'
  listingId: string
  title: string
  description: string
  price: number
  lat: number
  lon: number
}

type MarketBidMsg = BaseMsg & {
  type: 'market-bid'
  to: string
  listingId: string
  bidId: string
  amount: number
  note?: string
}

type BidDecision = 'accepted' | 'rejected'
type MarketBidDecisionMsg = BaseMsg & {
  type: 'market-bid-decision'
  to: string
  listingId: string
  bidId: string
  decision: BidDecision
}

type MarketWorkDoneMsg = BaseMsg & {
  type: 'market-work-done'
  to: string
  listingId: string
  bidId: string
  note?: string
}

type TokenMintRequestMsg = BaseMsg & {
  type: 'token-mint-request'
  to: string
  requestId: string
  requesterPubKey: string
  nonce: string
  tokenIndex: number
}

type TokenMintApprovalMsg = BaseMsg & {
  type: 'token-mint-approval'
  to: string
  requestId: string
  requesterPubKey: string
  tokenIndex: number
  approved: boolean
  approverPubKey: string
  signature?: string
  reason?: string
}

type TokenTransferMsg = BaseMsg & {
  type: 'token-transfer'
  to: string
  txId: string
  listingId: string
  bidId: string
  amount: number
  fromPubKey: string
  signature: string
}

type AnyMsg =
  | ChatMsg
  | DmMsg
  | LocationMsg
  | FileMsg
  | SignalMsg
  | TypingMsg
  | ReceiptMsg
  | KeyExchangeMsg
  | MarketListingMsg
  | MarketBidMsg
  | MarketBidDecisionMsg
  | MarketWorkDoneMsg
  | TokenMintRequestMsg
  | TokenMintApprovalMsg
  | TokenTransferMsg

type InboxItem = {
  id: string
  ts: number
  kind: 'chat' | 'dm' | 'location' | 'file' | 'system'
  direction: 'in' | 'out' | 'system'
  from: string
  to?: string
  nick: string
  text?: string
  lat?: number
  lon?: number
  accuracy?: number
  fileName?: string
  mime?: string
  size?: number
  fileId?: string
  msgId?: string
  status?: 'sent' | 'delivered' | 'read'
}

type ListingStatus = 'open' | 'assigned' | 'work-done' | 'paid'
type MarketBidStatus = 'pending' | 'accepted' | 'rejected'

type MarketListing = {
  listingId: string
  owner: string
  ownerNick: string
  title: string
  description: string
  price: number
  lat: number
  lon: number
  ts: number
  status: ListingStatus
  acceptedBidId?: string
  workerId?: string
  workerNick?: string
}

type MarketBid = {
  bidId: string
  listingId: string
  amount: number
  note?: string
  bidder: string
  bidderNick: string
  owner: string
  ts: number
  status: MarketBidStatus
}

type PendingMintRequest = {
  requestId: string
  requester: string
  requesterNick: string
  requesterPubKey: string
  nonce: string
  tokenIndex: number
  ts: number
}

type OutgoingMintRequest = {
  requestId: string
  approver: string
  requesterPubKey: string
  nonce: string
  tokenIndex: number
}

type PersistedAppState = {
  version: number
  peerId: string
  walletBalance: number
  mintedSelf: number
  peerTokenPubKeys: Record<string, string>
  seenTokenTransfers: string[]
  listings: MarketListing[]
  bids: MarketBid[]
  incomingMintRequests: PendingMintRequest[]
  outgoingMintRequest: OutgoingMintRequest | null
}

type UiMessage = {
  type: string
  data: unknown
}

type Args = {
  port: number
  listen?: string
  bootstrap: string[]
  topic: string
  dataDir: string
  uiPort: number
  uiHost: string
}

const INBOX_MAX = 200
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_ENCRYPTED_BYTES = 16 * 1024 * 1024
const DM_PROTOCOL = '/ipv6-p2p-chat/dm/1.0.0'
const E2E_VERSION = 1
const E2E_ALGO = 'aes-256-gcm'
const E2E_KEY_BYTES = 32
const E2E_IV_BYTES = 12
const E2E_TAG_BYTES = 16
const E2E_PUBLIC_KEY_MAX_BYTES = 256
const E2E_KEYPAIR_FILE = 'e2e-keypair.json'
const E2E_SHARED_KEY_CONTEXT = 'ipv6-p2p-chat:e2e:x25519:v1'
const E2E_HANDSHAKE_MIN_INTERVAL_MS = 5_000
const TOKEN_KEYPAIR_FILE = 'token-keypair.json'
const TOKEN_SELF_MINT_MAX = 100
const APP_STATE_FILE = 'app-state.json'
const APP_STATE_VERSION = 1

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
}

function nowTs() {
  return Date.now()
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null
}

function isBase64(s: string): boolean {
  if (s.length < 1 || s.length % 4 !== 0) return false
  return /^[A-Za-z0-9+/]+={0,2}$/.test(s)
}

function decodedB64ByteLength(s: string): number {
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0
  return Math.floor((s.length * 3) / 4) - pad
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data
  if (data instanceof Uint8ArrayList) return data.subarray()

  if (isRecord(data) && typeof data.subarray === 'function') {
    try {
      const out = data.subarray()
      if (out instanceof Uint8Array) return out
    } catch {
      // ignore
    }
  }

  return null
}

function debug(...args: unknown[]) {
  if (process.env.DEBUG_CHAT === '1') {
    console.log('[debug]', ...args)
  }
}

function validateEncryptedPayload(obj: unknown): EncryptedPayload | null {
  if (!isRecord(obj)) return null
  const v = obj.v
  const alg = obj.alg
  const iv = obj.iv
  const ct = obj.ct
  const tag = obj.tag

  if (v !== E2E_VERSION) return null
  if (alg !== E2E_ALGO) return null
  if (typeof iv !== 'string' || !isBase64(iv) || decodedB64ByteLength(iv) !== E2E_IV_BYTES) return null
  if (typeof ct !== 'string' || !isBase64(ct)) return null
  if (decodedB64ByteLength(ct) < 1 || decodedB64ByteLength(ct) > MAX_ENCRYPTED_BYTES) return null
  if (typeof tag !== 'string' || !isBase64(tag) || decodedB64ByteLength(tag) !== E2E_TAG_BYTES) return null

  return { v: E2E_VERSION, alg: E2E_ALGO, iv, ct, tag }
}

function validateEncryptedPeerMap(obj: unknown): EncryptedPeerMap | null {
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

function validateMsg(obj: unknown): AnyMsg | null {
  if (!isRecord(obj)) return null

  const type = obj.type
  const from = obj.from
  const nick = obj.nick
  const ts = obj.ts

  if (
    type !== 'chat' &&
    type !== 'location' &&
    type !== 'dm' &&
    type !== 'file' &&
    type !== 'signal' &&
    type !== 'typing' &&
    type !== 'receipt' &&
    type !== 'keyx' &&
    type !== 'market-listing' &&
    type !== 'market-bid' &&
    type !== 'market-bid-decision' &&
    type !== 'market-work-done' &&
    type !== 'token-mint-request' &&
    type !== 'token-mint-approval' &&
    type !== 'token-transfer'
  ) {
    return null
  }
  if (typeof from !== 'string' || from.length < 1) return null
  if (typeof nick !== 'string') return null
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null

  if (type === 'keyx') {
    const to = obj.to
    const pubKey = obj.pubKey
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof pubKey !== 'string' || !isBase64(pubKey)) return null
    const bytes = decodedB64ByteLength(pubKey)
    if (bytes < 16 || bytes > E2E_PUBLIC_KEY_MAX_BYTES) return null
    return { type, from, nick, ts, to, pubKey }
  }

  if (type === 'market-listing') {
    const listingId = obj.listingId
    const title = obj.title
    const description = obj.description
    const price = obj.price
    const lat = obj.lat
    const lon = obj.lon

    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof title !== 'string' || title.trim().length < 1 || title.length > 160) return null
    if (typeof description !== 'string' || description.length > 2000) return null
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return null
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null
    if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) return null
    return { type, from, nick, ts, listingId, title, description, price, lat, lon }
  }

  if (type === 'market-bid') {
    const to = obj.to
    const listingId = obj.listingId
    const bidId = obj.bidId
    const amount = obj.amount
    const note = obj.note
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null
    if (note !== undefined && (typeof note !== 'string' || note.length > 500)) return null
    return { type, from, nick, ts, to, listingId, bidId, amount, ...(note !== undefined ? { note } : {}) }
  }

  if (type === 'market-bid-decision') {
    const to = obj.to
    const listingId = obj.listingId
    const bidId = obj.bidId
    const decision = obj.decision
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (decision !== 'accepted' && decision !== 'rejected') return null
    return { type, from, nick, ts, to, listingId, bidId, decision }
  }

  if (type === 'market-work-done') {
    const to = obj.to
    const listingId = obj.listingId
    const bidId = obj.bidId
    const note = obj.note
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (note !== undefined && (typeof note !== 'string' || note.length > 500)) return null
    return { type, from, nick, ts, to, listingId, bidId, ...(note !== undefined ? { note } : {}) }
  }

  if (type === 'token-mint-request') {
    const to = obj.to
    const requestId = obj.requestId
    const requesterPubKey = obj.requesterPubKey
    const nonce = obj.nonce
    const tokenIndex = obj.tokenIndex
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof requestId !== 'string' || requestId.length < 1) return null
    if (typeof requesterPubKey !== 'string' || !isBase64(requesterPubKey)) return null
    if (typeof nonce !== 'string' || !isBase64(nonce)) return null
    if (
      typeof tokenIndex !== 'number' ||
      !Number.isInteger(tokenIndex) ||
      tokenIndex < 1 ||
      tokenIndex > TOKEN_SELF_MINT_MAX
    ) {
      return null
    }
    return { type, from, nick, ts, to, requestId, requesterPubKey, nonce, tokenIndex }
  }

  if (type === 'token-mint-approval') {
    const to = obj.to
    const requestId = obj.requestId
    const requesterPubKey = obj.requesterPubKey
    const tokenIndex = obj.tokenIndex
    const approved = obj.approved
    const approverPubKey = obj.approverPubKey
    const signature = obj.signature
    const reason = obj.reason

    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof requestId !== 'string' || requestId.length < 1) return null
    if (typeof requesterPubKey !== 'string' || !isBase64(requesterPubKey)) return null
    if (
      typeof tokenIndex !== 'number' ||
      !Number.isInteger(tokenIndex) ||
      tokenIndex < 1 ||
      tokenIndex > TOKEN_SELF_MINT_MAX
    ) {
      return null
    }
    if (typeof approved !== 'boolean') return null
    if (typeof approverPubKey !== 'string' || !isBase64(approverPubKey)) return null
    if (approved) {
      if (typeof signature !== 'string' || !isBase64(signature)) return null
      if (reason !== undefined) return null
      return { type, from, nick, ts, to, requestId, requesterPubKey, tokenIndex, approved, approverPubKey, signature }
    }
    if (signature !== undefined) return null
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 300)) return null
    return {
      type,
      from,
      nick,
      ts,
      to,
      requestId,
      requesterPubKey,
      tokenIndex,
      approved,
      approverPubKey,
      ...(reason !== undefined ? { reason } : {})
    }
  }

  if (type === 'token-transfer') {
    const to = obj.to
    const txId = obj.txId
    const listingId = obj.listingId
    const bidId = obj.bidId
    const amount = obj.amount
    const fromPubKey = obj.fromPubKey
    const signature = obj.signature
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof txId !== 'string' || txId.length < 1) return null
    if (typeof listingId !== 'string' || listingId.length < 1) return null
    if (typeof bidId !== 'string' || bidId.length < 1) return null
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null
    if (typeof fromPubKey !== 'string' || !isBase64(fromPubKey)) return null
    if (typeof signature !== 'string' || !isBase64(signature)) return null
    return { type, from, nick, ts, to, txId, listingId, bidId, amount, fromPubKey, signature }
  }

  if (type === 'chat') {
    const text = obj.text
    const enc = validateEncryptedPayload(obj.enc)
    const encPeers = validateEncryptedPeerMap(obj.encPeers)
    if (typeof text === 'string' && text.length > 0 && obj.enc === undefined && obj.encPeers === undefined) {
      return { type, from, nick, ts, text }
    }
    if (enc && obj.text === undefined && obj.encPeers === undefined) return { type, from, nick, ts, enc }
    if (encPeers && obj.text === undefined && obj.enc === undefined) return { type, from, nick, ts, encPeers }
    return null
  }

  if (type === 'dm') {
    const id = obj.id
    const to = obj.to
    const text = obj.text
    const enc = validateEncryptedPayload(obj.enc)
    if (typeof id !== 'string' || id.length < 1) return null
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof text === 'string' && text.length > 0 && obj.enc === undefined) return { type, from, nick, ts, id, to, text }
    if (enc && obj.text === undefined) return { type, from, nick, ts, id, to, enc }
    return null
  }

  if (type === 'file') {
    const id = obj.id
    const to = obj.to
    const name = obj.name
    const mime = obj.mime
    const dataB64 = obj.dataB64
    const enc = validateEncryptedPayload(obj.enc)
    if (typeof id !== 'string' || id.length < 1) return null
    if (typeof to !== 'string' || to.length < 1) return null

    if (enc && obj.name === undefined && obj.mime === undefined && obj.dataB64 === undefined) {
      return { type, from, nick, ts, id, to, enc }
    }

    if (typeof name !== 'string' || name.length < 1) return null
    if (typeof mime !== 'string' || mime.length < 1) return null
    if (typeof dataB64 !== 'string' || !isBase64(dataB64)) return null
    if (decodedB64ByteLength(dataB64) > MAX_FILE_BYTES) return null
    return { type, from, nick, ts, id, to, name, mime, dataB64 }
  }

  if (type === 'typing') {
    const to = obj.to
    const isTyping = obj.isTyping
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof isTyping !== 'boolean') return null
    return { type, from, nick, ts, to, isTyping }
  }

  if (type === 'receipt') {
    const to = obj.to
    const msgId = obj.msgId
    const status = obj.status
    if (typeof to !== 'string' || to.length < 1) return null
    if (typeof msgId !== 'string' || msgId.length < 1) return null
    if (status !== 'delivered' && status !== 'read') return null
    return { type, from, nick, ts, to, msgId, status }
  }

  if (type === 'signal') {
    const to = obj.to
    const callType = obj.callType
    const signalType = obj.signalType
    const data = obj.data

    if (typeof to !== 'string' || to.length < 1) return null
    if (callType !== 'audio' && callType !== 'video') return null
    if (signalType !== 'offer' && signalType !== 'answer' && signalType !== 'ice' && signalType !== 'hangup') {
      return null
    }

    return {
      type,
      from,
      nick,
      ts,
      to,
      callType,
      signalType,
      ...(data !== undefined ? { data } : {})
    }
  }

  const enc = validateEncryptedPayload(obj.enc)
  const encPeers = validateEncryptedPeerMap(obj.encPeers)
  if (enc && obj.lat === undefined && obj.lon === undefined && obj.accuracy === undefined) {
    return { type, from, nick, ts, enc }
  }
  if (encPeers && obj.lat === undefined && obj.lon === undefined && obj.accuracy === undefined && obj.enc === undefined) {
    return { type, from, nick, ts, encPeers }
  }
  if (obj.enc !== undefined || obj.encPeers !== undefined) return null

  const lat = obj.lat
  const lon = obj.lon
  const accuracy = obj.accuracy
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) return null
  if (accuracy !== undefined && (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0)) {
    return null
  }

  return { type, from, nick, ts, lat, lon, accuracy }
}

function nextValue(it: Iterator<string>, flag: string): string {
  const n = it.next()
  if (n.done || n.value == null) throw new Error(`Missing value for ${flag}`)
  return n.value
}

function parseArgs(argv: string[]): Args {
  const out: Args = {
    port: 0,
    bootstrap: [],
    topic: 'p2p-chat',
    dataDir: 'data',
    uiPort: 18080,
    uiHost: '127.0.0.1'
  }

  const it = argv[Symbol.iterator]()
  for (let a = it.next(); !a.done; a = it.next()) {
    const arg = a.value
    if (arg === '--port') {
      out.port = Number(nextValue(it, '--port'))
    } else if (arg === '--listen') {
      out.listen = nextValue(it, '--listen')
    } else if (arg === '--bootstrap') {
      out.bootstrap.push(nextValue(it, '--bootstrap'))
    } else if (arg === '--topic') {
      out.topic = nextValue(it, '--topic')
    } else if (arg === '--dataDir') {
      out.dataDir = nextValue(it, '--dataDir')
    } else if (arg === '--uiPort') {
      out.uiPort = Number(nextValue(it, '--uiPort'))
    } else if (arg === '--uiHost') {
      out.uiHost = nextValue(it, '--uiHost')
    } else if (arg === '--help' || arg === '-h') {
      printHelpAndExit()
    }
  }

  if (!out.port && !out.listen) out.port = 15000
  if (out.port && (!Number.isInteger(out.port) || out.port <= 0 || out.port > 65535)) {
    throw new Error('Invalid --port')
  }
  if (!Number.isInteger(out.uiPort) || out.uiPort <= 0 || out.uiPort > 65535) {
    throw new Error('Invalid --uiPort')
  }

  return out
}

function printHelpAndExit(): never {
  console.log(`ipv6-p2p-chat

Flags:
  --port <n>            TCP port to listen on (default 15000)
  --listen <multiaddr>  Explicit listen multiaddr (e.g. /ip6/::/tcp/15000)
  --bootstrap <ma>      Bootstrap multiaddr (repeatable)
  --topic <name>        Pubsub topic (default p2p-chat)
  --dataDir <dir>       Data directory (default ./data)
  --uiPort <n>          Web UI port (default 18080)
  --uiHost <host>       Web UI host (default 127.0.0.1)

CLI commands:
  /nick <name>
  /msg <text>
  /dm <peerId|multiaddr> <text>
  /dial <peerId|multiaddr>
  /loc <lat> <lon> [accuracy]
  /rekey [peerId|multiaddr]
  /list <price> <lat> <lon> <title>
  /bid <listingId> <amount> [note]
  /decide <listingId> <bidId> <accepted|rejected>
  /done <listingId> <bidId> [note]
  /pay <listingId> <bidId> <amount>
  /mint <peerId|multiaddr>
  /wallet
  /market
  /inbox [n]
  /clearinbox
  /peers
  /help
`)
  process.exit(0)
}

async function loadOrCreatePeerId(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dataDir, 'peer-id.json')

  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed) || typeof parsed.peerIdProtobufB64 !== 'string') {
      throw new Error('Invalid peer-id.json (expected { peerIdProtobufB64: string })')
    }
    const bytes = Buffer.from(parsed.peerIdProtobufB64, 'base64')
    return await createFromProtobuf(bytes)
  }

  const peerId = await createEd25519PeerId()
  const protobuf = exportToProtobuf(peerId)
  fs.writeFileSync(
    file,
    JSON.stringify({ peerIdProtobufB64: Buffer.from(protobuf).toString('base64') }, null, 2),
    'utf8'
  )
  return peerId
}

function loadOrCreateE2eKeyPair(dataDir: string): { privateKey: KeyObject; publicKey: KeyObject; publicKeyB64: string } {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dataDir, E2E_KEYPAIR_FILE)

  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed) || typeof parsed.privateKeyPem !== 'string' || typeof parsed.publicKeyPem !== 'string') {
      throw new Error(`Invalid ${E2E_KEYPAIR_FILE} (expected { privateKeyPem: string, publicKeyPem: string })`)
    }
    const privateKey = createPrivateKey({ key: parsed.privateKeyPem, format: 'pem', type: 'pkcs8' })
    const publicKey = createPublicKey({ key: parsed.publicKeyPem, format: 'pem', type: 'spki' })
    const publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
    return {
      privateKey,
      publicKey,
      publicKeyB64: Buffer.from(publicDer).toString('base64')
    }
  }

  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString()
  fs.writeFileSync(file, JSON.stringify({ privateKeyPem, publicKeyPem }, null, 2), 'utf8')

  const publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  return {
    privateKey,
    publicKey,
    publicKeyB64: Buffer.from(publicDer).toString('base64')
  }
}

function loadOrCreateTokenKeyPair(dataDir: string): { privateKey: KeyObject; publicKey: KeyObject; publicKeyB64: string } {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dataDir, TOKEN_KEYPAIR_FILE)

  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed) || typeof parsed.privateKeyPem !== 'string' || typeof parsed.publicKeyPem !== 'string') {
      throw new Error(`Invalid ${TOKEN_KEYPAIR_FILE} (expected { privateKeyPem: string, publicKeyPem: string })`)
    }
    const privateKey = createPrivateKey({ key: parsed.privateKeyPem, format: 'pem', type: 'pkcs8' })
    const publicKey = createPublicKey({ key: parsed.publicKeyPem, format: 'pem', type: 'spki' })
    const publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
    return {
      privateKey,
      publicKey,
      publicKeyB64: Buffer.from(publicDer).toString('base64')
    }
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString()
  fs.writeFileSync(file, JSON.stringify({ privateKeyPem, publicKeyPem }, null, 2), 'utf8')

  const publicDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  return {
    privateKey,
    publicKey,
    publicKeyB64: Buffer.from(publicDer).toString('base64')
  }
}

function formatPeerShort(id: string) {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id
}

function formatInboxItem(it: InboxItem): string {
  const t = new Date(it.ts).toLocaleTimeString()
  const who = `${it.nick} (${formatPeerShort(it.from)})`

  if (it.kind === 'chat') {
    const arrow = it.direction === 'in' ? '<-' : '->'
    return `[${t}] [CHAT ${arrow}] ${who}: ${it.text ?? ''}`
  }

  if (it.kind === 'dm') {
    const arrow = it.direction === 'in' ? '<-' : '->'
    const to = it.to ? ` to ${formatPeerShort(it.to)}` : ''
    const status = it.direction === 'out' && it.status ? ` (${it.status})` : ''
    return `[${t}] [DM ${arrow}] ${who}${to}: ${it.text ?? ''}${status}`
  }

  if (it.kind === 'location') {
    const acc = it.accuracy != null ? ` ±${it.accuracy}m` : ''
    const arrow = it.direction === 'in' ? '<-' : '->'
    return `[${t}] [LOC ${arrow}] ${who}: ${it.lat}, ${it.lon}${acc}`
  }

  if (it.kind === 'file') {
    const arrow = it.direction === 'in' ? '<-' : '->'
    const name = it.fileName ?? 'file'
    const size = it.size != null ? ` (${it.size} bytes)` : ''
    const status = it.direction === 'out' && it.status ? ` (${it.status})` : ''
    return `[${t}] [FILE ${arrow}] ${who}: ${name}${size}${status}`
  }

  return `[${t}] [SYS] ${it.text ?? ''}`
}

function sendWs(ws: WebSocket, type: string, data: unknown) {
  ws.send(JSON.stringify({ type, data } satisfies UiMessage))
}

function broadcastWs(clients: Set<WebSocket>, type: string, data: unknown) {
  const payload = JSON.stringify({ type, data } satisfies UiMessage)
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(payload)
  }
}

function serveStatic(publicDir: string, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const reqPath = decodeURIComponent(url.pathname)
  const rel = reqPath === '/' ? '/index.html' : reqPath
  const abs = path.resolve(publicDir, `.${rel}`)
  const relative = path.relative(publicDir, abs)

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    res.writeHead(403).end('Forbidden')
    return
  }

  fs.readFile(abs, (err, data) => {
    if (err) {
      res.writeHead(404).end('Not found')
      return
    }
    const ext = path.extname(abs).toLowerCase()
    res.setHeader('Content-Type', MIME_MAP[ext] ?? 'application/octet-stream')
    res.writeHead(200).end(data)
  })
}

async function sendStreamPayload(stream: any, payload: Uint8Array) {
  if (typeof stream?.sink === 'function') {
    await stream.sink(
      (async function* () {
        yield payload
      })()
    )
    return
  }

  if (typeof stream?.sendData === 'function') {
    stream.sendData(new Uint8ArrayList(payload))
    await stream.sendCloseWrite?.()
    return
  }

  throw new Error('Unsupported stream API')
}

function peerIdFromTarget(target: string): string | null {
  if (!target.startsWith('/')) return target

  try {
    const ma = multiaddr(target)
    const peerId = ma.getPeerId?.()
    if (typeof peerId === 'string' && peerId.length > 0) return peerId
  } catch {
    // ignore
  }

  return null
}

function encryptEnvelope(key: Buffer, payload: unknown): EncryptedPayload {
  const iv = randomBytes(E2E_IV_BYTES)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const cipher = createCipheriv(E2E_ALGO, key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()

  return {
    v: E2E_VERSION,
    alg: E2E_ALGO,
    iv: iv.toString('base64'),
    ct: ciphertext.toString('base64'),
    tag: tag.toString('base64')
  }
}

function decryptEnvelope(key: Buffer, payload: EncryptedPayload): unknown {
  const iv = Buffer.from(payload.iv, 'base64')
  const ct = Buffer.from(payload.ct, 'base64')
  const tag = Buffer.from(payload.tag, 'base64')
  const decipher = createDecipheriv(E2E_ALGO, key, iv)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(plain.toString('utf8'))
}

function importPeerPublicKeyFromB64(pubKeyB64: string): KeyObject | null {
  if (!isBase64(pubKeyB64)) return null

  try {
    const der = Buffer.from(pubKeyB64, 'base64')
    if (der.length < 16 || der.length > E2E_PUBLIC_KEY_MAX_BYTES) return null
    return createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    return null
  }
}

function derivePeerSharedKey(
  selfPrivateKey: KeyObject,
  remotePublicKey: KeyObject,
  selfPeerId: string,
  remotePeerId: string
): Buffer {
  const secret = diffieHellman({ privateKey: selfPrivateKey, publicKey: remotePublicKey })
  const scope = [selfPeerId, remotePeerId].sort().join('|')
  return createHash('sha256')
    .update(secret)
    .update('|')
    .update(E2E_SHARED_KEY_CONTEXT)
    .update('|')
    .update(scope)
    .digest()
    .subarray(0, E2E_KEY_BYTES)
}

function importTokenPublicKeyFromB64(pubKeyB64: string): KeyObject | null {
  if (!isBase64(pubKeyB64)) return null
  try {
    const der = Buffer.from(pubKeyB64, 'base64')
    return createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    return null
  }
}

function loadPersistedAppState(dataDir: string, expectedPeerId: string): PersistedAppState {
  const empty: PersistedAppState = {
    version: APP_STATE_VERSION,
    peerId: expectedPeerId,
    walletBalance: 0,
    mintedSelf: 0,
    peerTokenPubKeys: {},
    seenTokenTransfers: [],
    listings: [],
    bids: [],
    incomingMintRequests: [],
    outgoingMintRequest: null
  }

  const file = path.join(dataDir, APP_STATE_FILE)
  if (!fs.existsSync(file)) return empty

  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed)) return empty
    if (parsed.version !== APP_STATE_VERSION) return empty

    const out: PersistedAppState = { ...empty }
    if (typeof parsed.peerId === 'string' && parsed.peerId.length > 0) {
      out.peerId = parsed.peerId
    }

    if (typeof parsed.walletBalance === 'number' && Number.isFinite(parsed.walletBalance) && parsed.walletBalance >= 0) {
      out.walletBalance = parsed.walletBalance
    }
    if (
      typeof parsed.mintedSelf === 'number' &&
      Number.isInteger(parsed.mintedSelf) &&
      parsed.mintedSelf >= 0 &&
      parsed.mintedSelf <= TOKEN_SELF_MINT_MAX
    ) {
      out.mintedSelf = parsed.mintedSelf
    }

    if (isRecord(parsed.peerTokenPubKeys)) {
      for (const [peerId, pubKeyB64] of Object.entries(parsed.peerTokenPubKeys)) {
        if (typeof peerId !== 'string' || peerId.length < 1) continue
        if (typeof pubKeyB64 !== 'string') continue
        if (!importTokenPublicKeyFromB64(pubKeyB64)) continue
        out.peerTokenPubKeys[peerId] = pubKeyB64
      }
    }

    if (Array.isArray(parsed.seenTokenTransfers)) {
      const unique = new Set<string>()
      for (const txId of parsed.seenTokenTransfers) {
        if (typeof txId !== 'string' || txId.length < 1) continue
        unique.add(txId)
        if (unique.size >= 20_000) break
      }
      out.seenTokenTransfers = Array.from(unique)
    }

    if (Array.isArray(parsed.listings)) {
      const parsedListings: MarketListing[] = []
      for (const row of parsed.listings) {
        if (!isRecord(row)) continue
        const listingId = row.listingId
        const owner = row.owner
        const ownerNick = row.ownerNick
        const title = row.title
        const description = row.description
        const price = row.price
        const lat = row.lat
        const lon = row.lon
        const ts = row.ts
        const status = row.status
        const acceptedBidId = row.acceptedBidId
        const workerId = row.workerId
        const workerNick = row.workerNick

        if (typeof listingId !== 'string' || listingId.length < 1) continue
        if (typeof owner !== 'string' || owner.length < 1) continue
        if (typeof ownerNick !== 'string') continue
        if (typeof title !== 'string' || title.length < 1) continue
        if (typeof description !== 'string') continue
        if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) continue
        if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) continue
        if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) continue
        if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) continue
        if (status !== 'open' && status !== 'assigned' && status !== 'work-done' && status !== 'paid') continue
        if (acceptedBidId !== undefined && typeof acceptedBidId !== 'string') continue
        if (workerId !== undefined && typeof workerId !== 'string') continue
        if (workerNick !== undefined && typeof workerNick !== 'string') continue

        parsedListings.push({
          listingId,
          owner,
          ownerNick,
          title,
          description,
          price,
          lat,
          lon,
          ts,
          status,
          ...(acceptedBidId !== undefined ? { acceptedBidId } : {}),
          ...(workerId !== undefined ? { workerId } : {}),
          ...(workerNick !== undefined ? { workerNick } : {})
        })
      }
      out.listings = parsedListings
    }

    if (Array.isArray(parsed.bids)) {
      const parsedBids: MarketBid[] = []
      for (const row of parsed.bids) {
        if (!isRecord(row)) continue
        const bidId = row.bidId
        const listingId = row.listingId
        const amount = row.amount
        const note = row.note
        const bidder = row.bidder
        const bidderNick = row.bidderNick
        const owner = row.owner
        const ts = row.ts
        const status = row.status

        if (typeof bidId !== 'string' || bidId.length < 1) continue
        if (typeof listingId !== 'string' || listingId.length < 1) continue
        if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) continue
        if (note !== undefined && typeof note !== 'string') continue
        if (typeof bidder !== 'string' || bidder.length < 1) continue
        if (typeof bidderNick !== 'string') continue
        if (typeof owner !== 'string' || owner.length < 1) continue
        if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) continue
        if (status !== 'pending' && status !== 'accepted' && status !== 'rejected') continue

        parsedBids.push({
          bidId,
          listingId,
          amount,
          ...(note !== undefined ? { note } : {}),
          bidder,
          bidderNick,
          owner,
          ts,
          status
        })
      }
      out.bids = parsedBids
    }

    if (Array.isArray(parsed.incomingMintRequests)) {
      const parsedMintRequests: PendingMintRequest[] = []
      for (const row of parsed.incomingMintRequests) {
        if (!isRecord(row)) continue
        const requestId = row.requestId
        const requester = row.requester
        const requesterNick = row.requesterNick
        const requesterPubKey = row.requesterPubKey
        const nonce = row.nonce
        const tokenIndex = row.tokenIndex
        const ts = row.ts

        if (typeof requestId !== 'string' || requestId.length < 1) continue
        if (typeof requester !== 'string' || requester.length < 1) continue
        if (typeof requesterNick !== 'string') continue
        if (typeof requesterPubKey !== 'string' || !importTokenPublicKeyFromB64(requesterPubKey)) continue
        if (typeof nonce !== 'string' || !isBase64(nonce)) continue
        if (
          typeof tokenIndex !== 'number' ||
          !Number.isInteger(tokenIndex) ||
          tokenIndex < 1 ||
          tokenIndex > TOKEN_SELF_MINT_MAX
        ) {
          continue
        }
        if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) continue

        parsedMintRequests.push({
          requestId,
          requester,
          requesterNick,
          requesterPubKey,
          nonce,
          tokenIndex,
          ts
        })
      }
      out.incomingMintRequests = parsedMintRequests
    }

    if (parsed.outgoingMintRequest === null) {
      out.outgoingMintRequest = null
    } else if (isRecord(parsed.outgoingMintRequest)) {
      const req = parsed.outgoingMintRequest
      if (
        typeof req.requestId === 'string' &&
        req.requestId.length > 0 &&
        typeof req.approver === 'string' &&
        req.approver.length > 0 &&
        typeof req.requesterPubKey === 'string' &&
        importTokenPublicKeyFromB64(req.requesterPubKey) &&
        typeof req.nonce === 'string' &&
        isBase64(req.nonce) &&
        typeof req.tokenIndex === 'number' &&
        Number.isInteger(req.tokenIndex) &&
        req.tokenIndex >= 1 &&
        req.tokenIndex <= TOKEN_SELF_MINT_MAX
      ) {
        out.outgoingMintRequest = {
          requestId: req.requestId,
          approver: req.approver,
          requesterPubKey: req.requesterPubKey,
          nonce: req.nonce,
          tokenIndex: req.tokenIndex
        }
      }
    }

    // Peer identity may rotate between restarts in some libp2p setups.
    // Remap local ownership references to the current runtime peer id.
    if (out.peerId !== expectedPeerId) {
      const previousPeerId = out.peerId
      out.peerId = expectedPeerId

      for (const listing of out.listings) {
        if (listing.owner === previousPeerId) listing.owner = expectedPeerId
        if (listing.workerId === previousPeerId) listing.workerId = expectedPeerId
      }
      for (const bid of out.bids) {
        if (bid.bidder === previousPeerId) bid.bidder = expectedPeerId
        if (bid.owner === previousPeerId) bid.owner = expectedPeerId
      }

      // Pending mint workflows are tied to concrete peer ids; drop stale ones.
      out.incomingMintRequests = []
      out.outgoingMintRequest = null
    }

    return out
  } catch (err) {
    console.warn(`[warn] Could not read ${APP_STATE_FILE}: ${(err as Error)?.message ?? String(err)}`)
    return empty
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const peerId = await loadOrCreatePeerId(args.dataDir)
  const persisted = loadPersistedAppState(args.dataDir, peerId.toString())
  const e2eKeys = loadOrCreateE2eKeyPair(args.dataDir)
  const tokenKeys = loadOrCreateTokenKeyPair(args.dataDir)

  const listenAddrs: string[] = []
  if (args.listen) listenAddrs.push(args.listen)
  else listenAddrs.push(`/ip6/::/tcp/${args.port}`)

  const node = await createLibp2p(({
    peerId,
    addresses: {
      listen: listenAddrs
    },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: {
      identify: identify(),
      pubsub: gossipsub({
        allowPublishToZeroTopicPeers: true
      }) as any
    },
    peerDiscovery: args.bootstrap.length
      ? [
          bootstrap({
            list: args.bootstrap,
            timeout: 10_000
          })
        ]
      : []
  }) as any)

  const pubsub: any = node.services.pubsub
  const selfId = node.peerId.toString()
  let nick = `peer-${selfId.slice(-5)}`

  const inbox: InboxItem[] = []
  const wsClients = new Set<WebSocket>()
  const peerNicks = new Map<string, string>()
  const statusRank: Record<'sent' | 'delivered' | 'read', number> = {
    sent: 0,
    delivered: 1,
    read: 2
  }
  const peerPublicKeyB64ByPeer = new Map<string, string>()
  const peerSharedKeys = new Map<string, Buffer>()
  const handshakeSentAt = new Map<string, number>()
  const decryptWarnAt = new Map<string, number>()
  const peerTokenPubKeys = new Map<string, string>(Object.entries(persisted.peerTokenPubKeys))
  const seenTokenTransfers = new Set<string>(persisted.seenTokenTransfers)
  const listings = new Map<string, MarketListing>(persisted.listings.map((listing) => [listing.listingId, listing]))
  const bids = new Map<string, MarketBid>(persisted.bids.map((bid) => [bid.bidId, bid]))
  const incomingMintRequests = new Map<string, PendingMintRequest>(
    persisted.incomingMintRequests.map((req) => [req.requestId, req])
  )
  let outgoingMintRequest: OutgoingMintRequest | null = persisted.outgoingMintRequest
  let walletBalance = persisted.walletBalance
  let mintedSelf = persisted.mintedSelf

  const getConnectedPeers = () => node.getPeers().map((p: any) => p.toString())
  const getMultiaddrs = () => node.getMultiaddrs().map((a: any) => a.toString())
  const getPeerNicks = () => Object.fromEntries(peerNicks)
  const selfPublicKeyB64 = e2eKeys.publicKeyB64
  const selfPublicKeyFingerprint = createHash('sha256')
    .update(Buffer.from(selfPublicKeyB64, 'base64'))
    .digest('hex')
    .slice(0, 12)
  const selfTokenPubKeyB64 = tokenKeys.publicKeyB64

  const countSecureConnectedPeers = () => {
    let count = 0
    for (const peer of getConnectedPeers()) {
      if (peerSharedKeys.has(peer)) count++
    }
    return count
  }

  const getE2eState = () => ({
    enabled: true,
    mode: 'public-key',
    fingerprint: selfPublicKeyFingerprint,
    securePeers: countSecureConnectedPeers(),
    connectedPeers: getConnectedPeers().length
  })

  const getWalletState = () => ({
    balance: walletBalance,
    mintedSelf,
    maxSelfMint: TOKEN_SELF_MINT_MAX,
    pendingMintRequest: outgoingMintRequest != null,
    tokenPubKey: selfTokenPubKeyB64
  })

  const getMarketState = () => ({
    listings: Array.from(listings.values()).sort((a, b) => b.ts - a.ts),
    bids: Array.from(bids.values()).sort((a, b) => b.ts - a.ts),
    pendingMintRequests: Array.from(incomingMintRequests.values()).sort((a, b) => b.ts - a.ts)
  })

  const persistedStateFile = path.join(args.dataDir, APP_STATE_FILE)
  let persistTimer: NodeJS.Timeout | null = null
  let persistDirty = false

  const snapshotPersistedState = (): PersistedAppState => ({
    version: APP_STATE_VERSION,
    peerId: selfId,
    walletBalance,
    mintedSelf,
    peerTokenPubKeys: Object.fromEntries(peerTokenPubKeys),
    seenTokenTransfers: Array.from(seenTokenTransfers),
    listings: Array.from(listings.values()),
    bids: Array.from(bids.values()),
    incomingMintRequests: Array.from(incomingMintRequests.values()),
    outgoingMintRequest
  })

  const flushPersistedState = () => {
    fs.mkdirSync(args.dataDir, { recursive: true })
    fs.writeFileSync(persistedStateFile, JSON.stringify(snapshotPersistedState(), null, 2), 'utf8')
  }

  const schedulePersistedState = () => {
    persistDirty = true
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      if (!persistDirty) return
      persistDirty = false
      try {
        flushPersistedState()
      } catch (err) {
        debug('persist state write failed', err)
      }
    }, 150)
  }

  const registerPeerPublicKey = (peerId: string, pubKeyB64: string): boolean => {
    const remotePublicKey = importPeerPublicKeyFromB64(pubKeyB64)
    if (!remotePublicKey) return false

    const prev = peerPublicKeyB64ByPeer.get(peerId)
    const hadShared = peerSharedKeys.has(peerId)
    peerPublicKeyB64ByPeer.set(peerId, pubKeyB64)
    const shared = derivePeerSharedKey(e2eKeys.privateKey, remotePublicKey, selfId, peerId)
    peerSharedKeys.set(peerId, shared)
    return prev !== pubKeyB64 || !hadShared
  }

  const encryptPeerPayload = (peerId: string, payload: unknown): EncryptedPayload => {
    const key = peerSharedKeys.get(peerId)
    if (!key) throw new Error(`Secure handshake not ready with ${formatPeerShort(peerId)}. Try again in a moment.`)
    return encryptEnvelope(key, payload)
  }

  const encryptForConnectedPeers = (payload: unknown): EncryptedPeerMap | null => {
    const peers = getConnectedPeers().filter((p) => p !== selfId)
    if (!peers.length) return null

    const out: EncryptedPeerMap = {}
    for (const peer of peers) {
      const key = peerSharedKeys.get(peer)
      if (!key) continue
      out[peer] = encryptEnvelope(key, payload)
    }

    return Object.keys(out).length ? out : null
  }

  const decryptPeerPayload = (peerId: string, payload: EncryptedPayload): unknown | null => {
    const key = peerSharedKeys.get(peerId)
    if (!key) return null
    try {
      return decryptEnvelope(key, payload)
    } catch {
      return null
    }
  }

  const bindPeerTokenPubKey = (peerId: string, pubKeyB64: string): boolean => {
    if (!importTokenPublicKeyFromB64(pubKeyB64)) return false
    const existing = peerTokenPubKeys.get(peerId)
    if (existing && existing !== pubKeyB64) return false
    peerTokenPubKeys.set(peerId, pubKeyB64)
    return true
  }

  const mintPayloadString = (
    requesterPeer: string,
    requesterPubKey: string,
    requestId: string,
    nonce: string,
    tokenIndex: number
  ) => `mint|${requesterPeer}|${requesterPubKey}|${requestId}|${nonce}|${tokenIndex}`

  const transferPayloadString = (
    fromPeer: string,
    toPeer: string,
    txId: string,
    listingId: string,
    bidId: string,
    amount: number,
    fromPubKey: string
  ) => `transfer|${fromPeer}|${toPeer}|${txId}|${listingId}|${bidId}|${amount}|${fromPubKey}`

  const signTokenPayload = (payload: string) => sign(null, Buffer.from(payload, 'utf8'), tokenKeys.privateKey).toString('base64')

  const verifyTokenPayload = (pubKeyB64: string, payload: string, signatureB64: string): boolean => {
    const key = importTokenPublicKeyFromB64(pubKeyB64)
    if (!key) return false
    if (!isBase64(signatureB64)) return false
    try {
      return verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signatureB64, 'base64'))
    } catch {
      return false
    }
  }

  const trackPeerNick = (peerId: string, peerNick: string) => {
    if (!peerId || !peerNick || peerId === selfId) return
    const prev = peerNicks.get(peerId)
    if (prev !== peerNick) {
      peerNicks.set(peerId, peerNick)
      broadcastWs(wsClients, 'peer-nicks', getPeerNicks())
    }
  }
  const makeInboxItem = (item: Omit<InboxItem, 'id'>): InboxItem => ({ id: randomUUID(), ...item })

  const pushInbox = (item: Omit<InboxItem, 'id'>) => {
    const full = makeInboxItem(item)
    inbox.push(full)
    if (inbox.length > INBOX_MAX) inbox.splice(0, inbox.length - INBOX_MAX)
    broadcastWs(wsClients, 'inbox-item', full)
    return full
  }

  const pushSystem = (text: string) => {
    pushInbox({
      ts: nowTs(),
      kind: 'system',
      direction: 'system',
      from: selfId,
      nick,
      text
    })
  }

  const noteDecryptFailure = (kind: 'chat' | 'dm' | 'file' | 'location', fromPeer: string) => {
    const key = `${kind}:${fromPeer}`
    const now = nowTs()
    const last = decryptWarnAt.get(key) ?? 0
    if (now - last < 5000) return
    decryptWarnAt.set(key, now)
    pushSystem(`Could not decrypt ${kind} payload from ${formatPeerShort(fromPeer)}. Secure handshake may be missing.`)
  }

  const publishPeers = () => broadcastWs(wsClients, 'peers', getConnectedPeers())
  const publishNick = () => broadcastWs(wsClients, 'nick', nick)
  const publishE2eState = () => broadcastWs(wsClients, 'e2e-status', getE2eState())
  const publishWallet = () => {
    schedulePersistedState()
    broadcastWs(wsClients, 'wallet', getWalletState())
  }
  const publishMarket = () => {
    schedulePersistedState()
    broadcastWs(wsClients, 'market-state', getMarketState())
  }

  const updateOutboundMessageStatus = (
    msgId: string,
    status: 'delivered' | 'read',
    fromPeer: string
  ): InboxItem | null => {
    for (let i = inbox.length - 1; i >= 0; i--) {
      const item = inbox[i]
      if (item.direction !== 'out') continue
      if (item.msgId !== msgId) continue
      if (item.kind !== 'dm' && item.kind !== 'file') continue
      if (item.to != null && !item.to.startsWith('/') && item.to !== fromPeer) continue

      const current = item.status ?? 'sent'
      if (statusRank[status] <= statusRank[current]) return item
      item.status = status
      broadcastWs(wsClients, 'inbox-update', item)
      return item
    }

    return null
  }

  const upsertListing = (msg: MarketListingMsg) => {
    const prev = listings.get(msg.listingId)
    const next: MarketListing = {
      listingId: msg.listingId,
      owner: msg.from,
      ownerNick: msg.nick,
      title: msg.title,
      description: msg.description,
      price: msg.price,
      lat: msg.lat,
      lon: msg.lon,
      ts: msg.ts,
      status: prev?.status ?? 'open',
      ...(prev?.acceptedBidId ? { acceptedBidId: prev.acceptedBidId } : {}),
      ...(prev?.workerId ? { workerId: prev.workerId } : {}),
      ...(prev?.workerNick ? { workerNick: prev.workerNick } : {})
    }
    listings.set(msg.listingId, next)
  }

  const getListingBids = (listingId: string) => Array.from(bids.values()).filter((b) => b.listingId === listingId)

  const setBidStatus = (bidId: string, status: MarketBidStatus) => {
    const bid = bids.get(bidId)
    if (!bid) return null
    bid.status = status
    return bid
  }

  const rejectOtherPendingBids = (listingId: string, exceptBidId: string) => {
    for (const bid of bids.values()) {
      if (bid.listingId !== listingId) continue
      if (bid.bidId === exceptBidId) continue
      if (bid.status === 'pending') bid.status = 'rejected'
    }
  }

  const dialTarget = async (target: string) => {
    if (target.startsWith('/')) {
      await node.dial(multiaddr(target) as any)
      return
    }
    await node.dial(peerIdFromString(target) as any)
  }

  const openDirectStream = async (target: string) => {
    if (target.startsWith('/')) {
      const ma = multiaddr(target)
      await node.dial(ma as any).catch(() => {})
      return await node.dialProtocol(ma as any, DM_PROTOCOL)
    }

    const pid = peerIdFromString(target)
    await node.dial(pid as any)
    return await node.dialProtocol(pid as any, DM_PROTOCOL)
  }

  const sendDirectPayload = async (
    target: string,
    msg:
      | DmMsg
      | FileMsg
      | SignalMsg
      | TypingMsg
      | ReceiptMsg
      | KeyExchangeMsg
      | MarketBidMsg
      | MarketBidDecisionMsg
      | MarketWorkDoneMsg
      | TokenMintRequestMsg
      | TokenMintApprovalMsg
      | TokenTransferMsg
  ) => {
    const stream: any = await openDirectStream(target)
    await sendStreamPayload(stream, encoder.encode(JSON.stringify(msg)))
  }

  const sendKeyExchange = async (target: string, force = false) => {
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Target multiaddr must include /p2p/<peerId>')

    const now = nowTs()
    const last = handshakeSentAt.get(targetPeer) ?? 0
    if (!force && now - last < E2E_HANDSHAKE_MIN_INTERVAL_MS) return
    handshakeSentAt.set(targetPeer, now)

    const msg: KeyExchangeMsg = {
      type: 'keyx',
      from: selfId,
      to: targetPeer,
      nick,
      ts: now,
      pubKey: selfPublicKeyB64
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'keyx') throw new Error('Invalid key exchange payload')
    await sendDirectPayload(target, valid)
  }

  const ensurePeerHandshake = async (target: string, targetPeer: string) => {
    if (peerSharedKeys.has(targetPeer)) return
    await sendKeyExchange(target, true).catch(() => {})
    throw new Error(`Secure handshake with ${formatPeerShort(targetPeer)} is not ready yet. Retry in a moment.`)
  }

  const sendChat = async (text: string) => {
    const connectedPeers = getConnectedPeers().filter((p) => p !== selfId)
    const encPeers = encryptForConnectedPeers({ text })

    for (const peer of connectedPeers) {
      if (!peerSharedKeys.has(peer)) sendKeyExchange(peer, true).catch(() => {})
    }

    if (connectedPeers.length > 0 && !encPeers) {
      throw new Error('Secure handshakes are not ready with connected peers yet. Retry in a moment.')
    }

    const msg: ChatMsg = {
      type: 'chat',
      from: selfId,
      nick,
      ts: nowTs(),
      ...(encPeers ? { encPeers } : { text })
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'chat') throw new Error('Invalid message')

    await pubsub.publish(args.topic, encoder.encode(JSON.stringify(valid)))
    pushInbox({
      ts: valid.ts,
      kind: 'chat',
      direction: 'out',
      from: selfId,
      nick,
      text
    })
  }

  const sendLocation = async (lat: number, lon: number, accuracy?: number) => {
    const locationPayload = {
      lat,
      lon,
      ...(accuracy != null && Number.isFinite(accuracy) ? { accuracy } : {})
    }
    const connectedPeers = getConnectedPeers().filter((p) => p !== selfId)
    const encPeers = encryptForConnectedPeers(locationPayload)

    for (const peer of connectedPeers) {
      if (!peerSharedKeys.has(peer)) sendKeyExchange(peer, true).catch(() => {})
    }

    if (connectedPeers.length > 0 && !encPeers) {
      throw new Error('Secure handshakes are not ready with connected peers yet. Retry in a moment.')
    }

    const msg: LocationMsg = {
      type: 'location',
      from: selfId,
      nick,
      ts: nowTs(),
      ...(encPeers
        ? { encPeers }
        : {
            lat,
            lon,
            ...(accuracy != null && Number.isFinite(accuracy) ? { accuracy } : {})
          })
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'location') throw new Error('Invalid location')

    await pubsub.publish(args.topic, encoder.encode(JSON.stringify(valid)))
    pushInbox({
      ts: valid.ts,
      kind: 'location',
      direction: 'out',
      from: selfId,
      nick,
      lat,
      lon,
      ...(accuracy != null && Number.isFinite(accuracy) ? { accuracy } : {})
    })
  }

  const sendDm = async (target: string, text: string) => {
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Target multiaddr must include /p2p/<peerId>')
    await ensurePeerHandshake(target, targetPeer)
    const enc = encryptPeerPayload(targetPeer, { text })
    const msg: DmMsg = {
      type: 'dm',
      from: selfId,
      id: randomUUID(),
      to: targetPeer,
      nick,
      ts: nowTs(),
      enc
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'dm') throw new Error('Invalid DM')

    await sendDirectPayload(target, valid)
    pushInbox({
      ts: valid.ts,
      kind: 'dm',
      direction: 'out',
      from: selfId,
      to: targetPeer,
      msgId: valid.id,
      status: 'sent',
      nick,
      text
    })
  }

  const sendFile = async (target: string, fileName: string, mime: string, dataB64: string) => {
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Target multiaddr must include /p2p/<peerId>')
    await ensurePeerHandshake(target, targetPeer)
    const enc = encryptPeerPayload(targetPeer, { name: fileName, mime, dataB64 })
    const msg: FileMsg = {
      type: 'file',
      from: selfId,
      id: randomUUID(),
      to: targetPeer,
      nick,
      ts: nowTs(),
      enc
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'file') throw new Error('Invalid file payload')

    await sendDirectPayload(target, valid)
    pushInbox({
      ts: valid.ts,
      kind: 'file',
      direction: 'out',
      from: selfId,
      to: targetPeer,
      msgId: valid.id,
      status: 'sent',
      nick,
      fileName: fileName,
      mime,
      size: decodedB64ByteLength(dataB64)
    })
  }

  const sendTyping = async (target: string, isTyping: boolean) => {
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Target multiaddr must include /p2p/<peerId>')
    const msg: TypingMsg = {
      type: 'typing',
      from: selfId,
      to: targetPeer,
      nick,
      ts: nowTs(),
      isTyping
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'typing') throw new Error('Invalid typing payload')
    await sendDirectPayload(target, valid)
  }

  const sendReceipt = async (target: string, msgId: string, status: 'delivered' | 'read') => {
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Target multiaddr must include /p2p/<peerId>')
    const msg: ReceiptMsg = {
      type: 'receipt',
      from: selfId,
      to: targetPeer,
      nick,
      ts: nowTs(),
      msgId,
      status
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'receipt') throw new Error('Invalid receipt payload')
    await sendDirectPayload(target, valid)
  }

  const sendSignal = async (
    target: string,
    callType: CallType,
    signalType: SignalType,
    data?: unknown
  ) => {
    const targetPeer = peerIdFromTarget(target)
    if (!targetPeer) throw new Error('Target multiaddr must include /p2p/<peerId>')
    const msg: SignalMsg = {
      type: 'signal',
      from: selfId,
      to: targetPeer,
      nick,
      ts: nowTs(),
      callType,
      signalType,
      ...(data !== undefined ? { data } : {})
    }

    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'signal') throw new Error('Invalid signal payload')

    await sendDirectPayload(target, valid)
  }

  const publishListing = async (title: string, description: string, price: number, lat: number, lon: number) => {
    const msg: MarketListingMsg = {
      type: 'market-listing',
      from: selfId,
      nick,
      ts: nowTs(),
      listingId: randomUUID(),
      title: title.trim(),
      description: description.trim(),
      price,
      lat,
      lon
    }
    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'market-listing') throw new Error('Invalid listing')
    await pubsub.publish(args.topic, encoder.encode(JSON.stringify(valid)))
    upsertListing(valid)
    publishMarket()
    pushSystem(`Listing published: "${valid.title}" for ${valid.price} tokens`)
  }

  const placeBid = async (listingId: string, amount: number, note?: string) => {
    const listing = listings.get(listingId)
    if (!listing) throw new Error('Listing not found')
    if (listing.owner === selfId) throw new Error('Cannot bid on your own listing')
    if (listing.status !== 'open') throw new Error('Listing is not open for bids')

    const bidMsg: MarketBidMsg = {
      type: 'market-bid',
      from: selfId,
      nick,
      ts: nowTs(),
      to: listing.owner,
      listingId,
      bidId: randomUUID(),
      amount,
      ...(note && note.trim().length > 0 ? { note: note.trim() } : {})
    }
    const valid = validateMsg(bidMsg)
    if (!valid || valid.type !== 'market-bid') throw new Error('Invalid bid payload')
    await sendDirectPayload(listing.owner, valid)

    bids.set(valid.bidId, {
      bidId: valid.bidId,
      listingId: valid.listingId,
      amount: valid.amount,
      ...(valid.note ? { note: valid.note } : {}),
      bidder: selfId,
      bidderNick: nick,
      owner: listing.owner,
      ts: valid.ts,
      status: 'pending'
    })
    publishMarket()
    pushSystem(`Bid placed on "${listing.title}" for ${valid.amount} token(s)`)
  }

  const decideBid = async (listingId: string, bidId: string, decision: BidDecision) => {
    const listing = listings.get(listingId)
    if (!listing) throw new Error('Listing not found')
    if (listing.owner !== selfId) throw new Error('Only listing owner can decide bids')

    const bid = bids.get(bidId)
    if (!bid || bid.listingId !== listingId) throw new Error('Bid not found')
    if (bid.status !== 'pending') throw new Error('Bid is not pending')

    const msg: MarketBidDecisionMsg = {
      type: 'market-bid-decision',
      from: selfId,
      nick,
      ts: nowTs(),
      to: bid.bidder,
      listingId,
      bidId,
      decision
    }
    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'market-bid-decision') throw new Error('Invalid bid decision')
    await sendDirectPayload(bid.bidder, valid)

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
  }

  const markWorkDone = async (listingId: string, bidId: string, note?: string) => {
    const listing = listings.get(listingId)
    if (!listing) throw new Error('Listing not found')
    if (listing.workerId !== selfId) throw new Error('Only accepted worker can mark done')
    if (listing.acceptedBidId !== bidId) throw new Error('Bid does not match accepted bid')

    const msg: MarketWorkDoneMsg = {
      type: 'market-work-done',
      from: selfId,
      nick,
      ts: nowTs(),
      to: listing.owner,
      listingId,
      bidId,
      ...(note && note.trim().length > 0 ? { note: note.trim() } : {})
    }
    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'market-work-done') throw new Error('Invalid work-done payload')
    await sendDirectPayload(listing.owner, valid)
    listing.status = 'work-done'
    publishMarket()
    pushSystem(`Marked work done for "${listing.title}"`)
  }

  const releasePayment = async (listingId: string, bidId: string, amount: number) => {
    const listing = listings.get(listingId)
    if (!listing) throw new Error('Listing not found')
    if (listing.owner !== selfId) throw new Error('Only listing owner can release payment')
    if (listing.acceptedBidId !== bidId) throw new Error('Bid is not accepted for this listing')
    if (!listing.workerId) throw new Error('No accepted worker for this listing')
    if (listing.status !== 'work-done') throw new Error('Work is not marked as done yet')
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Invalid amount')
    if (walletBalance < amount) throw new Error('Insufficient token balance')

    const txId = randomUUID()
    const payload = transferPayloadString(selfId, listing.workerId, txId, listingId, bidId, amount, selfTokenPubKeyB64)
    const signature = signTokenPayload(payload)

    const msg: TokenTransferMsg = {
      type: 'token-transfer',
      from: selfId,
      nick,
      ts: nowTs(),
      to: listing.workerId,
      txId,
      listingId,
      bidId,
      amount,
      fromPubKey: selfTokenPubKeyB64,
      signature
    }
    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'token-transfer') throw new Error('Invalid token transfer payload')

    await sendDirectPayload(listing.workerId, valid)
    walletBalance -= amount
    listing.status = 'paid'
    publishWallet()
    publishMarket()
    pushSystem(`Released ${amount} token(s) for "${listing.title}"`)
  }

  const requestMintFromPeer = async (approverTarget: string) => {
    const approver = peerIdFromTarget(approverTarget)
    if (!approver) throw new Error('Target multiaddr must include /p2p/<peerId>')
    if (approver === selfId) throw new Error('Cannot self-approve mint request')
    if (outgoingMintRequest) throw new Error('One mint request is already pending')
    if (mintedSelf >= TOKEN_SELF_MINT_MAX) throw new Error(`Self mint limit reached (${TOKEN_SELF_MINT_MAX})`)

    const tokenIndex = mintedSelf + 1
    const requestId = randomUUID()
    const nonce = randomBytes(24).toString('base64')
    const msg: TokenMintRequestMsg = {
      type: 'token-mint-request',
      from: selfId,
      nick,
      ts: nowTs(),
      to: approver,
      requestId,
      requesterPubKey: selfTokenPubKeyB64,
      nonce,
      tokenIndex
    }
    const valid = validateMsg(msg)
    if (!valid || valid.type !== 'token-mint-request') throw new Error('Invalid mint request payload')
    await sendDirectPayload(approverTarget, valid)
    outgoingMintRequest = {
      requestId,
      approver,
      requesterPubKey: selfTokenPubKeyB64,
      nonce,
      tokenIndex
    }
    publishWallet()
    pushSystem(`Mint request sent to ${formatPeerShort(approver)} for token #${tokenIndex}`)
  }

  const respondMintRequest = async (requestId: string, requesterPeer: string, approve: boolean) => {
    const pending = incomingMintRequests.get(requestId)
    if (!pending || pending.requester !== requesterPeer) throw new Error('Mint request not found')

    if (!bindPeerTokenPubKey(pending.requester, pending.requesterPubKey)) {
      incomingMintRequests.delete(requestId)
      publishMarket()
      throw new Error('Requester token public key mismatch')
    }

    const approval: TokenMintApprovalMsg = {
      type: 'token-mint-approval',
      from: selfId,
      nick,
      ts: nowTs(),
      to: pending.requester,
      requestId: pending.requestId,
      requesterPubKey: pending.requesterPubKey,
      tokenIndex: pending.tokenIndex,
      approved: approve,
      approverPubKey: selfTokenPubKeyB64
    }

    if (approve) {
      const payload = mintPayloadString(
        pending.requester,
        pending.requesterPubKey,
        pending.requestId,
        pending.nonce,
        pending.tokenIndex
      )
      approval.signature = signTokenPayload(payload)
    } else {
      approval.reason = 'Rejected by peer'
    }

    const valid = validateMsg(approval)
    if (!valid || valid.type !== 'token-mint-approval') throw new Error('Invalid mint approval payload')
    await sendDirectPayload(pending.requester, valid)
    incomingMintRequests.delete(requestId)
    publishMarket()
    pushSystem(`${approve ? 'Approved' : 'Rejected'} mint request ${requestId.slice(0, 8)}`)
  }

  node.handle(DM_PROTOCOL, async (incoming: any, maybeConnection?: any) => {
    try {
      const stream = incoming?.stream ?? incoming
      const connection = incoming?.connection ?? maybeConnection
      const source = stream?.source ?? stream
      if (source == null || typeof source[Symbol.asyncIterator] !== 'function') return

      const chunks: Uint8Array[] = []
      for await (const c of source) {
        const b = toUint8Array(c)
        if (b) chunks.push(b)
      }
      if (!chunks.length) return

      const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)))
      const parsed = JSON.parse(buf.toString('utf8'))
      const valid = validateMsg(parsed)
      if (!valid) return

      const remote = connection?.remotePeer?.toString?.() ?? valid.from
      trackPeerNick(remote, valid.nick)
      if (
        (valid.type === 'dm' ||
          valid.type === 'file' ||
          valid.type === 'signal' ||
          valid.type === 'typing' ||
          valid.type === 'receipt' ||
          valid.type === 'keyx' ||
          valid.type === 'market-bid' ||
          valid.type === 'market-bid-decision' ||
          valid.type === 'market-work-done' ||
          valid.type === 'token-mint-request' ||
          valid.type === 'token-mint-approval' ||
          valid.type === 'token-transfer') &&
        valid.to !== selfId
      ) {
        return
      }

      if (valid.type === 'keyx') {
        if (!registerPeerPublicKey(remote, valid.pubKey)) return
        publishE2eState()
        sendKeyExchange(remote).catch(() => {})
        return
      }

      if (valid.type === 'market-bid') {
        const listing = listings.get(valid.listingId)
        if (!listing || listing.owner !== selfId) return
        if (listing.status !== 'open') return

        const bid: MarketBid = {
          bidId: valid.bidId,
          listingId: valid.listingId,
          amount: valid.amount,
          ...(valid.note ? { note: valid.note } : {}),
          bidder: remote,
          bidderNick: valid.nick,
          owner: selfId,
          ts: valid.ts,
          status: 'pending'
        }
        bids.set(valid.bidId, bid)
        publishMarket()
        pushSystem(`New bid on "${listing.title}" from ${valid.nick}: ${valid.amount} tokens`)
        return
      }

      if (valid.type === 'market-bid-decision') {
        const bid = bids.get(valid.bidId)
        if (!bid || bid.listingId !== valid.listingId || bid.bidder !== selfId) return
        bid.status = valid.decision === 'accepted' ? 'accepted' : 'rejected'

        const listing = listings.get(valid.listingId)
        if (listing && valid.decision === 'accepted') {
          listing.status = 'assigned'
          listing.acceptedBidId = valid.bidId
          listing.workerId = selfId
          listing.workerNick = nick
          rejectOtherPendingBids(valid.listingId, valid.bidId)
        }
        publishMarket()
        pushSystem(`Your bid was ${valid.decision} for listing ${valid.listingId}`)
        return
      }

      if (valid.type === 'market-work-done') {
        const listing = listings.get(valid.listingId)
        if (!listing || listing.owner !== selfId) return
        if (listing.acceptedBidId !== valid.bidId) return
        if (listing.workerId !== remote) return
        listing.status = 'work-done'
        publishMarket()
        pushSystem(`Work marked done by ${valid.nick} for "${listing.title}"`)
        return
      }

      if (valid.type === 'token-mint-request') {
        if (!bindPeerTokenPubKey(remote, valid.requesterPubKey)) {
          return
        }
        if (valid.tokenIndex < 1 || valid.tokenIndex > TOKEN_SELF_MINT_MAX) return
        incomingMintRequests.set(valid.requestId, {
          requestId: valid.requestId,
          requester: remote,
          requesterNick: valid.nick,
          requesterPubKey: valid.requesterPubKey,
          nonce: valid.nonce,
          tokenIndex: valid.tokenIndex,
          ts: valid.ts
        })
        publishMarket()
        broadcastWs(wsClients, 'mint-request', {
          requestId: valid.requestId,
          requester: remote,
          requesterNick: valid.nick,
          tokenIndex: valid.tokenIndex
        })
        return
      }

      if (valid.type === 'token-mint-approval') {
        if (!outgoingMintRequest) return
        if (outgoingMintRequest.requestId !== valid.requestId) return
        if (outgoingMintRequest.approver !== remote) return
        if (valid.requesterPubKey !== outgoingMintRequest.requesterPubKey) return
        if (valid.tokenIndex !== outgoingMintRequest.tokenIndex) return
        if (!bindPeerTokenPubKey(remote, valid.approverPubKey)) {
          outgoingMintRequest = null
          publishWallet()
          return
        }

        if (valid.approved) {
          if (typeof valid.signature !== 'string') return
          const payload = mintPayloadString(
            selfId,
            outgoingMintRequest.requesterPubKey,
            outgoingMintRequest.requestId,
            outgoingMintRequest.nonce,
            outgoingMintRequest.tokenIndex
          )
          const ok = verifyTokenPayload(valid.approverPubKey, payload, valid.signature)
          if (!ok) {
            outgoingMintRequest = null
            publishWallet()
            return
          }

          if (mintedSelf < TOKEN_SELF_MINT_MAX && outgoingMintRequest.tokenIndex === mintedSelf + 1) {
            mintedSelf += 1
            walletBalance += 1
          }
          pushSystem(`Minted 1 token with approval from ${valid.nick}`)
        } else {
          pushSystem(`Mint request rejected by ${valid.nick}`)
        }

        outgoingMintRequest = null
        publishWallet()
        return
      }

      if (valid.type === 'token-transfer') {
        if (seenTokenTransfers.has(valid.txId)) return
        if (!bindPeerTokenPubKey(remote, valid.fromPubKey)) return
        const payload = transferPayloadString(
          remote,
          selfId,
          valid.txId,
          valid.listingId,
          valid.bidId,
          valid.amount,
          valid.fromPubKey
        )
        if (!verifyTokenPayload(valid.fromPubKey, payload, valid.signature)) return

        seenTokenTransfers.add(valid.txId)
        walletBalance += valid.amount
        const listing = listings.get(valid.listingId)
        if (listing && listing.acceptedBidId === valid.bidId) {
          listing.status = 'paid'
        }
        publishWallet()
        publishMarket()
        pushSystem(`Received ${valid.amount} token(s) from ${valid.nick}`)
        return
      }

      if (valid.type === 'dm') {
        let text: string | null = null
        if (valid.enc) {
          const decrypted = decryptPeerPayload(remote, valid.enc)
          if (!isRecord(decrypted) || typeof decrypted.text !== 'string' || decrypted.text.length < 1) {
            noteDecryptFailure('dm', remote)
            return
          }
          text = decrypted.text
        } else if (typeof valid.text === 'string' && valid.text.length > 0) {
          text = valid.text
        }

        if (!text) return

        pushInbox({
          ts: valid.ts,
          kind: 'dm',
          direction: 'in',
          from: remote,
          to: selfId,
          msgId: valid.id,
          nick: valid.nick,
          text
        })
        console.log(`[DM] ${valid.nick} (${formatPeerShort(remote)}): ${text}`)
        sendReceipt(remote, valid.id, 'delivered').catch(() => {})
        return
      }

      if (valid.type === 'file') {
        let name: string | null = null
        let mime: string | null = null
        let dataB64: string | null = null

        if (valid.enc) {
          const decrypted = decryptPeerPayload(remote, valid.enc)
          if (!isRecord(decrypted)) {
            noteDecryptFailure('file', remote)
            return
          }

          const decName = decrypted.name
          const decMime = decrypted.mime
          const decDataB64 = decrypted.dataB64
          if (
            typeof decName !== 'string' ||
            decName.length < 1 ||
            typeof decMime !== 'string' ||
            decMime.length < 1 ||
            typeof decDataB64 !== 'string' ||
            !isBase64(decDataB64) ||
            decodedB64ByteLength(decDataB64) > MAX_FILE_BYTES
          ) {
            noteDecryptFailure('file', remote)
            return
          }

          name = decName
          mime = decMime
          dataB64 = decDataB64
        } else if (
          typeof valid.name === 'string' &&
          valid.name.length > 0 &&
          typeof valid.mime === 'string' &&
          valid.mime.length > 0 &&
          typeof valid.dataB64 === 'string'
        ) {
          name = valid.name
          mime = valid.mime
          dataB64 = valid.dataB64
        }

        if (!name || !mime || !dataB64) return

        const fileId = randomUUID()
        pushInbox({
          ts: valid.ts,
          kind: 'file',
          direction: 'in',
          from: remote,
          to: selfId,
          msgId: valid.id,
          nick: valid.nick,
          fileName: name,
          mime,
          size: decodedB64ByteLength(dataB64),
          fileId
        })
        broadcastWs(wsClients, 'file', {
          fileId,
          from: remote,
          nick: valid.nick,
          ts: valid.ts,
          name,
          mime,
          dataB64
        })
        console.log(`[FILE] ${valid.nick} (${formatPeerShort(remote)}): ${name}`)
        sendReceipt(remote, valid.id, 'delivered').catch(() => {})
        return
      }

      if (valid.type === 'signal') {
        broadcastWs(wsClients, 'call-signal', {
          from: remote,
          nick: valid.nick,
          ts: valid.ts,
          callType: valid.callType,
          signalType: valid.signalType,
          data: valid.data
        })

        if (valid.signalType === 'offer') {
          pushSystem(`Incoming ${valid.callType} call offer from ${valid.nick} (${formatPeerShort(remote)})`)
        }
        if (valid.signalType === 'hangup') {
          pushSystem(`${valid.nick} (${formatPeerShort(remote)}) ended the call`)
        }
        return
      }

      if (valid.type === 'typing') {
        broadcastWs(wsClients, 'typing', {
          from: remote,
          nick: valid.nick,
          isTyping: valid.isTyping,
          ts: valid.ts
        })
        return
      }

      if (valid.type === 'receipt') {
        updateOutboundMessageStatus(valid.msgId, valid.status, remote)
        if (valid.status === 'read') {
          debug(`Read receipt from ${remote} for ${valid.msgId}`)
        }
      }
    } catch (err) {
      debug('DM handler error', err)
    }
  })

  node.addEventListener('peer:discovery', (evt: any) => {
    const id = evt.detail?.id?.toString?.() ?? ''
    if (id) {
      node.dial(evt.detail.id).catch(() => {})
      sendKeyExchange(id).catch(() => {})
    }
  })

  node.addEventListener('peer:connect', (evt: any) => {
    const id = evt.detail?.remotePeer?.toString?.() ?? evt.detail?.toString?.() ?? ''
    if (id) {
      console.log(`[connect] ${formatPeerShort(id)}`)
      publishPeers()
      publishE2eState()
      publishWallet()
      publishMarket()
      sendKeyExchange(id).catch(() => {})
      pushSystem(`Connected: ${id}`)
    }
  })

  node.addEventListener('peer:disconnect', (evt: any) => {
    const id = evt.detail?.remotePeer?.toString?.() ?? evt.detail?.toString?.() ?? ''
    if (id) {
      console.log(`[disconnect] ${formatPeerShort(id)}`)
      publishPeers()
      publishE2eState()
      publishWallet()
      publishMarket()
      pushSystem(`Disconnected: ${id}`)
    }
  })

  await node.start()

  await pubsub.subscribe(args.topic)

  pubsub.addEventListener('message', (evt: any) => {
    try {
      const msg = evt.detail
      const data = toUint8Array(msg?.data)
      if (!data) return

      const parsed = JSON.parse(decoder.decode(data))
      const valid = validateMsg(parsed)
      if (!valid) return
      if (valid.from === selfId) return
      trackPeerNick(valid.from, valid.nick)

      if (valid.type === 'chat') {
        let text: string | null = null
        if (valid.encPeers) {
          const recipientPayload = valid.encPeers[selfId]
          if (!recipientPayload) return
          const decrypted = decryptPeerPayload(valid.from, recipientPayload)
          if (!isRecord(decrypted) || typeof decrypted.text !== 'string' || decrypted.text.length < 1) {
            noteDecryptFailure('chat', valid.from)
            return
          }
          text = decrypted.text
        } else if (valid.enc) {
          const decrypted = decryptPeerPayload(valid.from, valid.enc)
          if (!isRecord(decrypted) || typeof decrypted.text !== 'string' || decrypted.text.length < 1) {
            noteDecryptFailure('chat', valid.from)
            return
          }
          text = decrypted.text
        } else if (typeof valid.text === 'string' && valid.text.length > 0) {
          text = valid.text
        }
        if (!text) return

        pushInbox({
          ts: valid.ts,
          kind: 'chat',
          direction: 'in',
          from: valid.from,
          nick: valid.nick,
          text
        })
        console.log(`[${new Date(valid.ts).toLocaleTimeString()}] ${valid.nick}: ${text}`)
      }

      if (valid.type === 'location') {
        let lat: number | null = null
        let lon: number | null = null
        let accuracy: number | undefined

        if (valid.encPeers) {
          const recipientPayload = valid.encPeers[selfId]
          if (!recipientPayload) return
          const decrypted = decryptPeerPayload(valid.from, recipientPayload)
          if (!isRecord(decrypted)) {
            noteDecryptFailure('location', valid.from)
            return
          }

          const decLat = decrypted.lat
          const decLon = decrypted.lon
          const decAccuracy = decrypted.accuracy

          if (
            typeof decLat !== 'number' ||
            !Number.isFinite(decLat) ||
            decLat < -90 ||
            decLat > 90 ||
            typeof decLon !== 'number' ||
            !Number.isFinite(decLon) ||
            decLon < -180 ||
            decLon > 180 ||
            (decAccuracy !== undefined &&
              (typeof decAccuracy !== 'number' || !Number.isFinite(decAccuracy) || decAccuracy < 0))
          ) {
            noteDecryptFailure('location', valid.from)
            return
          }

          lat = decLat
          lon = decLon
          accuracy = decAccuracy
        } else if (valid.enc) {
          const decrypted = decryptPeerPayload(valid.from, valid.enc)
          if (!isRecord(decrypted)) {
            noteDecryptFailure('location', valid.from)
            return
          }

          const decLat = decrypted.lat
          const decLon = decrypted.lon
          const decAccuracy = decrypted.accuracy

          if (
            typeof decLat !== 'number' ||
            !Number.isFinite(decLat) ||
            decLat < -90 ||
            decLat > 90 ||
            typeof decLon !== 'number' ||
            !Number.isFinite(decLon) ||
            decLon < -180 ||
            decLon > 180 ||
            (decAccuracy !== undefined &&
              (typeof decAccuracy !== 'number' || !Number.isFinite(decAccuracy) || decAccuracy < 0))
          ) {
            noteDecryptFailure('location', valid.from)
            return
          }

          lat = decLat
          lon = decLon
          accuracy = decAccuracy
        } else if (typeof valid.lat === 'number' && typeof valid.lon === 'number') {
          lat = valid.lat
          lon = valid.lon
          accuracy = valid.accuracy
        }

        if (lat == null || lon == null) return

        pushInbox({
          ts: valid.ts,
          kind: 'location',
          direction: 'in',
          from: valid.from,
          nick: valid.nick,
          lat,
          lon,
          ...(accuracy != null ? { accuracy } : {})
        })

        const acc = accuracy != null ? ` ±${accuracy}m` : ''
        console.log(
          `[${new Date(valid.ts).toLocaleTimeString()}] ${valid.nick} shared location: ${lat}, ${lon}${acc}`
        )
      }

      if (valid.type === 'market-listing') {
        upsertListing(valid)
        publishMarket()
        console.log(`[LISTING] ${valid.nick}: ${valid.title} (${valid.price} tokens)`)
      }
    } catch (err) {
      debug('pubsub message parse error', err)
    }
  })

  const publicDir = path.resolve(process.cwd(), 'public')
  const uiServer = createServer((req, res) => serveStatic(publicDir, req, res))
  const wss = new WebSocketServer({ server: uiServer, path: '/ws' })

  const sendState = (ws: WebSocket) => {
    sendWs(ws, 'state', {
      selfId,
      nick,
      topic: args.topic,
      peers: getConnectedPeers(),
      inbox,
      multiaddrs: getMultiaddrs(),
      peerNicks: getPeerNicks(),
      e2e: getE2eState(),
      wallet: getWalletState(),
      market: getMarketState()
    })
  }

  wss.on('connection', (ws) => {
    wsClients.add(ws)
    sendState(ws)

    ws.on('message', async (raw) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8')
        const msg = JSON.parse(text)
        if (!isRecord(msg) || msg.type !== 'cmd' || typeof msg.cmd !== 'string') return

        const cmd = msg.cmd

        if (cmd === 'set-nick') {
          const n = msg.nick
          if (typeof n !== 'string' || n.trim().length < 1) throw new Error('Invalid nick')
          nick = n.trim()
          publishNick()
          pushSystem(`Nick changed to ${nick}`)
          return
        }

        if (cmd === 'send-chat') {
          const text = msg.text
          if (typeof text !== 'string' || text.trim().length < 1) throw new Error('Message is empty')
          await sendChat(text)
          return
        }

        if (cmd === 'send-dm') {
          const target = msg.target
          const text = msg.text
          if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
          if (typeof text !== 'string' || text.trim().length < 1) throw new Error('Message is empty')
          await sendDm(target, text)
          return
        }

        if (cmd === 'typing') {
          const target = msg.target
          const isTyping = msg.isTyping
          if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
          if (typeof isTyping !== 'boolean') throw new Error('Invalid typing flag')
          await sendTyping(target, isTyping)
          return
        }

        if (cmd === 'mark-read') {
          const target = msg.target
          const msgIds = msg.msgIds
          if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
          if (!Array.isArray(msgIds)) throw new Error('Invalid msgIds')

          const uniq = new Set<string>()
          for (const id of msgIds) {
            if (typeof id === 'string' && id.length > 0) uniq.add(id)
          }

          for (const id of uniq) {
            await sendReceipt(target, id, 'read')
          }
          return
        }

        if (cmd === 'send-file') {
          const target = msg.target
          const name = msg.name
          const mime = msg.mime
          const dataB64 = msg.dataB64
          if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
          if (typeof name !== 'string' || name.length < 1) throw new Error('Invalid file name')
          if (typeof mime !== 'string' || mime.length < 1) throw new Error('Invalid file mime')
          if (typeof dataB64 !== 'string' || dataB64.length < 1) throw new Error('Invalid file payload')
          await sendFile(target, name, mime, dataB64)
          return
        }

        if (cmd === 'share-location') {
          const lat = Number(msg.lat)
          const lon = Number(msg.lon)
          const accuracy = msg.accuracy != null ? Number(msg.accuracy) : undefined
          await sendLocation(lat, lon, accuracy)
          return
        }

        if (cmd === 'dial') {
          const target = msg.target
          if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
          await dialTarget(target)
          publishPeers()
          pushSystem(`Dialed ${target}`)
          return
        }

        if (cmd === 'clear-inbox') {
          inbox.splice(0, inbox.length)
          broadcastWs(wsClients, 'inbox-cleared', null)
          return
        }

        if (cmd === 'call-signal') {
          const target = msg.target
          const callType = msg.callType
          const signalType = msg.signalType
          const data = msg.data

          if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
          if (callType !== 'audio' && callType !== 'video') throw new Error('Invalid callType')
          if (signalType !== 'offer' && signalType !== 'answer' && signalType !== 'ice' && signalType !== 'hangup') {
            throw new Error('Invalid signalType')
          }

          await sendSignal(target, callType, signalType, data)
          return
        }

        if (cmd === 'create-listing') {
          const title = msg.title
          const description = msg.description
          const price = Number(msg.price)
          const lat = Number(msg.lat)
          const lon = Number(msg.lon)

          if (typeof title !== 'string' || title.trim().length < 1) throw new Error('Invalid listing title')
          if (description !== undefined && typeof description !== 'string') throw new Error('Invalid listing description')
          if (!Number.isFinite(price) || price <= 0) throw new Error('Invalid listing price')
          if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error('Invalid latitude')
          if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new Error('Invalid longitude')

          await publishListing(title, typeof description === 'string' ? description : '', price, lat, lon)
          return
        }

        if (cmd === 'place-bid') {
          const listingId = msg.listingId
          const amount = Number(msg.amount)
          const note = msg.note
          if (typeof listingId !== 'string' || listingId.length < 1) throw new Error('Invalid listingId')
          if (!Number.isFinite(amount) || amount <= 0) throw new Error('Invalid bid amount')
          if (note !== undefined && typeof note !== 'string') throw new Error('Invalid bid note')
          await placeBid(listingId, amount, typeof note === 'string' ? note : undefined)
          return
        }

        if (cmd === 'decide-bid') {
          const listingId = msg.listingId
          const bidId = msg.bidId
          const decision = msg.decision
          if (typeof listingId !== 'string' || listingId.length < 1) throw new Error('Invalid listingId')
          if (typeof bidId !== 'string' || bidId.length < 1) throw new Error('Invalid bidId')
          if (decision !== 'accepted' && decision !== 'rejected') throw new Error('Invalid decision')
          await decideBid(listingId, bidId, decision)
          return
        }

        if (cmd === 'mark-work-done') {
          const listingId = msg.listingId
          const bidId = msg.bidId
          const note = msg.note
          if (typeof listingId !== 'string' || listingId.length < 1) throw new Error('Invalid listingId')
          if (typeof bidId !== 'string' || bidId.length < 1) throw new Error('Invalid bidId')
          if (note !== undefined && typeof note !== 'string') throw new Error('Invalid note')
          await markWorkDone(listingId, bidId, typeof note === 'string' ? note : undefined)
          return
        }

        if (cmd === 'release-payment') {
          const listingId = msg.listingId
          const bidId = msg.bidId
          const amount = Number(msg.amount)
          if (typeof listingId !== 'string' || listingId.length < 1) throw new Error('Invalid listingId')
          if (typeof bidId !== 'string' || bidId.length < 1) throw new Error('Invalid bidId')
          if (!Number.isFinite(amount) || amount <= 0) throw new Error('Invalid amount')
          await releasePayment(listingId, bidId, amount)
          return
        }

        if (cmd === 'request-mint') {
          const target = msg.target
          if (typeof target !== 'string' || target.length < 1) throw new Error('Invalid target')
          await requestMintFromPeer(target)
          return
        }

        if (cmd === 'respond-mint-request') {
          const requestId = msg.requestId
          const requester = msg.requester
          const approve = msg.approve
          if (typeof requestId !== 'string' || requestId.length < 1) throw new Error('Invalid requestId')
          if (typeof requester !== 'string' || requester.length < 1) throw new Error('Invalid requester')
          if (typeof approve !== 'boolean') throw new Error('Invalid approve flag')
          await respondMintRequest(requestId, requester, approve)
          return
        }

        if (cmd === 'regenerate-peer-id') {
          const newPeerId = await createEd25519PeerId()
          const protobuf = exportToProtobuf(newPeerId)
          const file = path.join(args.dataDir, 'peer-id.json')
          fs.writeFileSync(
            file,
            JSON.stringify({ peerIdProtobufB64: Buffer.from(protobuf).toString('base64') }, null, 2),
            'utf8'
          )
          const newId = newPeerId.toString()
          broadcastWs(wsClients, 'peer-id-regenerated', { newPeerId: newId })
          pushSystem(`Peer ID regenerated to ${newId}. Restarting...`)
          console.log(`Peer ID regenerated: ${newId}. Restarting process...`)

          // Graceful restart: close connections then exit (process manager restarts)
          setTimeout(async () => {
            await shutdown()
            process.exit(0)
          }, 500)
          return
        }

        if (cmd === 'get-state') {
          sendState(ws)
          return
        }
      } catch (err: any) {
        sendWs(ws, 'error', { message: err?.message ?? String(err) })
      }
    })

    ws.on('close', () => {
      wsClients.delete(ws)
    })
  })

  await new Promise<void>((resolve, reject) => {
    uiServer.once('error', reject)
    uiServer.listen(args.uiPort, args.uiHost, () => resolve())
  })

  console.log(`PeerId: ${selfId}`)
  console.log('Listening on:')
  for (const a of node.getMultiaddrs()) {
    console.log(`  ${a.toString()}`)
  }
  if (args.bootstrap.length) {
    console.log('Bootstrap:')
    args.bootstrap.forEach((b) => console.log(`  ${b}`))

    for (const ma of args.bootstrap) {
      node.dial(ma as any).catch(() => {})
    }
  }

  const uiUrlHost = args.uiHost === '0.0.0.0' ? '127.0.0.1' : args.uiHost
  console.log(`Topic: ${args.topic}`)
  console.log(`Web UI: http://${uiUrlHost}:${args.uiPort}`)
  console.log('Use /help in CLI, or open the Web UI.')

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return

    try {
      if (trimmed === '/help') {
        console.log('Commands:')
        console.log('  /nick <name>')
        console.log('  /msg <text>                   (broadcast)')
        console.log('  /dm <peerId|multiaddr> <text> (direct)')
        console.log('  /dial <peerId|multiaddr>      (connect)')
        console.log('  /loc <lat> <lon> [accuracy]')
        console.log('  /rekey [peerId|multiaddr]')
        console.log('  /list <price> <lat> <lon> <title>')
        console.log('  /bid <listingId> <amount> [note]')
        console.log('  /decide <listingId> <bidId> <accepted|rejected>')
        console.log('  /done <listingId> <bidId> [note]')
        console.log('  /pay <listingId> <bidId> <amount>')
        console.log('  /mint <peerId|multiaddr>')
        console.log('  /wallet')
        console.log('  /market')
        console.log('  /inbox [n]')
        console.log('  /clearinbox')
        console.log('  /peers')
        console.log('  /help')
        return
      }

      if (trimmed.startsWith('/nick ')) {
        const n = trimmed.slice(6).trim()
        if (n.length < 1) {
          console.log('Usage: /nick <name>')
          return
        }
        nick = n
        publishNick()
        console.log(`Nick set to: ${nick}`)
        return
      }

      if (trimmed === '/peers') {
        const peers = getConnectedPeers()
        if (!peers.length) {
          console.log('(no connected peers)')
        } else {
          console.log('Connected peers:')
          peers.forEach((p) => console.log(`  ${p}`))
        }
        return
      }

      if (trimmed === '/clearinbox') {
        inbox.splice(0, inbox.length)
        broadcastWs(wsClients, 'inbox-cleared', null)
        console.log('(inbox cleared)')
        return
      }

      if (trimmed === '/inbox' || trimmed.startsWith('/inbox ')) {
        const nStr = trimmed === '/inbox' ? '' : trimmed.slice(7).trim()
        const n = nStr ? Number(nStr) : 20
        const count = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), INBOX_MAX) : 20
        const start = Math.max(0, inbox.length - count)
        const slice = inbox.slice(start)
        if (!slice.length) {
          console.log('(inbox empty)')
        } else {
          console.log(`Inbox (last ${slice.length}/${inbox.length}):`)
          for (const item of slice) console.log(`  ${formatInboxItem(item)}`)
        }
        return
      }

      if (trimmed.startsWith('/dial ')) {
        const target = trimmed.slice(6).trim()
        if (!target) {
          console.log('Usage: /dial <peerId|multiaddr>')
          return
        }
        await dialTarget(target)
        console.log('(dialed)')
        return
      }

      if (trimmed.startsWith('/dm ')) {
        const rest = trimmed.slice(4).trim()
        const firstSpace = rest.indexOf(' ')
        if (firstSpace <= 0) {
          console.log('Usage: /dm <peerId|multiaddr> <text>')
          return
        }

        const target = rest.slice(0, firstSpace).trim()
        const text = rest.slice(firstSpace + 1)
        if (!text) {
          console.log('Usage: /dm <peerId|multiaddr> <text>')
          return
        }

        await sendDm(target, text)
        console.log('(dm sent)')
        return
      }

      if (trimmed.startsWith('/loc ')) {
        const parts = trimmed.split(/\s+/)
        if (parts.length < 3) {
          console.log('Usage: /loc <lat> <lon> [accuracy]')
          return
        }
        const lat = Number(parts[1])
        const lon = Number(parts[2])
        const accuracy = parts[3] != null ? Number(parts[3]) : undefined
        await sendLocation(lat, lon, accuracy)
        console.log('(location sent)')
        return
      }

      if (trimmed === '/rekey' || trimmed.startsWith('/rekey ')) {
        const target = trimmed === '/rekey' ? '' : trimmed.slice(7).trim()
        if (target) {
          await sendKeyExchange(target, true)
          console.log('(handshake sent)')
          return
        }
        const peers = getConnectedPeers()
        if (!peers.length) {
          console.log('(no connected peers)')
          return
        }
        for (const peer of peers) {
          await sendKeyExchange(peer, true).catch(() => {})
        }
        console.log('(handshake sent to connected peers)')
        return
      }

      if (trimmed === '/wallet') {
        console.log(`Wallet balance: ${walletBalance}`)
        console.log(`Self-minted: ${mintedSelf}/${TOKEN_SELF_MINT_MAX}`)
        console.log(`Pending mint request: ${outgoingMintRequest ? 'yes' : 'no'}`)
        return
      }

      if (trimmed === '/market') {
        const allListings = Array.from(listings.values()).sort((a, b) => b.ts - a.ts)
        if (!allListings.length) {
          console.log('(no listings)')
          return
        }
        for (const listing of allListings) {
          console.log(
            `[${listing.listingId}] ${listing.title} | ${listing.price} token(s) | ${listing.status} | owner ${formatPeerShort(listing.owner)}`
          )
          const lbids = getListingBids(listing.listingId).sort((a, b) => b.ts - a.ts)
          for (const bid of lbids) {
            console.log(
              `  - bid ${bid.bidId}: ${bid.amount} token(s) by ${formatPeerShort(bid.bidder)} (${bid.status})`
            )
          }
        }
        return
      }

      if (trimmed.startsWith('/list ')) {
        const rest = trimmed.slice(6).trim()
        const parts = rest.split(/\s+/)
        if (parts.length < 4) {
          console.log('Usage: /list <price> <lat> <lon> <title>')
          return
        }
        const price = Number(parts[0])
        const lat = Number(parts[1])
        const lon = Number(parts[2])
        const title = parts.slice(3).join(' ').trim()
        if (!title) {
          console.log('Usage: /list <price> <lat> <lon> <title>')
          return
        }
        await publishListing(title, '', price, lat, lon)
        console.log('(listing published)')
        return
      }

      if (trimmed.startsWith('/bid ')) {
        const rest = trimmed.slice(5).trim()
        const parts = rest.split(/\s+/)
        if (parts.length < 2) {
          console.log('Usage: /bid <listingId> <amount> [note]')
          return
        }
        const listingId = parts[0]
        const amount = Number(parts[1])
        const note = parts.slice(2).join(' ').trim()
        await placeBid(listingId, amount, note || undefined)
        console.log('(bid sent)')
        return
      }

      if (trimmed.startsWith('/decide ')) {
        const parts = trimmed.split(/\s+/)
        if (parts.length < 4) {
          console.log('Usage: /decide <listingId> <bidId> <accepted|rejected>')
          return
        }
        const listingId = parts[1]
        const bidId = parts[2]
        const decision = parts[3]
        if (decision !== 'accepted' && decision !== 'rejected') {
          console.log('Decision must be accepted or rejected')
          return
        }
        await decideBid(listingId, bidId, decision)
        console.log(`(bid ${decision})`)
        return
      }

      if (trimmed.startsWith('/done ')) {
        const rest = trimmed.slice(6).trim()
        const parts = rest.split(/\s+/)
        if (parts.length < 2) {
          console.log('Usage: /done <listingId> <bidId> [note]')
          return
        }
        const listingId = parts[0]
        const bidId = parts[1]
        const note = parts.slice(2).join(' ').trim()
        await markWorkDone(listingId, bidId, note || undefined)
        console.log('(work marked done)')
        return
      }

      if (trimmed.startsWith('/pay ')) {
        const parts = trimmed.split(/\s+/)
        if (parts.length < 4) {
          console.log('Usage: /pay <listingId> <bidId> <amount>')
          return
        }
        const listingId = parts[1]
        const bidId = parts[2]
        const amount = Number(parts[3])
        await releasePayment(listingId, bidId, amount)
        console.log('(payment released)')
        return
      }

      if (trimmed.startsWith('/mint ')) {
        const target = trimmed.slice(6).trim()
        if (!target) {
          console.log('Usage: /mint <peerId|multiaddr>')
          return
        }
        await requestMintFromPeer(target)
        console.log('(mint request sent)')
        return
      }

      if (trimmed.startsWith('/msg ')) {
        const text = trimmed.slice(5)
        await sendChat(text)
        console.log('(sent)')
        return
      }

      console.log('Unknown command. Type /help')
    } catch (err: any) {
      console.log(err?.message ?? String(err))
    }
  })

  const closeServer = (server: Server) =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err)
        else resolve()
      })
    })

  const shutdown = async () => {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    try {
      flushPersistedState()
    } catch (err) {
      debug('persist state flush failed', err)
    }
    rl.close()
    for (const ws of wsClients) {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
    wss.close()
    await closeServer(uiServer)
    await node.stop()
  }

  let stopping = false
  const stopOnce = async () => {
    if (stopping) return
    stopping = true
    await shutdown()
    process.exit(0)
  }

  process.on('SIGINT', () => {
    stopOnce().catch((err) => {
      console.error(err)
      process.exit(1)
    })
  })
  process.on('SIGTERM', () => {
    stopOnce().catch((err) => {
      console.error(err)
      process.exit(1)
    })
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
