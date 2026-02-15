// Shared types used by both browser app and relay server

export type EncryptedPayload = {
  v: 1
  alg: 'aes-256-gcm'
  iv: string
  ct: string
  tag: string
}

export type EncryptedPeerMap = Record<string, EncryptedPayload>

export type BaseMsg = {
  type: string
  from: string
  nick: string
  ts: number
}

export type ChatMsg = BaseMsg & { type: 'chat'; text?: string; enc?: EncryptedPayload; encPeers?: EncryptedPeerMap }
export type DmMsg = BaseMsg & { type: 'dm'; id: string; to: string; text?: string; enc?: EncryptedPayload }
export type FileMsg = BaseMsg & {
  type: 'file'; id: string; to: string
  name?: string; mime?: string; dataB64?: string; enc?: EncryptedPayload
}

export type SignalType = 'offer' | 'answer' | 'ice' | 'hangup'
export type CallType = 'audio' | 'video'
export type SignalMsg = BaseMsg & {
  type: 'signal'; to: string; callType: CallType; signalType: SignalType; data?: unknown
}

export type TypingMsg = BaseMsg & { type: 'typing'; to: string; isTyping: boolean }
export type ReceiptStatus = 'delivered' | 'read'
export type ReceiptMsg = BaseMsg & { type: 'receipt'; to: string; msgId: string; status: ReceiptStatus }

export type LocationMsg = BaseMsg & {
  type: 'location'; lat?: number; lon?: number; accuracy?: number
  enc?: EncryptedPayload; encPeers?: EncryptedPeerMap
}

export type KeyExchangeMsg = BaseMsg & { type: 'keyx'; to: string; pubKey: string }

export type MarketListingMsg = BaseMsg & {
  type: 'market-listing'; listingId: string; title: string
  description: string; price: number; lat: number; lon: number
}

export type MarketBidMsg = BaseMsg & {
  type: 'market-bid'; to: string; listingId: string; bidId: string; amount: number; note?: string
}

export type BidDecision = 'accepted' | 'rejected'
export type MarketBidDecisionMsg = BaseMsg & {
  type: 'market-bid-decision'; to: string; listingId: string; bidId: string; decision: BidDecision
}

export type MarketWorkDoneMsg = BaseMsg & {
  type: 'market-work-done'; to: string; listingId: string; bidId: string; note?: string
}

export type TokenMintRequestMsg = BaseMsg & {
  type: 'token-mint-request'; to: string; requestId: string
  requesterPubKey: string; nonce: string; tokenIndex: number
}

export type TokenMintApprovalMsg = BaseMsg & {
  type: 'token-mint-approval'; to: string; requestId: string
  requesterPubKey: string; tokenIndex: number; approved: boolean
  approverPubKey: string; signature?: string; reason?: string
}

export type TokenTransferMsg = BaseMsg & {
  type: 'token-transfer'; to: string; txId: string; listingId: string
  bidId: string; amount: number; fromPubKey: string; signature: string
}

export type AnyMsg =
  | ChatMsg | DmMsg | LocationMsg | FileMsg | SignalMsg
  | TypingMsg | ReceiptMsg | KeyExchangeMsg
  | MarketListingMsg | MarketBidMsg | MarketBidDecisionMsg
  | MarketWorkDoneMsg | TokenMintRequestMsg | TokenMintApprovalMsg | TokenTransferMsg

export type InboxItem = {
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

export type ListingStatus = 'open' | 'assigned' | 'work-done' | 'paid'
export type MarketBidStatus = 'pending' | 'accepted' | 'rejected'

export type MarketListing = {
  listingId: string; owner: string; ownerNick: string
  title: string; description: string; price: number
  lat: number; lon: number; ts: number; status: ListingStatus
  acceptedBidId?: string; workerId?: string; workerNick?: string
}

export type MarketBid = {
  bidId: string; listingId: string; amount: number; note?: string
  bidder: string; bidderNick: string; owner: string
  ts: number; status: MarketBidStatus
}

export type PendingMintRequest = {
  requestId: string; requester: string; requesterNick: string
  requesterPubKey: string; nonce: string; tokenIndex: number; ts: number
}

export type OutgoingMintRequest = {
  requestId: string; approver: string; requesterPubKey: string
  nonce: string; tokenIndex: number
}

export type PersistedAppState = {
  version: number; peerId: string; walletBalance: number; mintedSelf: number
  peerTokenPubKeys: Record<string, string>; seenTokenTransfers: string[]
  listings: MarketListing[]; bids: MarketBid[]
  incomingMintRequests: PendingMintRequest[]
  outgoingMintRequest: OutgoingMintRequest | null
}

export const DM_PROTOCOL = '/ipv6-p2p-chat/dm/1.0.0'
export const GOSSIPSUB_TOPIC = 'p2p-chat'
export const E2E_VERSION = 1
export const E2E_ALGO = 'aes-256-gcm' as const
export const E2E_KEY_BYTES = 32
export const E2E_IV_BYTES = 12
export const E2E_TAG_BYTES = 16
export const E2E_SHARED_KEY_CONTEXT = 'ipv6-p2p-chat:e2e:x25519:v1'
export const MAX_FILE_BYTES = 8 * 1024 * 1024
export const MAX_ENCRYPTED_BYTES = 16 * 1024 * 1024
export const INBOX_MAX = 200
export const TOKEN_SELF_MINT_MAX = 100
export const E2E_PUBLIC_KEY_MAX_BYTES = 256
export const E2E_HANDSHAKE_MIN_INTERVAL_MS = 5_000
export const APP_STATE_VERSION = 1
