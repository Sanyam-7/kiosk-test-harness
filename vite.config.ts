import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiBase = env.VITE_API_BASE_URL || 'https://qa-app.beconversive.com'
  const convApiBase = env.VITE_CONV_API_BASE_URL || env.VITE_ADMIN_API_BASE_URL || 'https://qa-api.txtbox.in'
  return {
    plugins: [
      react(),
      // `npm run demo` only: swap src/api.ts for src/api.demo.ts (sample conversation, no API key needed)
      mode === 'demo' && {
        name: 'demo-api',
        enforce: 'pre' as const,
        resolveId(source: string, importer?: string) {
          if (importer && !importer.includes("node_modules") && /[\\/]src[\\/]/.test(importer) && /(^|\/)api$/.test(source)) {
            return path.resolve(process.cwd(), 'src/api.demo.ts')
          }
          return null
        },
      },
      // Local dev: serve /api/tts before the proxy catches /api/*
      {
        name: 'tts-dev',
        configureServer(server) {
          server.middlewares.use('/api/tts', (req: IncomingMessage, res: ServerResponse, next: () => void) => {
            if (req.method !== 'POST') { next(); return }
            const ttsSecret = env.TTS_SECRET
            if (ttsSecret && (req.headers as Record<string, string | string[] | undefined>)['x-tts-secret'] !== ttsSecret) {
              res.writeHead(401); res.end(); return
            }
            const apiKey = env.ELEVENLABS_API_KEY
            const voiceId = env.ELEVENLABS_VOICE_ID
            const model = env.ELEVENLABS_TTS_MODEL || 'eleven_flash_v2_5'
            if (!apiKey || !voiceId) {
              res.writeHead(503, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'Set ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID in .env' }))
              return
            }
            let body = ''
            req.on('data', (chunk: Buffer) => { body += chunk.toString() })
            req.on('end', () => {
              void (async () => {
                try {
                  const { text } = JSON.parse(body) as { text?: string }
                  if (!text?.trim()) { res.writeHead(400); res.end(); return }
                  const upstream = await fetch(
                    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream`,
                    {
                      method: 'POST',
                      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
                      body: JSON.stringify({ text: text.trim(), model_id: model, voice_settings: { stability: 0.5, similarity_boost: 0.75 } }),
                    }
                  )
                  if (!upstream.ok || !upstream.body) { res.writeHead(502); res.end(); return }
                  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' })
                  const reader = upstream.body.getReader()
                  const pump = (): Promise<void> => reader.read().then(({ done, value }) => {
                    if (done) { res.end(); return }
                    res.write(value)
                    return pump()
                  })
                  await pump()
                } catch { res.writeHead(500); res.end() }
              })()
            })
          })
        },
      },
    ],
    server: {
      proxy: {
        '/api': { target: apiBase, changeOrigin: true, secure: true },
        '/v1': { target: apiBase, changeOrigin: true, secure: true },
        '/v2': { target: convApiBase, changeOrigin: true, secure: true },
        // Mirrors the /proxy/<env> rewrites in vercel.json
        ...Object.fromEntries(Object.entries({
          qa: 'https://qa-api.txtbox.in',
          staging: 'https://api.txtbox.in',
          aus: 'https://aus-api.sms-magic.com',
          eu: 'https://eu.api.sms-magic.com',
          us: 'https://api.sms-magic.com',
        }).map(([env, target]) => [`/proxy/${env}`, {
          target, changeOrigin: true, secure: true,
          rewrite: (p: string) => p.replace(new RegExp(`^/proxy/${env}`), ''),
        }])),
      }
    }
  }
})
