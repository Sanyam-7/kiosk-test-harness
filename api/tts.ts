// Vercel Edge Function — proxies text to ElevenLabs TTS stream.
// API key lives only in server env (ELEVENLABS_API_KEY), never sent to the browser.
// Caller must supply the shared secret in x-tts-secret (set TTS_SECRET in Vercel env vars).
export const config = { runtime: 'edge' }

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })

  const secret = process.env.TTS_SECRET
  if (secret && req.headers.get('x-tts-secret') !== secret) {
    return new Response('Unauthorized', { status: 401 })
  }

  let text: string
  try {
    const body = await req.json() as { text?: string }
    text = (body.text ?? '').trim()
  } catch {
    return new Response('Bad Request', { status: 400 })
  }
  if (!text) return new Response('empty text', { status: 400 })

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
