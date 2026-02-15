const wsProto = window.location.protocol === 'https:' ? 'wss' : 'ws'
const wsUrl = `${wsProto}://${window.location.host}/ws`
let ws = null
let wsReconnectTimer = null

const state = {
  selfId: '',
  nick: '',
  topic: '',
  peers: [],
  inbox: [],
  multiaddrs: [],
  peerNicks: {},
  e2e: { enabled: true, mode: 'public-key', securePeers: 0, connectedPeers: 0, fingerprint: '' },
  wallet: { balance: 0, mintedSelf: 0, maxSelfMint: 100, pendingMintRequest: false, tokenPubKey: '' },
  market: { listings: [], bids: [], pendingMintRequests: [] }
}

const fileUrlCache = new Map()
const unreadByChat = new Map()
const typingByPeer = new Map()
const readReceiptSent = new Set()

const CHAT_ROOM = 'room'

let selectedChatKey = null
let pendingOffer = null
let typingStopTimer = null
let typingTarget = null
let typingActive = false
let lastTypingSentAt = 0

let pc = null
let localStream = null
let remoteStream = null
let currentTarget = ''
let currentCallType = 'video'
let pendingFile = null
let searchFilter = ''
let marketFilter = { lat: null, lon: null, radiusKm: 30 }

// Avatar color palette
const AVATAR_COLORS = [
  '#e06055', '#e8855a', '#d4a940', '#6db56e', '#4aaf9f',
  '#5c99d6', '#7c6dd8', '#b567cf', '#d4638f', '#8d6e63'
]

function avatarColor(id) {
  if (!id) return AVATAR_COLORS[0]
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length]
}

function avatarInitial(nick, peerId) {
  if (nick && nick.length > 0) return nick[0].toUpperCase()
  if (peerId && peerId.length > 2) return peerId.slice(-2, -1).toUpperCase()
  return '?'
}

// ── Image Compression (lossless PNG re-encode, strips metadata, downscales large images) ──

const MAX_IMAGE_DIM = 1920

function compressImage(file) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      resolve(file)
      return
    }

    const img = new Image()
    const url = URL.createObjectURL(file)

    img.onload = () => {
      URL.revokeObjectURL(url)

      let w = img.naturalWidth
      let h = img.naturalHeight

      // Downscale if too large (preserving aspect ratio)
      if (w > MAX_IMAGE_DIM || h > MAX_IMAGE_DIM) {
        const scale = Math.min(MAX_IMAGE_DIM / w, MAX_IMAGE_DIM / h)
        w = Math.round(w * scale)
        h = Math.round(h * scale)
      }

      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0, w, h)

      // Try WebP lossless first (better compression), fall back to PNG
      const tryFormat = (formats, idx) => {
        if (idx >= formats.length) {
          // All formats tried, use original
          resolve(file)
          return
        }

        const { mime, quality } = formats[idx]
        canvas.toBlob(
          (blob) => {
            if (!blob) {
              tryFormat(formats, idx + 1)
              return
            }

            // Use compressed version if smaller than original
            if (blob.size < file.size) {
              const ext = mime === 'image/webp' ? '.webp' : '.png'
              const name = file.name.replace(/\.[^.]+$/, '') + ext
              resolve(new File([blob], name, { type: mime }))
            } else if (idx + 1 < formats.length) {
              tryFormat(formats, idx + 1)
            } else {
              resolve(file)
            }
          },
          mime,
          quality
        )
      }

      tryFormat(
        [
          { mime: 'image/webp', quality: 1.0 },
          { mime: 'image/png', quality: undefined }
        ],
        0
      )
    }

    img.onerror = () => {
      URL.revokeObjectURL(url)
      resolve(file) // fallback to original on error
    }

    img.src = url
  })
}

// ── Google Maps helpers ──

function googleMapsLink(lat, lon) {
  return `https://www.google.com/maps?q=${lat},${lon}`
}

