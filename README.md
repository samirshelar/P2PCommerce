# ipv6-p2p-chat

P2P chat over IPv6 with:

- Broadcast chat + location sharing (libp2p pubsub)
- Direct messaging + multimedia/file sharing (libp2p direct streams)
- Browser UI
- P2P voice/video calls (WebRTC, signaled over direct libp2p messages)
- Automatic end-to-end encryption using per-peer public/private key handshake
- Marketplace broadcast listings (title, price, location) with radius-based discovery
- Peer-to-peer bidding workflow (accept/reject, mark work done, release payment)
- Token wallet with peer-approved minting (1 token/request, max 100 self-minted)

## Requirements

- Node.js 20+ (works best on 22+)
- An IPv6-capable network (or localhost)

## Install

```bash
npm install
```

## Run

### 1) Start a seed (bootstrap) node

On a machine reachable over IPv6:

```bash
npm run dev -- --port 15000 --uiPort 18080
```

It will print its listen multiaddrs. Use one of them as a `--bootstrap` for other peers.

Example multiaddr looks like:

```
/ip6/::/tcp/15000/p2p/12D3KooW...
```

### 2) Start a regular node and connect via bootstrap

```bash
npm run dev -- --port 15001 --uiPort 18081 --bootstrap /ip6/<SEED_IPV6>/tcp/15000/p2p/<SEED_PEER_ID>
```

### 3) Open the UI

Each node prints a URL like:

```text
Web UI: http://127.0.0.1:18080
```

Open that in your browser to:

- Send broadcast and direct messages
- Share files/media (max 8MB per file)
- Share location
- Start voice/video calls to a selected peer
- View E2E handshake status in **Settings → Security**
- Use **Settings → Wallet** to request/approve minting
- Use **Settings → Marketplace** to publish listings, filter by radius, bid, accept/reject, and release payments

### 4) CLI fallback commands

CLI still supports:

- `/nick <name>`
- `/msg <text>`
- `/dm <peerId|multiaddr> <text>`
- `/dial <peerId|multiaddr>`
- `/loc <lat> <lon> [accuracy]`
- `/rekey [peerId|multiaddr]`
- `/list <price> <lat> <lon> <title>`
- `/bid <listingId> <amount> [note]`
- `/decide <listingId> <bidId> <accepted|rejected>`
- `/done <listingId> <bidId> [note]`
- `/pay <listingId> <bidId> <amount>`
- `/mint <peerId|multiaddr>`
- `/wallet`
- `/market`
- `/inbox [n]`
- `/clearinbox`
- `/peers`
- `/help`

## Build & run (compiled)

```bash
npm run build
npm start -- --port 15001 --uiPort 18081 --bootstrap /ip6/<SEED_IPV6>/tcp/15000/p2p/<SEED_PEER_ID>
```

## Notes

- Peer identity is persisted to `data/peer-id.json` (configurable via `--dataDir`).
- E2E X25519 keypair is persisted to `data/e2e-keypair.json` (auto-generated).
- Token Ed25519 keypair is persisted to `data/token-keypair.json` (auto-generated).
- Wallet/market runtime state is persisted to `data/app-state.json` (auto-generated).
- Voice/video calls use browser WebRTC. Grant camera/mic permission to the UI page.
- For multi-machine calls, peers must be able to exchange ICE candidates and reach each other on a viable network path.
- Minting is intentionally gated: one token per approved request, with max `100` self-minted tokens per identity.
