/**
 * Minimal relay server for browser-native libp2p peers.
 *
 * Responsibilities:
 *  1. libp2p node with TCP + WebSocket transports
 *  2. Circuit Relay v2 server (so browsers can connect through us)
 *  3. GossipSub mesh participant (bridges pubsub between browser peers)
 *  4. Static file server for the built web app
 *  5. API endpoint to discover relay multiaddrs
 */

import { createLibp2p } from 'libp2p'
import { tcp } from '@libp2p/tcp'
import { webSockets } from '@libp2p/websockets'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { createEd25519PeerId, createFromProtobuf, exportToProtobuf } from '@libp2p/peer-id-factory'
import fs from 'node:fs'
import path from 'node:path'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

const GOSSIPSUB_TOPIC = 'p2p-chat'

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
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null
}

interface RelayArgs {
  tcpPort: number
  wsPort: number
  httpPort: number
  httpHost: string
  dataDir: string
  topic: string
}

function parseArgs(argv: string[]): RelayArgs {
  const out: RelayArgs = {
    tcpPort: 15000,
    wsPort: 15001,
    httpPort: 18080,
    httpHost: '0.0.0.0',
    dataDir: 'data',
    topic: GOSSIPSUB_TOPIC,
  }
  const it = argv[Symbol.iterator]()
  for (let a = it.next(); !a.done; a = it.next()) {
    const arg = a.value
    const next = () => {
      const n = it.next()
      if (n.done || n.value == null) throw new Error(`Missing value for ${arg}`)
      return n.value
    }
    if (arg === '--tcp-port') out.tcpPort = Number(next())
    else if (arg === '--ws-port') out.wsPort = Number(next())
    else if (arg === '--http-port') out.httpPort = Number(next())
    else if (arg === '--http-host') out.httpHost = next()
    else if (arg === '--data-dir') out.dataDir = next()
    else if (arg === '--topic') out.topic = next()
  }
  return out
}

async function loadOrCreatePeerId(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dataDir, 'relay-peer-id.json')
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (isRecord(parsed) && typeof parsed.peerIdProtobufB64 === 'string') {
      const bytes = Buffer.from(parsed.peerIdProtobufB64, 'base64')
      return await createFromProtobuf(bytes)
    }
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

function serveStatic(staticDir: string, req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url ?? '/', 'http://localhost')

  // API endpoint
  if (url.pathname === '/api/relay-info') {
    return false // handled by caller
  }

  const reqPath = decodeURIComponent(url.pathname)
  const rel = reqPath === '/' ? '/index.html' : reqPath
  const abs = path.resolve(staticDir, `.${rel}`)
  const relative = path.relative(staticDir, abs)

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    res.writeHead(403).end('Forbidden')
    return true
  }

  try {
    const data = fs.readFileSync(abs)
    const ext = path.extname(abs).toLowerCase()
    res.setHeader('Content-Type', MIME_MAP[ext] ?? 'application/octet-stream')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.writeHead(200).end(data)
  } catch {
    // Try index.html for SPA fallback
    if (!reqPath.includes('.')) {
      try {
        const indexData = fs.readFileSync(path.resolve(staticDir, 'index.html'))
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.writeHead(200).end(indexData)
        return true
      } catch {
        // fall through
      }
    }
    res.writeHead(404).end('Not found')
  }
  return true
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const peerId = await loadOrCreatePeerId(args.dataDir)

  const node = await createLibp2p({
    peerId,
    addresses: {
      listen: [
        `/ip4/0.0.0.0/tcp/${args.tcpPort}`,
        `/ip6/::/tcp/${args.tcpPort}`,
        `/ip4/0.0.0.0/tcp/${args.wsPort}/ws`,
        `/ip6/::/tcp/${args.wsPort}/ws`,
      ],
    },
    transports: [tcp(), webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: {
      identify: identify(),
      relay: circuitRelayServer() as any,
      pubsub: gossipsub({
        allowPublishToZeroTopicPeers: true,
      }) as any,
    },
  } as any)

  await node.start()

  const pubsub: any = node.services.pubsub
  await pubsub.subscribe(args.topic)

  const selfId = node.peerId.toString()
  const getMultiaddrs = () => node.getMultiaddrs().map((a: any) => a.toString())

  // Track connected peers
  node.addEventListener('peer:connect', (evt: any) => {
    const id = evt.detail?.remotePeer?.toString?.() ?? evt.detail?.toString?.() ?? ''
    if (id) console.log(`[relay] peer connected: ${id}`)
  })

  node.addEventListener('peer:disconnect', (evt: any) => {
    const id = evt.detail?.remotePeer?.toString?.() ?? evt.detail?.toString?.() ?? ''
    if (id) console.log(`[relay] peer disconnected: ${id}`)
  })

  // HTTP server for static files + relay info API
  const staticDir = path.resolve(process.cwd(), 'dist')
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')

    // CORS
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end()
      return
    }

    if (url.pathname === '/api/relay-info') {
      const info = {
        peerId: selfId,
        multiaddrs: getMultiaddrs(),
        topic: args.topic,
      }
      res.setHeader('Content-Type', 'application/json')
      res.writeHead(200).end(JSON.stringify(info))
      return
    }

    serveStatic(staticDir, req, res)
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(args.httpPort, args.httpHost, () => resolve())
  })

  console.log(`Relay PeerId: ${selfId}`)
  console.log('Listening on:')
  for (const a of node.getMultiaddrs()) {
    console.log(`  ${a.toString()}`)
  }
  console.log(`HTTP server: http://${args.httpHost === '0.0.0.0' ? '127.0.0.1' : args.httpHost}:${args.httpPort}`)
  console.log(`Relay info: http://${args.httpHost === '0.0.0.0' ? '127.0.0.1' : args.httpHost}:${args.httpPort}/api/relay-info`)
  console.log(`Topic: ${args.topic}`)

  const shutdown = async () => {
    console.log('\n[relay] shutting down...')
    httpServer.close()
    await node.stop()
    process.exit(0)
  }

  process.on('SIGINT', () => shutdown())
  process.on('SIGTERM', () => shutdown())
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