function googleMapsDirectionsLink(lat, lon) {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`
}

const el = {
  statusLine: document.getElementById('statusLine'),
  nickInput: document.getElementById('nickInput'),
  saveNickBtn: document.getElementById('saveNickBtn'),
  selfPeerId: document.getElementById('selfPeerId'),
  selfAvatar: document.getElementById('selfAvatar'),
  regenPeerIdBtn: document.getElementById('regenPeerIdBtn'),

  settingsOverlay: document.getElementById('settingsOverlay'),
  settingsBtn: document.getElementById('settingsBtn'),
  closeSettingsBtn: document.getElementById('closeSettingsBtn'),
  newChatBtn: document.getElementById('newChatBtn'),
  clearInboxBtn: document.getElementById('clearInboxBtn'),

  sidebar: document.getElementById('sidebar'),
  searchInput: document.getElementById('searchInput'),
  chatList: document.getElementById('chatList'),

  chatArea: document.getElementById('chatArea'),
  emptyState: document.getElementById('emptyState'),
  activeChat: document.getElementById('activeChat'),
  backBtn: document.getElementById('backBtn'),

  chatHeaderInfo: document.getElementById('chatHeaderInfo'),
  chatHeaderActions: document.getElementById('chatHeaderActions'),
  chatAvatar: document.getElementById('chatAvatar'),
  threadTitle: document.getElementById('threadTitle'),
  threadSubtitle: document.getElementById('threadSubtitle'),
  inboxList: document.getElementById('inboxList'),

  chatInput: document.getElementById('chatInput'),
  sendChatBtn: document.getElementById('sendChatBtn'),

  attachBtn: document.getElementById('attachBtn'),
  attachMenu: document.getElementById('attachMenu'),
  attachImageBtn: document.getElementById('attachImageBtn'),
  attachFileBtn: document.getElementById('attachFileBtn'),
  attachLocBtn: document.getElementById('attachLocBtn'),

  fileInput: document.getElementById('fileInput'),
  imageInput: document.getElementById('imageInput'),
  filePreview: document.getElementById('filePreview'),
  filePreviewName: document.getElementById('filePreviewName'),
  cancelFileBtn: document.getElementById('cancelFileBtn'),

  targetInput: document.getElementById('targetInput'),
  dialBtn: document.getElementById('dialBtn'),
  e2eStatus: document.getElementById('e2eStatus'),
  walletBalance: document.getElementById('walletBalance'),
  walletMinted: document.getElementById('walletMinted'),
  walletPendingMint: document.getElementById('walletPendingMint'),
  tokenPubKey: document.getElementById('tokenPubKey'),
  mintTargetInput: document.getElementById('mintTargetInput'),
  mintRequestBtn: document.getElementById('mintRequestBtn'),
  mintRequestsList: document.getElementById('mintRequestsList'),
  listingTitleInput: document.getElementById('listingTitleInput'),
  listingDescInput: document.getElementById('listingDescInput'),
  listingPriceInput: document.getElementById('listingPriceInput'),
  listingLatInput: document.getElementById('listingLatInput'),
  listingLonInput: document.getElementById('listingLonInput'),
  createListingBtn: document.getElementById('createListingBtn'),
  discoverLatInput: document.getElementById('discoverLatInput'),
  discoverLonInput: document.getElementById('discoverLonInput'),
  discoverRadiusInput: document.getElementById('discoverRadiusInput'),
  discoverUseMyLocBtn: document.getElementById('discoverUseMyLocBtn'),
  marketListingsList: document.getElementById('marketListingsList'),
  peersList: document.getElementById('peersList'),

  voiceCallBtn: document.getElementById('voiceCallBtn'),
  videoCallBtn: document.getElementById('videoCallBtn'),

  callOverlay: document.getElementById('callOverlay'),
  callAvatar: document.getElementById('callAvatar'),
  callPeerName: document.getElementById('callPeerName'),
  callStatus: document.getElementById('callStatus'),
  hangupBtn: document.getElementById('hangupBtn'),
  localVideo: document.getElementById('localVideo'),
  remoteVideo: document.getElementById('remoteVideo'),

  incomingCall: document.getElementById('incomingCall'),
  incomingCallText: document.getElementById('incomingCallText'),
  acceptCallBtn: document.getElementById('acceptCallBtn'),
  rejectCallBtn: document.getElementById('rejectCallBtn'),

  locationModal: document.getElementById('locationModal'),
  closeLocModalBtn: document.getElementById('closeLocModalBtn'),
  autoLocBtn: document.getElementById('autoLocBtn'),
  latInput: document.getElementById('latInput'),
  lonInput: document.getElementById('lonInput'),
  accInput: document.getElementById('accInput'),
  sendLocBtn: document.getElementById('sendLocBtn'),

  shareQrBtn: document.getElementById('shareQrBtn'),
  copyAddrBtn: document.getElementById('copyAddrBtn'),
  qrModal: document.getElementById('qrModal'),
  closeQrModalBtn: document.getElementById('closeQrModalBtn'),
  qrCanvas: document.getElementById('qrCanvas'),
  qrAddrText: document.getElementById('qrAddrText'),
  qrCopyBtn: document.getElementById('qrCopyBtn')
}

// ── Helpers ──

function shortPeer(id) {
  if (!id || typeof id !== 'string') return '-'
  return id.length > 16 ? `${id.slice(0, 6)}...${id.slice(-4)}` : id
}

function setStatus(text) {
  el.statusLine.textContent = text
}

function sendCmd(cmd, payload = {}) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setStatus('Socket is not connected')
    return
  }
  ws.send(JSON.stringify({ type: 'cmd', cmd, ...payload }))
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

function asFiniteNumber(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371
  const toRad = (d) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function formatWhen(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function formatDate(ts) {
  const d = new Date(ts)
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)

  if (d.toDateString() === today.toDateString()) return 'Today'
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
}

function peerKey(peerId) {
  return `peer:${peerId}`
}

function keyToPeer(chatKey) {
  if (!chatKey?.startsWith?.('peer:')) return null
  return chatKey.slice(5)
}

function isPeerOnline(peerId) {
  return state.peers.includes(peerId)
}

function typingInfoForPeer(peerId) {
  const info = typingByPeer.get(peerId)
  if (!info) return null
  if (Date.now() > info.expiresAt) {
    typingByPeer.delete(peerId)
    return null
  }
  return info
}

function statusTick(status) {
  if (status === 'read') return { mark: '\u2713\u2713', cls: 'read' }
  if (status === 'delivered') return { mark: '\u2713\u2713', cls: 'delivered' }
  return { mark: '\u2713', cls: 'sent' }
}

function previewText(item) {
  if (!item) return ''
  if (item.kind === 'chat' || item.kind === 'dm' || item.kind === 'system') return item.text ?? ''
  if (item.kind === 'location') return '\uD83D\uDCCD Location shared \u00B7 Google Maps'
  if (item.kind === 'file') {
    const name = item.fileName ?? 'file'
    if (item.mime && item.mime.startsWith('image/')) return '\uD83D\uDDBC\uFE0F ' + name
    return '\uD83D\uDCC4 ' + name
  }
  return ''
}

function b64ToBlobUrl(dataB64, mime) {
  const raw = atob(dataB64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return URL.createObjectURL(new Blob([bytes], { type: mime }))
}

function isRoomMessage(item) {
  return item.kind === 'chat' || item.kind === 'location' || item.kind === 'system'
}

function itemChatKey(item) {
  if (isRoomMessage(item)) return CHAT_ROOM
  if (item.kind === 'dm' || item.kind === 'file') {
    const peer = item.from === state.selfId ? item.to : item.from
    return peer ? peerKey(peer) : CHAT_ROOM
  }
  return CHAT_ROOM
}

function allPeerChats() {
  const keys = new Set()
  for (const p of state.peers) keys.add(peerKey(p))
  for (const item of state.inbox) {
    const key = itemChatKey(item)
    if (key !== CHAT_ROOM) keys.add(key)
  }
  return Array.from(keys)
}

function getThreadMessages() {
  return state.inbox.filter((item) => itemChatKey(item) === selectedChatKey)
}

function getNickForPeer(peerId) {
  // Server-tracked nicks (persisted across inbox clears)
  if (state.peerNicks[peerId]) return state.peerNicks[peerId]
  // Fallback: scan inbox
  for (let i = state.inbox.length - 1; i >= 0; i--) {
    const item = state.inbox[i]
    if (item.from === peerId && item.nick) return item.nick
  }
  return null
}

function getBestMultiaddr() {
  // Prefer non-loopback, non-link-local addresses
  const addrs = state.multiaddrs || []
  // Prefer addresses with /p2p/ suffix
  const withP2p = addrs.filter(a => a.includes('/p2p/'))
  // Prefer non-localhost
  const external = withP2p.filter(a => !a.includes('/127.0.0.1/') && !a.includes('/::1/'))
  if (external.length) return external[0]
  if (withP2p.length) return withP2p[0]
  if (addrs.length) return addrs[0]
  return state.selfId || ''
}

function maybeSendReadReceipts() {
  const peer = keyToPeer(selectedChatKey)
  if (!peer) return

  const toRead = getThreadMessages()
    .filter((item) => (item.kind === 'dm' || item.kind === 'file') && item.direction === 'in' && item.from === peer)
    .map((item) => item.msgId)
    .filter((id) => typeof id === 'string' && id.length > 0 && !readReceiptSent.has(id))

  if (!toRead.length) return
  for (const id of toRead) readReceiptSent.add(id)
  sendCmd('mark-read', { target: peer, msgIds: toRead })
}

function resolvePeerTarget(required = true) {
  const selectedPeer = keyToPeer(selectedChatKey)
  if (selectedPeer) return selectedPeer

  const fromInput = el.targetInput.value.trim()
  if (fromInput) return fromInput

  if (state.peers.length === 1) return state.peers[0]

  if (required) setStatus('Select a peer chat or enter target in settings')
  return null
}

// ── Typing ──

function stopTypingSignal(forcePeer = null) {
  const target = forcePeer ?? typingTarget
  if (typingStopTimer) {
    clearTimeout(typingStopTimer)
    typingStopTimer = null
  }
  if (typingActive && target) {
    sendCmd('typing', { target, isTyping: false })
  }
  typingActive = false
  typingTarget = null
}

function sendTypingPulse() {
  const peer = keyToPeer(selectedChatKey)
  if (!peer) return

  const now = Date.now()
  const shouldSend = !typingActive || typingTarget !== peer || now - lastTypingSentAt > 1200
  if (shouldSend) {
    sendCmd('typing', { target: peer, isTyping: true })
    typingActive = true
    typingTarget = peer
    lastTypingSentAt = now
  }

  if (typingStopTimer) clearTimeout(typingStopTimer)
  typingStopTimer = setTimeout(() => {
    stopTypingSignal(peer)
  }, 1400)
}

// ── UI State ──

function isMobile() {
  return window.innerWidth <= 768
}

function showChat() {
  el.emptyState.classList.add('hidden')
  el.activeChat.classList.remove('hidden')
  if (isMobile()) {
    el.sidebar.classList.add('sidebar-hidden')
  }
}

function showSidebar() {
  if (isMobile()) {
    el.sidebar.classList.remove('sidebar-hidden')
  }
}

function setSelectedChat(chatKey) {
  if (chatKey === selectedChatKey) return
  stopTypingSignal()
  selectedChatKey = chatKey
  unreadByChat.delete(chatKey)

  renderChatList()
  renderThread()
  showChat()
}

function openPeerChat(peerId) {
  setSelectedChat(peerKey(peerId))
}

// ── Render ──

function renderSelfAvatar() {
  const initial = state.nick ? state.nick[0].toUpperCase() : 'P'
  el.selfAvatar.textContent = initial
}

function renderHeader() {
  el.nickInput.value = state.nick
  el.selfPeerId.textContent = state.selfId || '-'
  renderSelfAvatar()
  renderE2eStatus()
}

function renderE2eStatus() {
  const e2e = state.e2e || {}
  const enabled = !!e2e.enabled
  if (!el.e2eStatus) return
  if (!enabled) {
    el.e2eStatus.textContent = 'E2E is unavailable'
    return
  }

  const securePeers = Number.isFinite(e2e.securePeers) ? e2e.securePeers : 0
  const connectedPeers = Number.isFinite(e2e.connectedPeers) ? e2e.connectedPeers : 0
  const fp = typeof e2e.fingerprint === 'string' && e2e.fingerprint ? ` · key ${e2e.fingerprint}` : ''
  el.e2eStatus.textContent = `E2E active (${securePeers}/${connectedPeers} peers secure${fp})`
}

function renderPeers() {
  if (!state.peers.length) {
    el.peersList.innerHTML = '<li class="peer-item"><span class="peer-id-text">No peers connected</span></li>'
    return
  }

  el.peersList.innerHTML = state.peers
    .map(
      (p) => {
        const peerNick = getNickForPeer(p)
        const displayName = peerNick ? `<strong>${escapeHtml(peerNick)}</strong><br/>` : ''
        return `
        <li class="peer-item">
          <span class="peer-status"></span>
          <span class="peer-id-text">${displayName}${escapeHtml(p)}</span>
          <button class="peer-chat-btn" data-peer="${escapeHtml(p)}">Chat</button>
        </li>
      `
      }
    )
    .join('')

  for (const btn of el.peersList.querySelectorAll('.peer-chat-btn')) {
    btn.addEventListener('click', () => {
      const peer = btn.getAttribute('data-peer')
      if (!peer) return
      el.settingsOverlay.classList.add('hidden')
      openPeerChat(peer)
    })
  }
}

function peerDisplayName(peerId, fallbackNick = null) {
  const nick = getNickForPeer(peerId) || fallbackNick
  return nick || shortPeer(peerId)
}

function listingBids(listingId) {
  const all = Array.isArray(state.market?.bids) ? state.market.bids : []
  return all.filter((b) => b.listingId === listingId).sort((a, b) => b.ts - a.ts)
}

function renderWallet() {
  if (!el.walletBalance) return

  const wallet = state.wallet || {}
  const balance = Number.isFinite(wallet.balance) ? wallet.balance : 0
  const mintedSelf = Number.isFinite(wallet.mintedSelf) ? wallet.mintedSelf : 0
  const maxSelfMint = Number.isFinite(wallet.maxSelfMint) ? wallet.maxSelfMint : 100
  const pending = !!wallet.pendingMintRequest

  el.walletBalance.textContent = String(balance)
  el.walletMinted.textContent = `${mintedSelf} / ${maxSelfMint}`
  if (el.walletPendingMint) {
    el.walletPendingMint.textContent = pending
      ? 'Mint request pending approval by peer'
      : 'No pending mint request'
  }
  if (el.tokenPubKey) {
    el.tokenPubKey.textContent = wallet.tokenPubKey || '-'
  }

  if (!el.mintRequestsList) return
  const requests = Array.isArray(state.market?.pendingMintRequests) ? state.market.pendingMintRequests : []

  if (!requests.length) {
    el.mintRequestsList.innerHTML = '<div class="market-empty">No incoming mint requests</div>'
    return
  }

  el.mintRequestsList.innerHTML = requests
    .map((req) => {
      const requesterName = peerDisplayName(req.requester, req.requesterNick)
      return `
      <div class="market-card">
        <div class="market-card-header">
          <span class="market-card-title">${escapeHtml(requesterName)}</span>
          <span class="market-card-price">Token #${escapeHtml(req.tokenIndex)}</span>
        </div>
        <div class="market-card-meta">${escapeHtml(shortPeer(req.requester))}</div>
        <div class="market-card-actions">
          <button class="market-action-btn ok mint-approve-btn" data-request-id="${escapeHtml(req.requestId)}" data-requester="${escapeHtml(req.requester)}">Approve</button>
          <button class="market-action-btn danger mint-reject-btn" data-request-id="${escapeHtml(req.requestId)}" data-requester="${escapeHtml(req.requester)}">Reject</button>
        </div>
      </div>
    `
    })
    .join('')

  for (const btn of el.mintRequestsList.querySelectorAll('.mint-approve-btn')) {
    btn.addEventListener('click', () => {
      const requestId = btn.getAttribute('data-request-id')
      const requester = btn.getAttribute('data-requester')
      if (!requestId || !requester) return
      sendCmd('respond-mint-request', { requestId, requester, approve: true })
    })
  }
  for (const btn of el.mintRequestsList.querySelectorAll('.mint-reject-btn')) {
    btn.addEventListener('click', () => {
      const requestId = btn.getAttribute('data-request-id')
      const requester = btn.getAttribute('data-requester')
      if (!requestId || !requester) return
      sendCmd('respond-mint-request', { requestId, requester, approve: false })
    })
  }
}

function renderMarketplace() {
  if (!el.marketListingsList) return

  const allListings = Array.isArray(state.market?.listings) ? state.market.listings : []
  const filterLat = marketFilter.lat
  const filterLon = marketFilter.lon
  const filterRadius = marketFilter.radiusKm
  const hasRadiusFilter =
    Number.isFinite(filterLat) && Number.isFinite(filterLon) && Number.isFinite(filterRadius) && filterRadius > 0

  const listings = allListings.filter((listing) => {
    if (!hasRadiusFilter) return true
    const distance = haversineKm(filterLat, filterLon, listing.lat, listing.lon)
    return distance <= filterRadius
  })

  if (!listings.length) {
    const scope = hasRadiusFilter ? ' in current radius' : ''
    el.marketListingsList.innerHTML = `<div class="market-empty">No listings found${scope}</div>`
    return
  }

  el.marketListingsList.innerHTML = listings
    .map((listing) => {
      const ownerName = peerDisplayName(listing.owner, listing.ownerNick)
      const bids = listingBids(listing.listingId)
      const myAcceptedBid = listing.acceptedBidId ? bids.find((b) => b.bidId === listing.acceptedBidId) ?? null : null
      const distText =
        hasRadiusFilter && Number.isFinite(listing.lat) && Number.isFinite(listing.lon)
          ? ` · ${haversineKm(filterLat, filterLon, listing.lat, listing.lon).toFixed(1)} km`
          : ''

      let actions = ''

      if (listing.owner !== state.selfId && listing.status === 'open') {
        actions += `
          <div class="market-card-actions">
            <input class="market-inline-input bid-amount-input" type="number" min="0" step="0.01" value="${escapeHtml(listing.price)}" placeholder="Bid amount" />
            <input class="market-inline-input note bid-note-input" type="text" maxlength="280" placeholder="Bid note (optional)" />
            <button class="market-action-btn place-bid-btn" data-listing-id="${escapeHtml(listing.listingId)}">Place Bid</button>
          </div>
        `
      }

      if (listing.workerId === state.selfId && listing.status === 'assigned' && listing.acceptedBidId) {
        actions += `
          <div class="market-card-actions">
            <input class="market-inline-input note work-note-input" type="text" maxlength="280" placeholder="Work completion note (optional)" />
            <button class="market-action-btn ok mark-done-btn" data-listing-id="${escapeHtml(listing.listingId)}" data-bid-id="${escapeHtml(listing.acceptedBidId)}">Mark Work Done</button>
          </div>
        `
      }

      if (listing.owner === state.selfId && listing.status === 'work-done' && listing.acceptedBidId) {
        const suggestedAmount = myAcceptedBid?.amount ?? listing.price
        actions += `
          <div class="market-card-actions">
            <input class="market-inline-input release-amount-input" type="number" min="0" step="0.01" value="${escapeHtml(suggestedAmount)}" placeholder="Amount" />
            <button class="market-action-btn ok release-pay-btn" data-listing-id="${escapeHtml(listing.listingId)}" data-bid-id="${escapeHtml(listing.acceptedBidId)}">Release Payment</button>
          </div>
        `
      }

      const bidsHtml = bids.length
        ? `
        <div class="market-bids">
          ${bids
            .map((bid) => {
              const bidderName = peerDisplayName(bid.bidder, bid.bidderNick)
              const decisionActions =
                listing.owner === state.selfId && listing.status === 'open' && bid.status === 'pending'
                  ? `
                <div class="market-card-actions">
                  <button class="market-action-btn ok decide-bid-btn" data-listing-id="${escapeHtml(listing.listingId)}" data-bid-id="${escapeHtml(bid.bidId)}" data-decision="accepted">Accept</button>
                  <button class="market-action-btn danger decide-bid-btn" data-listing-id="${escapeHtml(listing.listingId)}" data-bid-id="${escapeHtml(bid.bidId)}" data-decision="rejected">Reject</button>
                </div>
              `
                  : ''
              return `
              <div class="market-bid-row">
                <div class="market-card-meta">${escapeHtml(bidderName)} bid ${escapeHtml(bid.amount)} token(s) · ${escapeHtml(bid.status)}</div>
                ${bid.note ? `<div class="market-card-desc">${escapeHtml(bid.note)}</div>` : ''}
                ${decisionActions}
              </div>
            `
            })
            .join('')}
        </div>
      `
        : '<div class="market-empty">No bids yet</div>'

      const workerInfo =
        listing.workerId && listing.workerNick
          ? `<div class="market-card-meta">Worker: ${escapeHtml(listing.workerNick)} (${escapeHtml(shortPeer(listing.workerId))})</div>`
          : ''

      return `
      <div class="market-card">
        <div class="market-card-header">
          <div class="market-card-title">${escapeHtml(listing.title)}</div>
          <div class="market-card-price">${escapeHtml(listing.price)} token(s)</div>
        </div>
        <div class="market-card-meta">
          Owner: ${escapeHtml(ownerName)} (${escapeHtml(shortPeer(listing.owner))}) · ${escapeHtml(listing.status)}${escapeHtml(distText)}
        </div>
        <div class="market-card-meta">Location: ${escapeHtml(Number(listing.lat).toFixed(5))}, ${escapeHtml(Number(listing.lon).toFixed(5))}</div>
        ${listing.description ? `<div class="market-card-desc">${escapeHtml(listing.description)}</div>` : ''}
        ${workerInfo}
        ${actions}
        ${bidsHtml}
      </div>
    `
    })
    .join('')

  for (const btn of el.marketListingsList.querySelectorAll('.place-bid-btn')) {
    btn.addEventListener('click', () => {
      const listingId = btn.getAttribute('data-listing-id')
      if (!listingId) return
      const card = btn.closest('.market-card')
      const amountInput = card?.querySelector('.bid-amount-input')
      const noteInput = card?.querySelector('.bid-note-input')
      const amount = Number(amountInput?.value)
      const note = (noteInput?.value || '').trim()
      if (!Number.isFinite(amount) || amount <= 0) {
        setStatus('Invalid bid amount')
        return
      }
      sendCmd('place-bid', { listingId, amount, ...(note ? { note } : {}) })
    })
  }

  for (const btn of el.marketListingsList.querySelectorAll('.decide-bid-btn')) {
    btn.addEventListener('click', () => {
      const listingId = btn.getAttribute('data-listing-id')
      const bidId = btn.getAttribute('data-bid-id')
      const decision = btn.getAttribute('data-decision')
      if (!listingId || !bidId || (decision !== 'accepted' && decision !== 'rejected')) return
      sendCmd('decide-bid', { listingId, bidId, decision })
    })
  }

  for (const btn of el.marketListingsList.querySelectorAll('.mark-done-btn')) {
    btn.addEventListener('click', () => {
      const listingId = btn.getAttribute('data-listing-id')
      const bidId = btn.getAttribute('data-bid-id')
      if (!listingId || !bidId) return
      const card = btn.closest('.market-card')
      const noteInput = card?.querySelector('.work-note-input')
      const note = (noteInput?.value || '').trim()
      sendCmd('mark-work-done', { listingId, bidId, ...(note ? { note } : {}) })
    })
  }

  for (const btn of el.marketListingsList.querySelectorAll('.release-pay-btn')) {
    btn.addEventListener('click', () => {
      const listingId = btn.getAttribute('data-listing-id')
      const bidId = btn.getAttribute('data-bid-id')
      if (!listingId || !bidId) return
      const card = btn.closest('.market-card')
      const amountInput = card?.querySelector('.release-amount-input')
      const amount = Number(amountInput?.value)
      if (!Number.isFinite(amount) || amount <= 0) {
        setStatus('Invalid payment amount')
        return
      }
      sendCmd('release-payment', { listingId, bidId, amount })
    })
  }
}

function renderChatList() {
  const roomMessages = state.inbox.filter((item) => itemChatKey(item) === CHAT_ROOM)
  const roomLast = roomMessages[roomMessages.length - 1]

  const peerEntries = allPeerChats()
    .map((key) => {
      const peerId = keyToPeer(key) ?? ''
      const messages = state.inbox.filter((item) => itemChatKey(item) === key)
      const nick = getNickForPeer(peerId)
      return {
        key,
        peerId,
        nick,
        displayName: nick || shortPeer(peerId),
        last: messages[messages.length - 1] ?? null,
        unread: unreadByChat.get(key) ?? 0
      }
    })
    .sort((a, b) => {
      const at = a.last?.ts ?? 0
      const bt = b.last?.ts ?? 0
      return bt - at
    })

  const filter = searchFilter.toLowerCase()

  const roomUnread = unreadByChat.get(CHAT_ROOM) ?? 0
  const showRoom = !filter || 'broadcast room'.includes(filter)

  let html = ''

  if (showRoom) {
    const roomTyping = ''
    const preview = roomLast ? escapeHtml(previewText(roomLast)) : 'Send messages to everyone'
    html += `
      <button class="chat-list-item ${selectedChatKey === CHAT_ROOM ? 'active' : ''}" data-chat="${CHAT_ROOM}">
        <div class="avatar" style="background: var(--primary);">B</div>
        <div class="chat-item-body">
          <div class="chat-item-top">
            <span class="chat-item-name">Broadcast Room</span>
            <span class="chat-item-time ${roomUnread ? 'has-unread' : ''}">${roomLast ? escapeHtml(formatWhen(roomLast.ts)) : ''}</span>
          </div>
          <div class="chat-item-bottom">
            <span class="chat-item-preview">${preview}</span>
            ${roomUnread ? `<span class="chat-unread">${roomUnread}</span>` : ''}
          </div>
        </div>
      </button>
    `
  }

  for (const entry of peerEntries) {
    if (filter && !entry.displayName.toLowerCase().includes(filter) && !entry.peerId.toLowerCase().includes(filter)) {
      continue
    }

    const typingInfo = typingInfoForPeer(entry.peerId)
    const online = isPeerOnline(entry.peerId)
    const initial = avatarInitial(entry.nick, entry.peerId)
    const color = avatarColor(entry.peerId)

    let preview
    if (typingInfo) {
      preview = `<span class="chat-item-preview typing">typing...</span>`
    } else if (entry.last) {
      const dir = entry.last.direction === 'out' ? '<span style="color:var(--text-secondary);">You: </span>' : ''
      preview = `<span class="chat-item-preview">${dir}${escapeHtml(previewText(entry.last))}</span>`
    } else {
      preview = `<span class="chat-item-preview">${escapeHtml(shortPeer(entry.peerId))}</span>`
    }

    html += `
      <button class="chat-list-item ${selectedChatKey === entry.key ? 'active' : ''}" data-chat="${escapeHtml(entry.key)}">
        <div class="avatar" style="background: ${color}; position: relative;">
          ${escapeHtml(initial)}
          ${online ? '<span style="position:absolute;bottom:1px;right:1px;width:11px;height:11px;border-radius:50%;background:var(--online);border:2px solid var(--bg-sidebar);"></span>' : ''}
        </div>
        <div class="chat-item-body">
          <div class="chat-item-top">
            <span class="chat-item-name">${escapeHtml(entry.displayName)}</span>
            <span class="chat-item-time ${entry.unread ? 'has-unread' : ''}">${entry.last ? escapeHtml(formatWhen(entry.last.ts)) : ''}</span>
          </div>
          <div class="chat-item-bottom">
            ${preview}
            ${entry.unread ? `<span class="chat-unread">${entry.unread}</span>` : ''}
          </div>
        </div>
      </button>
    `
  }

  el.chatList.innerHTML = html

  for (const node of el.chatList.querySelectorAll('.chat-list-item')) {
    node.addEventListener('click', () => {
      const chatKey = node.getAttribute('data-chat')
      if (!chatKey) return
      setSelectedChat(chatKey)
    })
  }
}

function renderThread() {
  if (!selectedChatKey) return

  const peer = keyToPeer(selectedChatKey)

  // Update header
  if (peer) {
    const nick = getNickForPeer(peer)
    const displayName = nick || shortPeer(peer)
    const initial = avatarInitial(nick, peer)
    const color = avatarColor(peer)
    const online = isPeerOnline(peer)
    const typingInfo = typingInfoForPeer(peer)

    el.chatAvatar.textContent = initial
    el.chatAvatar.style.background = color
    el.threadTitle.textContent = displayName

    if (typingInfo) {
      el.threadSubtitle.textContent = 'typing...'
      el.threadSubtitle.className = 'typing'
    } else if (online) {
      el.threadSubtitle.textContent = 'online'
      el.threadSubtitle.className = 'online'
    } else {
      el.threadSubtitle.textContent = 'offline'
      el.threadSubtitle.className = ''
    }

    el.chatHeaderActions.classList.remove('hidden')
  } else {
    el.chatAvatar.textContent = 'B'
    el.chatAvatar.style.background = 'var(--primary)'
    el.threadTitle.textContent = 'Broadcast Room'
    el.threadSubtitle.textContent = `${state.peers.length} participant${state.peers.length !== 1 ? 's' : ''}`
    el.threadSubtitle.className = ''
    el.chatHeaderActions.classList.add('hidden')
  }

  const messages = getThreadMessages()
  if (!messages.length) {
    el.inboxList.innerHTML = '<div class="no-messages">No messages yet</div>'
    return
  }

  let html = ''
  let lastDateStr = ''

  for (const item of messages) {
    const dateStr = formatDate(item.ts)
    if (dateStr !== lastDateStr) {
      lastDateStr = dateStr
      html += `<div class="date-divider">${escapeHtml(dateStr)}</div>`
    }

    const dirClass = item.direction === 'system' ? 'system' : item.direction === 'out' ? 'out' : 'in'
    const tick = item.direction === 'out' && (item.kind === 'dm' || item.kind === 'file') ? statusTick(item.status) : null

    // Sender label for incoming messages
    let senderHtml = ''
    if (dirClass === 'in') {
      const senderName = item.nick || shortPeer(item.from)
      senderHtml = `<div class="bubble-sender">${escapeHtml(senderName)}</div>`
    }

    let body = ''
    if (item.kind === 'chat' || item.kind === 'dm' || item.kind === 'system') {
      body = `<div class="bubble-text">${escapeHtml(item.text ?? '')}</div>`
    }

    if (item.kind === 'location') {
      const acc = item.accuracy != null ? ` \u00B1${item.accuracy}m` : ''
      const mapsUrl = googleMapsDirectionsLink(item.lat, item.lon)
      body = `<div class="bubble-text">
        <div style="margin-bottom:4px;">\uD83D\uDCCD <strong>Location Shared</strong></div>
        <div style="font-size:12px;color:var(--text-secondary);margin-bottom:6px;">${escapeHtml(item.lat + ', ' + item.lon + acc)}</div>
        <a href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener" class="maps-link">
          <svg viewBox="0 0 24 24" width="14" height="14" style="vertical-align:-2px;"><path fill="currentColor" d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 010-5 2.5 2.5 0 010 5z"/></svg>
          Open in Google Maps
        </a>
      </div>`
    }

    if (item.kind === 'file') {
      const name = item.fileName ?? 'file'
      const sizeText = item.size != null ? ` (${(item.size / 1024).toFixed(1)} KB)` : ''
      const fileUrl = item.fileId ? fileUrlCache.get(item.fileId) : null
      const isImage = item.mime && item.mime.startsWith('image/')

      if (fileUrl && isImage) {
        body = `<div class="bubble-text"><img src="${fileUrl}" alt="${escapeHtml(name)}" class="bubble-image" /><br/><span style="font-size:12px;color:var(--text-secondary);">${escapeHtml(name)}${escapeHtml(sizeText)}</span></div>`
      } else if (fileUrl) {
        body = `<div class="bubble-text"><a class="file-link" download="${escapeHtml(name)}" href="${fileUrl}">\uD83D\uDCC4 ${escapeHtml(name)}</a>${escapeHtml(sizeText)}</div>`
      } else {
        body = `<div class="bubble-text">\uD83D\uDCC4 ${escapeHtml(name + sizeText)}</div>`
      }
    }

    if (dirClass === 'system') {
      html += `<article class="bubble system">${body}</article>`
    } else {
      html += `
        <article class="bubble ${dirClass}">
          ${senderHtml}
          ${body}
          <div class="bubble-footer">
            <span class="bubble-time">${escapeHtml(formatWhen(item.ts))}</span>
            ${tick ? `<span class="tick ${tick.cls}">${tick.mark}</span>` : ''}
          </div>
        </article>
      `
    }
  }

  el.inboxList.innerHTML = html
  el.inboxList.scrollTop = el.inboxList.scrollHeight
  maybeSendReadReceipts()
}

function renderAll() {
  renderHeader()
  renderPeers()
  renderWallet()
  renderMarketplace()
  renderChatList()
  if (selectedChatKey) renderThread()
}

// ── State ──

function applyState(nextState) {
  state.selfId = nextState.selfId ?? ''
  state.nick = nextState.nick ?? ''
  state.topic = nextState.topic ?? ''
  state.peers = Array.isArray(nextState.peers) ? nextState.peers : []
  state.inbox = Array.isArray(nextState.inbox) ? nextState.inbox : []
  state.multiaddrs = Array.isArray(nextState.multiaddrs) ? nextState.multiaddrs : []
  state.peerNicks = (nextState.peerNicks && typeof nextState.peerNicks === 'object') ? nextState.peerNicks : {}
  if (nextState.e2e && typeof nextState.e2e === 'object') {
    state.e2e = {
      enabled: nextState.e2e.enabled !== false,
      mode: typeof nextState.e2e.mode === 'string' ? nextState.e2e.mode : 'public-key',
      securePeers: Number.isFinite(nextState.e2e.securePeers) ? nextState.e2e.securePeers : 0,
      connectedPeers: Number.isFinite(nextState.e2e.connectedPeers) ? nextState.e2e.connectedPeers : 0,
      fingerprint: typeof nextState.e2e.fingerprint === 'string' ? nextState.e2e.fingerprint : ''
    }
  } else {
    state.e2e = { enabled: true, mode: 'public-key', securePeers: 0, connectedPeers: 0, fingerprint: '' }
  }

  if (nextState.wallet && typeof nextState.wallet === 'object') {
    state.wallet = {
      balance: Number.isFinite(nextState.wallet.balance) ? nextState.wallet.balance : 0,
      mintedSelf: Number.isFinite(nextState.wallet.mintedSelf) ? nextState.wallet.mintedSelf : 0,
      maxSelfMint: Number.isFinite(nextState.wallet.maxSelfMint) ? nextState.wallet.maxSelfMint : 100,
      pendingMintRequest: !!nextState.wallet.pendingMintRequest,
      tokenPubKey: typeof nextState.wallet.tokenPubKey === 'string' ? nextState.wallet.tokenPubKey : ''
    }
  } else {
    state.wallet = { balance: 0, mintedSelf: 0, maxSelfMint: 100, pendingMintRequest: false, tokenPubKey: '' }
  }

  if (nextState.market && typeof nextState.market === 'object') {
    state.market = {
      listings: Array.isArray(nextState.market.listings) ? nextState.market.listings : [],
      bids: Array.isArray(nextState.market.bids) ? nextState.market.bids : [],
      pendingMintRequests: Array.isArray(nextState.market.pendingMintRequests) ? nextState.market.pendingMintRequests : []
    }
  } else {
    state.market = { listings: [], bids: [], pendingMintRequests: [] }
  }

  if (selectedChatKey && selectedChatKey !== CHAT_ROOM) {
    const peer = keyToPeer(selectedChatKey)
    if (!peer) selectedChatKey = null
  }

  renderAll()
}

function pushInboxItem(item) {
  const key = itemChatKey(item)
  if (key !== selectedChatKey && item.direction === 'in') {
    const n = unreadByChat.get(key) ?? 0
    unreadByChat.set(key, n + 1)
  }

  state.inbox.push(item)
  if (state.inbox.length > 200) state.inbox.splice(0, state.inbox.length - 200)

  renderChatList()
  if (selectedChatKey) renderThread()
}

// ── File Handling ──

function parseDataUrlB64(dataUrl) {
  const idx = dataUrl.indexOf(',')
  if (idx < 0) return null
  return dataUrl.slice(idx + 1)
}

async function fileToB64(file) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.readAsDataURL(file)
  })

  const b64 = parseDataUrlB64(dataUrl)
  if (!b64) throw new Error('Invalid file data')
  return b64
}

async function sendPendingFile() {
  if (!pendingFile) return

  const target = resolvePeerTarget(true)
  if (!target) {
    setStatus('Select a peer chat to send files')
    return
  }

  const file = pendingFile
  pendingFile = null
  el.filePreview.classList.add('hidden')

  if (file.size > 8 * 1024 * 1024) {
    setStatus('File too large. Max 8MB.')
    return
  }

  try {
    const dataB64 = await fileToB64(file)
    sendCmd('send-file', {
      target,
      name: file.name,
      mime: file.type || 'application/octet-stream',
      dataB64
    })
  } catch (err) {
    setStatus(`File send failed: ${err?.message ?? String(err)}`)
  }
}

async function onFileSelected(file) {
  if (!file) return

  const target = resolvePeerTarget(false)
  if (!target) {
    setStatus('Open a peer chat first to send files')
    return
  }

  // Compress images losslessly before staging
  let processed = file
  if (file.type.startsWith('image/')) {
    try {
      el.filePreviewName.textContent = 'Compressing image...'
      el.filePreview.classList.remove('hidden')
      processed = await compressImage(file)
    } catch {
      processed = file
    }
  }

  pendingFile = processed
  const sizeKB = (processed.size / 1024).toFixed(1)
  el.filePreviewName.textContent = `${processed.name} (${sizeKB} KB)`
  el.filePreview.classList.remove('hidden')
}

// ── Chat Send ──

async function sendCurrentChat() {
  // If there's a pending file, send it
  if (pendingFile) {
    await sendPendingFile()
    return
  }

  const text = el.chatInput.value.trim()
  if (!text) return

  const peer = keyToPeer(selectedChatKey)
  if (peer) {
    sendCmd('send-dm', { target: peer, text })
    stopTypingSignal(peer)
  } else {
    sendCmd('send-chat', { text })
  }

  el.chatInput.value = ''
}

// ── WebRTC ──

function mediaSupportError() {
  if (!window.isSecureContext) {
    return 'Mic/camera require secure origin. Use localhost or https.'
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return 'Browser does not support getUserMedia.'
  }
  if (!window.RTCPeerConnection) {
    return 'Browser does not support WebRTC.'
  }
  return null
}

function setCallStatus(text) {
  el.callStatus.textContent = text
}

function showCallOverlay(peerName) {
  const initial = peerName ? peerName[0].toUpperCase() : '?'
  el.callAvatar.textContent = initial
  el.callPeerName.textContent = peerName || 'Unknown'
  el.callOverlay.classList.remove('hidden')
}

function hideCallOverlay() {
  el.callOverlay.classList.add('hidden')
}

function showIncomingCall(text) {
  el.incomingCallText.textContent = text
  el.incomingCall.classList.remove('hidden')
}

function hideIncomingCall() {
  el.incomingCall.classList.add('hidden')
}

function cleanupCall(sendHangup = false) {
  if (sendHangup && currentTarget) {
    sendCmd('call-signal', {
      target: currentTarget,
      callType: currentCallType,
      signalType: 'hangup'
    })
  }

  if (pc) {
    try {
      pc.onicecandidate = null
      pc.ontrack = null
      pc.onconnectionstatechange = null
      pc.close()
    } catch {
      // ignore
    }
  }

  pc = null

  if (localStream) {
    for (const track of localStream.getTracks()) track.stop()
  }
  localStream = null
  remoteStream = null
  el.localVideo.srcObject = null
  el.remoteVideo.srcObject = null

  currentTarget = ''
  currentCallType = 'video'
  hideCallOverlay()
  hideIncomingCall()
}

async function buildPeerConnection(target, callType) {
  const supportErr = mediaSupportError()
  if (supportErr) throw new Error(supportErr)

  currentTarget = target
  currentCallType = callType

  pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
  })

  localStream = await navigator.mediaDevices.getUserMedia({
    audio: true,
    video: callType === 'video'
  })

  el.localVideo.srcObject = localStream

  remoteStream = new MediaStream()
  el.remoteVideo.srcObject = remoteStream

  for (const track of localStream.getTracks()) {
    pc.addTrack(track, localStream)
  }

  pc.ontrack = (evt) => {
    for (const track of evt.streams[0].getTracks()) {
      remoteStream.addTrack(track)
    }
  }

  pc.onicecandidate = (evt) => {
    if (evt.candidate && currentTarget) {
      sendCmd('call-signal', {
        target: currentTarget,
        callType: currentCallType,
        signalType: 'ice',
        data: evt.candidate
      })
    }
  }

  pc.onconnectionstatechange = () => {
    setCallStatus(pc.connectionState)
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
      cleanupCall(false)
    }
  }
}

async function startOutgoingCall(callType) {
  const target = resolvePeerTarget(true)
  if (!target) return

  try {
    pendingOffer = null
    cleanupCall(false)

    const nick = getNickForPeer(target)
    const displayName = nick || shortPeer(target)
    showCallOverlay(displayName)
    setCallStatus(`Calling...`)

    await buildPeerConnection(target, callType)
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)

    sendCmd('call-signal', {
      target,
      callType,
      signalType: 'offer',
      data: pc.localDescription
    })
  } catch (err) {
    cleanupCall(false)
    setStatus(`Call failed: ${err?.message ?? String(err)}`)
  }
}

async function acceptIncomingCall() {
  if (!pendingOffer) return

  const { from, callType, data } = pendingOffer
  hideIncomingCall()

  try {
    cleanupCall(false)

    const nick = getNickForPeer(from)
    const displayName = nick || shortPeer(from)
    showCallOverlay(displayName)
    setCallStatus('Connecting...')

    await buildPeerConnection(from, callType)
    await pc.setRemoteDescription(new RTCSessionDescription(data))
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)

    sendCmd('call-signal', {
      target: from,
      callType,
      signalType: 'answer',
      data: pc.localDescription
    })

    pendingOffer = null
    setCallStatus('Connected')
  } catch (err) {
    pendingOffer = null
    cleanupCall(false)
    setStatus(`Accept failed: ${err?.message ?? String(err)}`)
  }
}

function rejectIncomingCall() {
  if (!pendingOffer) return

  sendCmd('call-signal', {
    target: pendingOffer.from,
    callType: pendingOffer.callType,
    signalType: 'hangup'
  })

  pendingOffer = null
  hideIncomingCall()
}

async function onCallSignal(sig) {
  const from = sig.from
  const signalType = sig.signalType
  const callType = sig.callType
  const data = sig.data

  if (!from || !signalType || !callType) return

  if (signalType === 'offer') {
    if (pc && currentTarget && currentTarget !== from) {
      sendCmd('call-signal', {
        target: from,
        callType,
        signalType: 'hangup'
      })
      return
    }

    pendingOffer = { from, callType, data }
    const nick = getNickForPeer(from)
    const displayName = nick || shortPeer(from)
    showIncomingCall(`${displayName} - ${callType} call`)
    return
  }

  if (signalType === 'answer') {
    if (!pc || from !== currentTarget) return
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(data))
      setCallStatus('Connected')
    } catch (err) {
      setCallStatus(`Error: ${err?.message ?? String(err)}`)
    }
    return
  }

  if (signalType === 'ice') {
    if (!pc || from !== currentTarget || !data) return
    try {
      await pc.addIceCandidate(new RTCIceCandidate(data))
    } catch {
      // ignore out-of-order candidates
    }
    return
  }

  if (signalType === 'hangup') {
    if (pendingOffer && pendingOffer.from === from) {
      pendingOffer = null
      hideIncomingCall()
      return
    }
    if (from === currentTarget) {
      cleanupCall(false)
    }
  }
}

// ── Event Listeners ──

// Settings
el.settingsBtn.addEventListener('click', () => {
  el.settingsOverlay.classList.remove('hidden')
})

el.closeSettingsBtn.addEventListener('click', () => {
  el.settingsOverlay.classList.add('hidden')
})

el.settingsOverlay.addEventListener('click', (e) => {
  if (e.target === el.settingsOverlay) {
    el.settingsOverlay.classList.add('hidden')
  }
})

// New chat opens settings (peer discovery)
el.newChatBtn.addEventListener('click', () => {
  el.settingsOverlay.classList.remove('hidden')
})

// Clear inbox
el.clearInboxBtn.addEventListener('click', () => {
  sendCmd('clear-inbox')
  unreadByChat.clear()
  renderChatList()
  if (selectedChatKey) renderThread()
})

// Nick
el.saveNickBtn.addEventListener('click', () => {
  const nick = el.nickInput.value.trim()
  if (!nick) return
  sendCmd('set-nick', { nick })
})

// Dial
el.dialBtn.addEventListener('click', () => {
  const target = el.targetInput.value.trim()
  if (!target) return
  sendCmd('dial', { target })
})

if (el.mintRequestBtn) {
  el.mintRequestBtn.addEventListener('click', () => {
    const typedTarget = el.mintTargetInput?.value?.trim?.() || ''
    const target = typedTarget || resolvePeerTarget(false)
    if (!target) {
      setStatus('Enter mint approver peer or select peer chat')
      return
    }
    sendCmd('request-mint', { target })
  })
}

if (el.createListingBtn) {
  el.createListingBtn.addEventListener('click', () => {
    const title = el.listingTitleInput?.value?.trim?.() || ''
    const description = el.listingDescInput?.value?.trim?.() || ''
    const price = Number(el.listingPriceInput?.value)
    const lat = Number(el.listingLatInput?.value)
    const lon = Number(el.listingLonInput?.value)

    if (!title) {
      setStatus('Listing title is required')
      return
    }
    if (!Number.isFinite(price) || price <= 0) {
      setStatus('Listing price must be positive')
      return
    }
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      setStatus('Invalid listing latitude')
      return
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      setStatus('Invalid listing longitude')
      return
    }

    sendCmd('create-listing', { title, description, price, lat, lon })
    el.listingTitleInput.value = ''
    el.listingDescInput.value = ''
  })
}

// Regenerate Peer ID
el.regenPeerIdBtn.addEventListener('click', () => {
  if (!confirm('Regenerate your Peer ID?\n\nThis will create a new identity. Other peers will see you as a new user. The server will restart.')) {
    return
  }
  el.regenPeerIdBtn.disabled = true
  el.regenPeerIdBtn.textContent = 'Regenerating...'
  sendCmd('regenerate-peer-id')
})

// QR Code sharing
function showQrCode() {
  const addr = getBestMultiaddr()
  if (!addr) {
    setStatus('No address available yet')
    return
  }

  el.qrAddrText.textContent = addr
  el.qrCanvas.innerHTML = ''

  if (typeof QrCreator !== 'undefined') {
    QrCreator.render({
      text: addr,
      size: 220,
      radius: 0.4,
      ecLevel: 'M',
      fill: '#1a73e8',
      background: '#ffffff'
    }, el.qrCanvas)
  } else {
    el.qrCanvas.innerHTML = '<p style="color:var(--text-secondary);font-size:12px;padding:20px;">QR library not loaded</p>'
  }

  el.qrModal.classList.remove('hidden')
}

async function copyToClipboard(text, btn) {
  try {
    await navigator.clipboard.writeText(text)
    const orig = btn.textContent
    btn.textContent = 'Copied!'
    setTimeout(() => { btn.textContent = orig }, 1500)
  } catch {
    // Fallback
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
    const orig = btn.textContent
    btn.textContent = 'Copied!'
    setTimeout(() => { btn.textContent = orig }, 1500)
  }
}

el.shareQrBtn.addEventListener('click', () => showQrCode())

el.copyAddrBtn.addEventListener('click', () => {
  const addr = getBestMultiaddr()
  if (addr) copyToClipboard(addr, el.copyAddrBtn)
})

el.closeQrModalBtn.addEventListener('click', () => {
  el.qrModal.classList.add('hidden')
})

el.qrModal.addEventListener('click', (e) => {
  if (e.target === el.qrModal) el.qrModal.classList.add('hidden')
})

el.qrCopyBtn.addEventListener('click', () => {
  const addr = el.qrAddrText.textContent
  if (addr && addr !== '-') copyToClipboard(addr, el.qrCopyBtn)
})

// Back button (mobile)
el.backBtn.addEventListener('click', () => {
  selectedChatKey = null
  el.activeChat.classList.add('hidden')
  el.emptyState.classList.remove('hidden')
  showSidebar()
  renderChatList()
})

// Search
el.searchInput.addEventListener('input', () => {
  searchFilter = el.searchInput.value.trim()
  renderChatList()
})

function updateMarketFilterFromInputs() {
  const lat = asFiniteNumber(el.discoverLatInput?.value)
  const lon = asFiniteNumber(el.discoverLonInput?.value)
  const radius = asFiniteNumber(el.discoverRadiusInput?.value)
  marketFilter = {
    lat,
    lon,
    radiusKm: Number.isFinite(radius) && radius > 0 ? radius : 30
  }
  renderMarketplace()
}

if (el.discoverRadiusInput && !el.discoverRadiusInput.value) {
  el.discoverRadiusInput.value = String(marketFilter.radiusKm)
}

if (el.discoverLatInput) {
  el.discoverLatInput.addEventListener('input', updateMarketFilterFromInputs)
}
if (el.discoverLonInput) {
  el.discoverLonInput.addEventListener('input', updateMarketFilterFromInputs)
}
if (el.discoverRadiusInput) {
  el.discoverRadiusInput.addEventListener('input', updateMarketFilterFromInputs)
}

if (el.discoverUseMyLocBtn) {
  el.discoverUseMyLocBtn.addEventListener('click', () => {
    if (!navigator.geolocation) {
      setStatus('Geolocation not supported')
      return
    }
    el.discoverUseMyLocBtn.textContent = 'Locating...'
    el.discoverUseMyLocBtn.disabled = true
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude
        const lon = pos.coords.longitude
        if (el.discoverLatInput) el.discoverLatInput.value = String(lat)
        if (el.discoverLonInput) el.discoverLonInput.value = String(lon)
        updateMarketFilterFromInputs()
        el.discoverUseMyLocBtn.textContent = 'Use My Location'
        el.discoverUseMyLocBtn.disabled = false
      },
      (err) => {
        setStatus(`Location error: ${err.message}`)
        el.discoverUseMyLocBtn.textContent = 'Use My Location'
        el.discoverUseMyLocBtn.disabled = false
      },
      { enableHighAccuracy: true, timeout: 10000 }
    )
  })
}

// Send
el.sendChatBtn.addEventListener('click', () => {
  sendCurrentChat()
})

el.chatInput.addEventListener('keydown', (evt) => {
  if (evt.key === 'Enter') sendCurrentChat()
})

el.chatInput.addEventListener('input', () => {
  const peer = keyToPeer(selectedChatKey)
  if (!peer) {
    stopTypingSignal()
    return
  }
  if (!el.chatInput.value.trim()) {
    stopTypingSignal(peer)
    return
  }
  sendTypingPulse()
})

// Attach menu
el.attachBtn.addEventListener('click', (e) => {
  e.stopPropagation()
  el.attachMenu.classList.toggle('hidden')
})

document.addEventListener('click', (e) => {
  if (!el.attachMenu.contains(e.target) && e.target !== el.attachBtn) {
    el.attachMenu.classList.add('hidden')
  }
})

el.attachImageBtn.addEventListener('click', () => {
  el.attachMenu.classList.add('hidden')
  el.imageInput.click()
})

el.attachFileBtn.addEventListener('click', () => {
  el.attachMenu.classList.add('hidden')
  el.fileInput.click()
})

el.attachLocBtn.addEventListener('click', () => {
  el.attachMenu.classList.add('hidden')
  el.locationModal.classList.remove('hidden')
})

el.imageInput.addEventListener('change', () => {
  const file = el.imageInput.files?.[0]
  if (file) onFileSelected(file)
  el.imageInput.value = ''
})

el.fileInput.addEventListener('change', () => {
  const file = el.fileInput.files?.[0]
  if (file) onFileSelected(file)
  el.fileInput.value = ''
})

el.cancelFileBtn.addEventListener('click', () => {
  pendingFile = null
  el.filePreview.classList.add('hidden')
})

// Location modal
el.closeLocModalBtn.addEventListener('click', () => {
  el.locationModal.classList.add('hidden')
})

el.locationModal.addEventListener('click', (e) => {
  if (e.target === el.locationModal) {
    el.locationModal.classList.add('hidden')
  }
})

function shareLocationToCurrentChat(lat, lon, accuracy) {
  const peer = keyToPeer(selectedChatKey)
  if (peer) {
    // In peer chat → send as DM with Google Maps link
    const acc = accuracy != null ? ` (\u00B1${Math.round(accuracy)}m)` : ''
    const link = googleMapsDirectionsLink(lat, lon)
    const text = `\uD83D\uDCCD Location: ${lat.toFixed(6)}, ${lon.toFixed(6)}${acc}\n${link}`
    sendCmd('send-dm', { target: peer, text })
  } else {
    // In broadcast room → broadcast via GossipSub
    sendCmd('share-location', { lat, lon, ...(accuracy != null ? { accuracy } : {}) })
  }
}

el.autoLocBtn.addEventListener('click', () => {
  if (!navigator.geolocation) {
    setStatus('Geolocation not supported')
    return
  }

  el.autoLocBtn.textContent = 'Getting location...'
  el.autoLocBtn.disabled = true

  const autoLocSvg = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 8c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4-1.79-4-4-4zm8.94 3A8.994 8.994 0 0013 3.06V1h-2v2.06A8.994 8.994 0 003.06 11H1v2h2.06A8.994 8.994 0 0011 20.94V23h2v-2.06A8.994 8.994 0 0020.94 13H23v-2h-2.06zM12 19c-3.87 0-7-3.13-7-7s3.13-7 7-7 7 3.13 7 7-3.13 7-7 7z"/></svg>'

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const lat = pos.coords.latitude
      const lon = pos.coords.longitude
      const acc = pos.coords.accuracy

      shareLocationToCurrentChat(lat, lon, acc)
      el.locationModal.classList.add('hidden')
      el.autoLocBtn.innerHTML = autoLocSvg + ' Use My Location'
      el.autoLocBtn.disabled = false
    },
    (err) => {
      setStatus(`Location error: ${err.message}`)
      el.autoLocBtn.innerHTML = autoLocSvg + ' Use My Location'
      el.autoLocBtn.disabled = false
    },
    { enableHighAccuracy: true, timeout: 10000 }
  )
})

el.sendLocBtn.addEventListener('click', () => {
  const lat = Number(el.latInput.value)
  const lon = Number(el.lonInput.value)
  const acc = el.accInput.value.trim() ? Number(el.accInput.value) : undefined

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    setStatus('Invalid location values')
    return
  }

  shareLocationToCurrentChat(lat, lon, Number.isFinite(acc) ? acc : undefined)

  el.locationModal.classList.add('hidden')
  el.latInput.value = ''
  el.lonInput.value = ''
  el.accInput.value = ''
})

// Calls
el.voiceCallBtn.addEventListener('click', () => {
  startOutgoingCall('audio')
})

el.videoCallBtn.addEventListener('click', () => {
  startOutgoingCall('video')
})

el.hangupBtn.addEventListener('click', () => {
  pendingOffer = null
  cleanupCall(true)
})

el.acceptCallBtn.addEventListener('click', () => {
  acceptIncomingCall()
})

el.rejectCallBtn.addEventListener('click', () => {
  rejectIncomingCall()
})

// Clear inbox
document.addEventListener('keydown', (e) => {
  // Ctrl+Shift+Delete to clear inbox
  if (e.ctrlKey && e.shiftKey && e.key === 'Delete') {
    sendCmd('clear-inbox')
    unreadByChat.clear()
    renderChatList()
    if (selectedChatKey) renderThread()
  }
})

// ── WebSocket (with auto-reconnect) ──

function connectWebSocket() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }

  ws = new WebSocket(wsUrl)

  ws.addEventListener('open', () => {
    setStatus('Connected')
    if (!window.isSecureContext) {
      setStatus('Connected (calls need localhost/https)')
    }
    // Reset regenerate button in case we reconnected after regen
    el.regenPeerIdBtn.disabled = false
    el.regenPeerIdBtn.textContent = 'Regenerate Peer ID'
    sendCmd('get-state')
  })

  ws.addEventListener('close', () => {
    setStatus('Disconnected \u2014 reconnecting...')
    stopTypingSignal()
    cleanupCall(false)
    // Auto-reconnect after 2 seconds
    wsReconnectTimer = setTimeout(connectWebSocket, 2000)
  })

  ws.addEventListener('message', async (evt) => {
    let msg
    try {
      msg = JSON.parse(evt.data)
    } catch {
      return
    }

    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'state') {
      applyState(msg.data ?? {})
      return
    }

    if (msg.type === 'peers') {
      state.peers = Array.isArray(msg.data) ? msg.data : []
      renderPeers()
      renderChatList()
      if (selectedChatKey) renderThread()
      return
    }

    if (msg.type === 'peer-nicks') {
      if (msg.data && typeof msg.data === 'object') {
        state.peerNicks = msg.data
        renderPeers()
        renderChatList()
        if (selectedChatKey) renderThread()
      }
      return
    }

    if (msg.type === 'nick') {
      state.nick = String(msg.data ?? '')
      renderHeader()
      return
    }

    if (msg.type === 'e2e-status') {
      const data = msg.data && typeof msg.data === 'object' ? msg.data : {}
      state.e2e = {
        enabled: data.enabled !== false,
        mode: typeof data.mode === 'string' ? data.mode : 'public-key',
        securePeers: Number.isFinite(data.securePeers) ? data.securePeers : 0,
        connectedPeers: Number.isFinite(data.connectedPeers) ? data.connectedPeers : 0,
        fingerprint: typeof data.fingerprint === 'string' ? data.fingerprint : ''
      }
      renderHeader()
      if (state.e2e.enabled) {
        setStatus(`E2E ready (${state.e2e.securePeers}/${state.e2e.connectedPeers} peers secure)`)
      } else {
        setStatus('E2E unavailable')
      }
      return
    }

    if (msg.type === 'wallet') {
      const data = msg.data && typeof msg.data === 'object' ? msg.data : {}
      state.wallet = {
        balance: Number.isFinite(data.balance) ? data.balance : 0,
        mintedSelf: Number.isFinite(data.mintedSelf) ? data.mintedSelf : 0,
        maxSelfMint: Number.isFinite(data.maxSelfMint) ? data.maxSelfMint : 100,
        pendingMintRequest: !!data.pendingMintRequest,
        tokenPubKey: typeof data.tokenPubKey === 'string' ? data.tokenPubKey : ''
      }
      renderWallet()
      return
    }

    if (msg.type === 'market-state') {
      const data = msg.data && typeof msg.data === 'object' ? msg.data : {}
      state.market = {
        listings: Array.isArray(data.listings) ? data.listings : [],
        bids: Array.isArray(data.bids) ? data.bids : [],
        pendingMintRequests: Array.isArray(data.pendingMintRequests) ? data.pendingMintRequests : []
      }
      renderWallet()
      renderMarketplace()
      return
    }

    if (msg.type === 'mint-request') {
      const req = msg.data && typeof msg.data === 'object' ? msg.data : null
      if (req && typeof req.requestId === 'string' && typeof req.requester === 'string') {
        const requesterName = req.requesterNick || shortPeer(req.requester)
        const tokenIndex = Number.isFinite(req.tokenIndex) ? req.tokenIndex : '?'
        const approve = window.confirm(
          `${requesterName} requested approval to mint token #${tokenIndex}.\n\nApprove this mint request?`
        )
        sendCmd('respond-mint-request', { requestId: req.requestId, requester: req.requester, approve })
      }
      return
    }

    if (msg.type === 'inbox-item') {
      pushInboxItem(msg.data)
      return
    }

    if (msg.type === 'inbox-cleared') {
      state.inbox = []
      unreadByChat.clear()
      readReceiptSent.clear()
      renderChatList()
      if (selectedChatKey) renderThread()
      return
    }

    if (msg.type === 'inbox-update') {
      const item = msg.data
      if (item?.id) {
        const idx = state.inbox.findIndex((x) => x.id === item.id)
        if (idx >= 0) {
          state.inbox[idx] = item
          renderChatList()
          if (selectedChatKey) renderThread()
        }
      }
      return
    }

    if (msg.type === 'file') {
      const file = msg.data
      if (file?.fileId && typeof file.dataB64 === 'string' && typeof file.mime === 'string') {
        const old = fileUrlCache.get(file.fileId)
        if (old) URL.revokeObjectURL(old)
        const url = b64ToBlobUrl(file.dataB64, file.mime)
        fileUrlCache.set(file.fileId, url)
        if (selectedChatKey) renderThread()
      }
      return
    }

    if (msg.type === 'peer-id-regenerated') {
      const newId = msg.data?.newPeerId ?? 'unknown'
      setStatus(`Peer ID regenerated: ${newId}. Server restarting...`)
      el.regenPeerIdBtn.textContent = 'Regenerated! Reconnecting...'
      return
    }

    if (msg.type === 'call-signal') {
      await onCallSignal(msg.data ?? {})
      return
    }

    if (msg.type === 'typing') {
      const data = msg.data ?? {}
      const from = data.from
      if (typeof from !== 'string' || !from) return

      if (data.isTyping) {
        const expiresAt = Date.now() + 3500
        typingByPeer.set(from, {
          nick: typeof data.nick === 'string' ? data.nick : shortPeer(from),
          expiresAt
        })
        setTimeout(() => {
          const info = typingByPeer.get(from)
          if (info && info.expiresAt <= Date.now()) {
            typingByPeer.delete(from)
            renderChatList()
            if (selectedChatKey) renderThread()
          }
        }, 3600)
      } else {
        typingByPeer.delete(from)
      }
      renderChatList()
      if (selectedChatKey) renderThread()
      return
    }

    if (msg.type === 'error') {
      const message = msg.data?.message ?? 'Unknown error'
      setStatus(String(message))
    }
  })
}

// Initial connection
connectWebSocket()

window.addEventListener('beforeunload', () => {
  stopTypingSignal()
  pendingOffer = null
  cleanupCall(true)

  for (const [, url] of fileUrlCache) {
    URL.revokeObjectURL(url)
  }
})
