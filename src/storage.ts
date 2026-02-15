// IndexedDB persistence module — replaces Node.js filesystem operations
// Single database 'p2p-chat-db' with version 1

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

export type PersistedAppState = {
  version: number
  peerId: string
  walletBalance: number
  mintedSelf: number
  peerTokenPubKeys: Record<string, string>
  seenTokenTransfers: string[]
  listings: any[]
  bids: any[]
  incomingMintRequests: any[]
  outgoingMintRequest: any | null
}

const DB_NAME = 'p2p-chat-db'
const DB_VERSION = 1

const STORE_CONFIG = 'config'
const STORE_KEYS = 'keys'
const STORE_APP_STATE = 'app-state'
const STORE_INBOX = 'inbox'

let db: IDBDatabase | null = null

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)

    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(STORE_CONFIG)) {
        database.createObjectStore(STORE_CONFIG)
      }
      if (!database.objectStoreNames.contains(STORE_KEYS)) {
        database.createObjectStore(STORE_KEYS)
      }
      if (!database.objectStoreNames.contains(STORE_APP_STATE)) {
        database.createObjectStore(STORE_APP_STATE)
      }
      if (!database.objectStoreNames.contains(STORE_INBOX)) {
        database.createObjectStore(STORE_INBOX)
      }
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function getVal<T>(store: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'))
    const tx = db.transaction(store, 'readonly')
    const req = tx.objectStore(store).get(key)
    req.onsuccess = () => resolve(req.result as T | undefined)
    req.onerror = () => reject(req.error)
  })
}

function putVal(store: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'))
    const tx = db.transaction(store, 'readwrite')
    const req = tx.objectStore(store).put(value, key)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

function delVal(store: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'))
    const tx = db.transaction(store, 'readwrite')
    const req = tx.objectStore(store).delete(key)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

function clearStore(store: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'))
    const tx = db.transaction(store, 'readwrite')
    const req = tx.objectStore(store).clear()
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

// ── Public API ──

export async function initStorage(): Promise<void> {
  db = await openDb()
}

// Peer ID (protobuf bytes)

export async function getPeerId(): Promise<Uint8Array | null> {
  const val = await getVal<Uint8Array>(STORE_CONFIG, 'peer-id')
  return val instanceof Uint8Array ? val : null
}

export async function savePeerId(protobuf: Uint8Array): Promise<void> {
  await putVal(STORE_CONFIG, 'peer-id', protobuf)
}

// Nickname

export async function getNick(): Promise<string> {
  const val = await getVal<string>(STORE_CONFIG, 'nick')
  return typeof val === 'string' ? val : ''
}

export async function saveNick(nick: string): Promise<void> {
  await putVal(STORE_CONFIG, 'nick', nick)
}

// Topic

export async function getTopic(): Promise<string> {
  const val = await getVal<string>(STORE_CONFIG, 'topic')
  return typeof val === 'string' ? val : ''
}

export async function saveTopic(topic: string): Promise<void> {
  await putVal(STORE_CONFIG, 'topic', topic)
}

// E2E keys (X25519 — raw private + public bytes)

export async function getE2eKeys(): Promise<{ privateKey: Uint8Array; publicKey: Uint8Array } | null> {
  const val = await getVal<{ privateKey: Uint8Array; publicKey: Uint8Array }>(STORE_KEYS, 'e2e')
  if (
    val &&
    val.privateKey instanceof Uint8Array &&
    val.publicKey instanceof Uint8Array
  ) {
    return val
  }
  return null
}

export async function saveE2eKeys(keys: { privateKey: Uint8Array; publicKey: Uint8Array }): Promise<void> {
  await putVal(STORE_KEYS, 'e2e', keys)
}

// Token keys (Ed25519 — raw private + public bytes)

export async function getTokenKeys(): Promise<{ privateKey: Uint8Array; publicKey: Uint8Array } | null> {
  const val = await getVal<{ privateKey: Uint8Array; publicKey: Uint8Array }>(STORE_KEYS, 'token')
  if (
    val &&
    val.privateKey instanceof Uint8Array &&
    val.publicKey instanceof Uint8Array
  ) {
    return val
  }
  return null
}

export async function saveTokenKeys(keys: { privateKey: Uint8Array; publicKey: Uint8Array }): Promise<void> {
  await putVal(STORE_KEYS, 'token', keys)
}

// App state

export async function getAppState(): Promise<PersistedAppState | null> {
  const val = await getVal<PersistedAppState>(STORE_APP_STATE, 'state')
  return val && typeof val === 'object' && typeof val.version === 'number' ? val : null
}

export async function saveAppState(state: PersistedAppState): Promise<void> {
  await putVal(STORE_APP_STATE, 'state', state)
}

// Inbox

export async function getInbox(): Promise<InboxItem[]> {
  const val = await getVal<InboxItem[]>(STORE_INBOX, 'items')
  return Array.isArray(val) ? val : []
}

export async function saveInbox(items: InboxItem[]): Promise<void> {
  await putVal(STORE_INBOX, 'items', items)
}

export async function clearInbox(): Promise<void> {
  await delVal(STORE_INBOX, 'items')
}

// Clear everything

export async function clearAll(): Promise<void> {
  await Promise.all([
    clearStore(STORE_CONFIG),
    clearStore(STORE_KEYS),
    clearStore(STORE_APP_STATE),
    clearStore(STORE_INBOX),
  ])
}
