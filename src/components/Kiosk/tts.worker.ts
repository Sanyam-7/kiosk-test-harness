// Kokoro voice runs here, off the page's main thread, so making the audio never freezes the screen.
type KokoroTts = { generate: (text: string, opts: { voice: string }) => Promise<{ toBlob: () => Blob }> }
let ttsPromise: Promise<KokoroTts> | null = null

function loadTts(): Promise<KokoroTts> {
  if (!ttsPromise) {
    ttsPromise = (async () => {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      const { KokoroTTS } = await import(/* @vite-ignore */ 'https://cdn.jsdelivr.net/npm/kokoro-js/+esm')
      return KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'q8', device: 'wasm' })
    })()
    ttsPromise.catch(() => { ttsPromise = null })
  }
  return ttsPromise
}

self.onmessage = async (e: MessageEvent<{ id: number; text?: string }>) => {
  const { id, text } = e.data
  try {
    const tts = await loadTts()
    if (!text) { self.postMessage({ id, ok: true }); return }   // warm-up only
    const audio = await tts.generate(text, { voice: 'af_heart' })
    self.postMessage({ id, ok: true, blob: audio.toBlob() })
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err) })
  }
}
