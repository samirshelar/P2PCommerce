import { defineConfig } from 'vite'

export default defineConfig({
  root: '.',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    open: false,
  },
  resolve: {
    alias: {
      'node:crypto': 'crypto',
      // @noble/curves v2 requires .js extension in exports but Vite's resolver strips it
      '@noble/curves/ed25519': '@noble/curves/ed25519.js',
    },
  },
  optimizeDeps: {
    include: ['libp2p', '@noble/curves/ed25519.js'],
  },
})
