/**
 * Browser libp2p node — runs entirely in the browser.
 *
 * Transports: WebSocket (to relay), WebRTC (peer-to-peer), Circuit Relay (fallback)
 * Services: identify, gossipsub
 * Protocol: DM_PROTOCOL for direct streams
 */

import { createLibp2p, type Libp2p } from 'libp2p'
import { webRTC } from '@libp2p/webrtc'
import { webSockets } from '@libp2p/websockets'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { gossipsub } from '@libp2p/gossipsub'
import { identify } from '@libp2p/identify'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { multiaddr } from '@multiformats/multiaddr'
import { peerIdFromString } from '@libp2p/peer-id'
import { createEd25519PeerId, createFromProtobuf, exportToProtobuf } from '@libp2p/peer-id-factory'
import { DM_PROTOCOL, GOSSIPSUB_TOPIC, type AnyMsg } from './types'

let node: Libp2p | null = null
let pubsub: any = null

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export type DMHandler = (msg: AnyMsg, remotePeerId: string) => void
export type PubsubHandler = (msg: AnyMsg) => void
export type PeerEventHandler = (peerId: string) => void

let dmHandler: DMHandler | null = null
let pubsubHandler: PubsubHandler | null = null
let peerConnectHandler: PeerEventHandler | null = null
let peerDisconnectHandler: PeerEventHandler | null = null

export function onDM(handler: DMHandler) { dmHandler = handler }
export function onPubsubMessage(handler: PubsubHandler) { pubsubHandler = handler }
export function onPeerConnect(handler: PeerEventHandler) { peerConnectHandler = handler }
export function onPeerDisconnect(handler: PeerEventHandler) { peerDisconnectHandler = handler }

export async function createBrowserNode(opts: {
  peerIdProtobuf?: Uint8Array
  relayAddr?: string
  topic?: string
}): Promise<{ node: Libp2p; peerId: string; peerIdProtobuf: Uint8Array }> {
  const topic = opts.topic ?? GOSSIPSUB_TOPIC

  // Load or create peer ID
  let peerId
  if (opts.peerIdProtobuf) {
    peerId = await createFromProtobuf(opts.peerIdProtobuf)
  } else {
    peerId = await createEd25519PeerId()
  }

  const peerIdProtobuf = exportToProtobuf(peerId)

  node = await createLibp2p({
    peerId,
    transports: [
      webSockets(),
      webRTC(),
      circuitRelayTransport(),
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: {
      identify: identify(),
      pubsub: gossipsub({
        allowPublishToZeroTopicPeers: true,
      }) as any,
    },
    connectionManager: {
      minConnections: 0,
    },
  } as any)

  pubsub = (node.services as any).pubsub

  // Handle incoming DM streams
  await node.handle(DM_PROTOCOL, async (incoming: any) => {
    try {
      const stream = incoming?.stream ?? incoming
      const connection = incoming?.connection
      const source = stream?.source ?? stream
      if (!source || typeof source[Symbol.asyncIterator] !== 'function') return

      const chunks: Uint8Array[] = []
      for await (const c of source) {
        const b = c instanceof Uint8Array ? c : c?.subarray?.()
        if (b instanceof Uint8Array) chunks.push(b)
      }
      if (!chunks.length) return

      const totalLen = chunks.reduce((sum, c) => sum + c.length, 0)
      const buf = new Uint8Array(totalLen)
      let offset = 0
      for (const c of chunks) {
        buf.set(c, offset)
        offset += c.length
      }

      const parsed = JSON.parse(decoder.decode(buf))
      const remotePeerId = connection?.remotePeer?.toString?.() ?? parsed.from ?? ''
      if (dmHandler) dmHandler(parsed, remotePeerId)
    } catch (err) {
      console.warn('[node] DM handler error:', err)
    }
  })

  // Subscribe to topic
  await pubsub.subscribe(topic)

  // Handle pubsub messages
  pubsub.addEventListener('message', (evt: any) => {
    try {
      const msg = evt.detail
      const data = msg?.data
      if (!data) return
      const bytes = data instanceof Uint8Array ? data : data.subarray?.()
      if (!(bytes instanceof Uint8Array)) return
      const parsed = JSON.parse(decoder.decode(bytes))
      if (pubsubHandler) pubsubHandler(parsed)
    } catch (err) {
      console.warn('[node] pubsub message error:', err)
    }
  })

  // Peer events
  node.addEventListener('peer:connect', (evt: any) => {
    const id = evt.detail?.remotePeer?.toString?.() ?? evt.detail?.toString?.() ?? ''
    if (id && peerConnectHandler) peerConnectHandler(id)
  })

  node.addEventListener('peer:disconnect', (evt: any) => {
    const id = evt.detail?.remotePeer?.toString?.() ?? evt.detail?.toString?.() ?? ''
    if (id && peerDisconnectHandler) peerDisconnectHandler(id)
  })

  await node.start()

  // Connect to relay if provided
  if (opts.relayAddr) {
    try {
      await node.dial(multiaddr(opts.relayAddr) as any)
      console.log('[node] connected to relay:', opts.relayAddr)
    } catch (err) {
      console.warn('[node] failed to connect to relay:', err)
    }
  }

  return {
    node,
    peerId: peerId.toString(),
    peerIdProtobuf: new Uint8Array(peerIdProtobuf),
  }
}

export async function publishToTopic(topic: string, data: unknown): Promise<void> {
  if (!pubsub) throw new Error('Node not started')
  const payload = encoder.encode(JSON.stringify(data))
  await pubsub.publish(topic, payload)
}

export async function sendDirectMessage(target: string, msg: unknown): Promise<void> {
  if (!node) throw new Error('Node not started')

  let stream: any
  if (target.startsWith('/')) {
    const ma = multiaddr(target)
    await node.dial(ma as any).catch(() => {})
    stream = await (node as any).dialProtocol(ma as any, DM_PROTOCOL)
  } else {
    const pid = peerIdFromString(target)
    await node.dial(pid as any)
    stream = await (node as any).dialProtocol(pid as any, DM_PROTOCOL)
  }

  const payload = encoder.encode(JSON.stringify(msg))

  if (typeof stream?.sink === 'function') {
    await stream.sink(
      (async function* () {
        yield payload
      })()
    )
  } else if (typeof stream?.sendData === 'function') {
    stream.sendData(payload)
    await stream.sendCloseWrite?.()
  } else {
    throw new Error('Unsupported stream API')
  }
}

export async function dialPeer(target: string): Promise<void> {
  if (!node) throw new Error('Node not started')
  if (target.startsWith('/')) {
    await node.dial(multiaddr(target) as any)
  } else {
    await node.dial(peerIdFromString(target) as any)
  }
}

export function getConnectedPeers(): string[] {
  if (!node) return []
  return (node as any).getPeers().map((p: any) => p.toString())
}

export function getMultiaddrs(): string[] {
  if (!node) return []
  return node.getMultiaddrs().map((a: any) => a.toString())
}

export function getNode(): Libp2p | null {
  return node
}

export async function stopNode(): Promise<void> {
  if (node) {
    await node.stop()
    node = null
    pubsub = null
  }
}

export { exportToProtobuf, createEd25519PeerId }
