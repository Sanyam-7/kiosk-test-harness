// Vercel Edge Function — proxies text to ElevenLabs TTS stream.
// Auth: HMAC-SHA256 signature + timestamp to prevent replay attacks.
// Set HMAC_SECRET in Vercel env vars (server-only, no VITE_ prefix).
export const config = { runtime: 'edge' }

const SIG_WINDOW_MS = 30_000  // reject requests older than 30s (replay protection)

async function verifySignature(secret: string, text: string, ts: string, sig: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
  )
  const data = new TextEncoder().encode(`${ts}:${text}`)
  const sigBytes = Uint8Array.from(atob(sig), c => c.charCodeAt(0))
  return crypto.subtle.verify('HMAC', key, sigBytes, data)
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })

  let text: string, ts: string, sig: string
  try {
    const body = await req.json() as { text?: string; ts?: string; sig?: string }
    text = (body.text ?? '').trim()
    ts   = body.ts ?? ''
    sig  = body.sig ?? ''
  } catch {
    return new Response('Bad Request', { status: 400 })
  }
  if (!text) return new Response('empty text', { status: 400 })

  const hmacSecret = process.env.HMAC_SECRET
  if (hmacSecret) {
    // Reject missing signature
    if (!ts || !sig) return new Response('Unauthorized', { status: 401 })

    // Reject stale timestamps (replay attack)
    if (Math.abs(Date.now() - Number(ts)) > SIG_WINDOW_MS) {
      return new Response('Request expired', { status: 401 })
    }

    const valid = await verifySignature(hmacSecret, text, ts, sig).catch(() => false)
    if (!valid) return new Response('Invalid signature', { status: 401 })
  }

  const apiKey = process.env.ELEVENLABS_API_KEY
  const voiceId = process.env.ELEVENLABS_VOICE_ID
  const model   = process.env.ELEVENLABS_TTS_MODEL ?? 'eleven_flash_v2_5'

  if (!apiKey || !voiceId) return new Response('TTS not configured', { status: 503 })

  const upstream = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream`,
    {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        model_id: model,
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    }
  )

  if (!upstream.ok) return new Response('ElevenLabs error', { status: 502 })

  return new Response(upstream.body, {
    headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' },
  })
}
