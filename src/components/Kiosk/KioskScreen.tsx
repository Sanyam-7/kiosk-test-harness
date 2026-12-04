import { useState, useEffect, useRef, useCallback } from 'react'

// ── ElevenLabs TTS (via /api/tts server route — API key never touches the browser) ──
// ponytail: LRU-ish blob cache, max 100 entries, page-reload clears it
const _elCache = new Map<string, Blob>()
// Module-level ref so resetToWelcome can kill audio immediately (before React cleanup)
let _activeAudio: HTMLAudioElement | null = null

async function signRequest(text: string): Promise<{ ts: string; sig: string } | null> {
  const secret = import.meta.env.VITE_HMAC_SECRET as string | undefined
  if (!secret) return null
  const ts = String(Date.now())
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  )
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}:${text}`))
  const sig = btoa(String.fromCharCode(...new Uint8Array(sigBuf)))
  return { ts, sig }
}

async function fetchTTS(text: string, signal: AbortSignal): Promise<Blob | null> {
  if (!text.trim()) return null
  if (_elCache.has(text)) return _elCache.get(text)!
  try {
    const auth = await signRequest(text)
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, ...(auth ?? {}) }),
      signal,
    })
    if (!res.ok) return null
    const blob = await res.blob()
    if (_elCache.size >= 100) _elCache.delete(_elCache.keys().next().value!)
    _elCache.set(text, blob)
    return blob
  } catch {
    return null
  }
}

import * as api from '../../api'
import { storage } from '../../storage'
import type { SessionNode, SessionEnvelope, RequestLog } from '../../types'
import NodeRenderer, { FaceScanLoader, type AnswerPayload } from './NodeRenderer'
import { isPhoneNode, maskPhone, isReadyPrompt, isReadyText } from './phone'
import './Kiosk.css'


// Debug helper: open DevTools console on the device and call window.__ttsDebug()
;(window as typeof window & { __ttsDebug?: () => void }).__ttsDebug = () => {
  const s = window.speechSynthesis
  console.log('voices:', s?.getVoices().length, '| speaking:', s?.speaking, '| paused:', s?.paused)
}

function unlockAudio() {
  try {
    const a = new Audio()
    a.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA'
    a.play().catch(() => {})
  } catch { /* ignore */ }
  try {
    if (window.speechSynthesis) {
      const u = new SpeechSynthesisUtterance(' ')
      u.volume = 0
      window.speechSynthesis.speak(u)
    }
  } catch { /* ignore */ }
}

type Screen = 'welcome' | 'loading' | 'flow' | 'ended' | 'error'
type HistoryItem = { role: 'bot' | 'user'; text: string; imageUrl?: string; fileMime?: string; fileName?: string }


const IDLE_TIMEOUT_MS  = 150_000
const COUNTDOWN_START  = 30
const SCAN_FINISH_MS   = 1000   // how long the completed face-check (full ring, all ticks) stays before the next step

// The welcome screen already greets the patient, so a short greeting at the start of the
// flow's first message ("Welcome to the Hospital.", "Hello!") is dropped instead of repeated.
const GREETING = /^(hello|hi|hey|welcome|good (morning|afternoon|evening))\b/i
function dropGreeting(text: string): string {
  const sentences = text.match(/[^.!?]+[.!?]+\s*|[^.!?]+$/g) ?? [text]
  let i = 0
  while (i < sentences.length - 1 && GREETING.test(sentences[i].trim()) && sentences[i].trim().split(/\s+/).length <= 6) i++
  return i ? sentences.slice(i).join('').trim() : text
}

// What the patient sees while the server works on their answer, instead of a blank screen
function waitingText(a: AnswerPayload, node: SessionNode | null): { title: string; detail?: string } {
  if (a.type === 'file') {
    return node?.input?.capture_type === 'id'
      ? { title: 'Reading your ID card…' }
      : { title: 'Uploading your document…' }
  }
  if (a.type === 'option') return { title: 'Got it', detail: a.label ?? undefined }
  if (node?.input?.inbound_type === 'otp') return { title: 'Checking your code…' }
  if (node && isPhoneNode(node)) return { title: 'Checking your number…', detail: maskPhone(a.value) }
  return { title: ONE_MOMENT }
}
const ONE_MOMENT = 'One moment please'

// Steps with only one possible answer ("Say ready…", a single "Okay" option) are answered by the
// kiosk itself: the patient reads the message, then sees a loader instead of a button.
const READY_ANSWER_MS = 1200   // "Thank you, your number is verified." then straight on
const ACK_ANSWER_MS   = 3000   // "…please wait while we get you a token number." with a loader
function autoAnswerFor(node: SessionNode | null, nodes: SessionNode[]): { answer: AnswerPayload; delayMs: number } | null {
  if (!node || node.error) return null   // the server didn't accept it: don't keep answering in a loop
  const opts = node.input?.options ?? []
  const asOptions = node.type === 'question_options' || (node.type === 'question_text' && node.input?.inbound_type === 'single_select' && opts.length > 0)
  if (asOptions) {
    if (opts.length !== 1) return null
    const o = opts[0]
    // A question_text with options takes the label as text, the same way NodeRenderer sends it
    const answer: AnswerPayload = node.type === 'question_options'
      ? { type: 'option', option_id: o.id, label: o.label }
      : { type: 'text', value: o.label }
    return { answer, delayMs: ACK_ANSWER_MS }
  }
  if (node.type === 'question_text' && node.input?.inbound_type !== 'otp' && nodes.some(isReadyPrompt)) {
    return { answer: { type: 'text', value: 'ready' }, delayMs: READY_ANSWER_MS }
  }
  return null
}

function WaitingCard({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className="kiosk-waiting" role="status" aria-live="polite">
      <span className="kiosk-waiting-spin" aria-hidden="true" />
      <p className="kiosk-waiting-title">{title}</p>
      {detail && <p className="kiosk-waiting-detail">{detail}</p>}
    </div>
  )
}

// Hospital name with today's date and the time, at the top of every kiosk screen
function BrandHeader() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    // tick on the minute so the clock never lags
    let t: ReturnType<typeof setTimeout>
    const tick = () => { setNow(new Date()); t = setTimeout(tick, 60_000 - (Date.now() % 60_000)) }
    t = setTimeout(tick, 60_000 - (Date.now() % 60_000))
    return () => clearTimeout(t)
  }, [])
  const date = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
  const time = now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return (
    <header className="kiosk-brand">
      <div className="kiosk-brand-name">
        <span className="kiosk-brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M9.5 3h5v6.5H21v5h-6.5V21h-5v-6.5H3v-5h6.5z" /></svg>
        </span>
        <span><strong>MEDNET</strong> Hospital</span>
      </div>
      <p className="kiosk-brand-time">
        <span>{date}</span>
        <span className="kiosk-brand-dot" aria-hidden="true">·</span>
        <time dateTime={now.toISOString()}>{time}</time>
      </p>
    </header>
  )
}

// Extract token number (and optional counter) from the bot's end message.
// Matches "your token number is A-03" / "token is #B-12" / "counter 5".
function extractToken(text: string): { number: string; counter?: string } | null {
  const m = text.match(/token\s+(?:number|no\.?)?\s*(?:is\s+)?#?([A-Z0-9][-A-Z0-9]*)/i)
  if (!m) return null
  const cm = text.match(/counter\s+#?(\w+)/i)
  return { number: m[1], counter: cm?.[1] }
}

// Sentences of a message (used to drop the "Say ready…" sentence)
function splitSentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+["”')\]]*\s*|[^.!?]+$/g) ?? [text]).map(s => s.trim()).filter(Boolean)
}

// Split text into words, keeping '\n' as a marker for line breaks
function splitWords(text: string): string[] {
  return text.split(/(\n)/).flatMap(part =>
    part === '\n' ? ['\n'] : part.split(/\s+/).filter(Boolean)
  )
}

function answerText(a: AnswerPayload): string {
  if (a.type === 'text')   return a.value
  if (a.type === 'option') return a.label ?? '✓ Selected'
  return '📷 Photo captured'
}

export default function KioskScreen({ logs: _logs }: { logs: RequestLog[] }) {
  const [screen, setScreen]             = useState<Screen>('welcome')
  const [nodes, setNodes]               = useState<SessionNode[]>([])
  const [errorMsg, setErrorMsg]         = useState('')
  const [countdown, setCountdown]       = useState<number | null>(null)
  const [historyOpen, setHistoryOpen]    = useState(false)
  const [staffHelp, setStaffHelp]        = useState(false)   // "Ask staff for help" pop-up open
  // ponytail: no staff-alert service yet — wire the real notification in where setStaffHelp(true) is called
  const [submitting, setSubmitting]     = useState(false)

  // typewriter + history
  const [history, setHistory]             = useState<HistoryItem[]>([])
  const [currentBotText, setCurrentBotText] = useState('')
  const [shownCount, setShownCount]       = useState(0)
  const [typewriterDone, setTypewriterDone] = useState(true)
  const [pendingFinal, setPendingFinal]   = useState(false)
  const [scanPhotoUrl, setScanPhotoUrl]   = useState<string | null>(null)  // face photo being checked
  const [scanDone, setScanDone]           = useState(false)                 // answer arrived: finish the loader
  const [endText, setEndText]             = useState('')                    // last message, shown on the Thank-you page
  const [waiting, setWaiting]             = useState<{ title: string; detail?: string } | null>(null)
  useEffect(() => { if (currentBotText) setWaiting(null) }, [currentBotText])
  const lastBotTextRef                    = useRef('')
  useEffect(() => { if (currentBotText) lastBotTextRef.current = currentBotText }, [currentBotText])
  const scanRef                           = useRef<string | null>(null)
  const scanFinishTimer                   = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => { scanRef.current = scanPhotoUrl }, [scanPhotoUrl])
  const clearScan = useCallback(() => {
    clearTimeout(scanFinishTimer.current)
    setScanPhotoUrl(null)
    setScanDone(false)
  }, [])

  // Each real API response increments nodesGen; processedGen tracks the last one
  // the bot-message effect already handled. This fires on every new response
  // regardless of whether node_ids changed, so normal progression, loops, and
  // error retries all trigger the typewriter correctly.
  const nodesGenRef      = useRef(0)
  const processedGenRef  = useRef(0)
  const firstMessageRef  = useRef(false)   // next bot message is the first of a new check-in
  const historyEndRef    = useRef<HTMLDivElement>(null)
  const idempotencyKey   = useRef('')
  const pendingAnswer    = useRef<AnswerPayload | null>(null)

  const idleTimer           = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const countdownInterval   = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const endResetTimer       = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const countdownRef        = useRef(0)
  const autoSkippedGenRef   = useRef(0)

  // ── Idle timer ───────────────────────────────────────────────────────────
  const clearCountdown = useCallback(() => {
    clearInterval(countdownInterval.current)
    setCountdown(null)
  }, [])

  const resetToWelcome = useCallback(async () => {
    clearInterval(endResetTimer.current)   // stop the Thank-you countdown too
    clearScan()
    clearCountdown()
    clearTimeout(idleTimer.current)
    const sess = storage.getSession()
    if (sess) {
      // Close the old session in the background: the patient shouldn't wait 2–3s for the server
      storage.clearSession()
      api.deleteSession(sess.session_id, sess.api_key).catch(() => { /* best-effort */ })
    }
    setNodes([])
    setHistory(h => { h.forEach(i => i.imageUrl && URL.revokeObjectURL(i.imageUrl)); return [] })
    storage.clearHistory()
    _activeAudio?.pause(); _activeAudio = null
    window.speechSynthesis?.cancel()
    setCurrentBotText('')
    setShownCount(0)
    setTypewriterDone(true)
    setPendingFinal(false)
    setEndText('')
    setWaiting(null)
    autoSkippedGenRef.current = 0
    setScreen('welcome')
  }, [clearCountdown, clearScan])

  const startCountdown = useCallback(() => {
    countdownRef.current = COUNTDOWN_START
    setCountdown(COUNTDOWN_START)
    countdownInterval.current = setInterval(() => {
      countdownRef.current -= 1
      setCountdown(countdownRef.current)
      if (countdownRef.current <= 0) {
        clearInterval(countdownInterval.current)
        resetToWelcome()
      }
    }, 1_000)
  }, [resetToWelcome])

  const resetIdleTimer = useCallback(() => {
    clearTimeout(idleTimer.current)
    clearCountdown()
    idleTimer.current = setTimeout(startCountdown, IDLE_TIMEOUT_MS - COUNTDOWN_START * 1_000)
  }, [clearCountdown, startCountdown])

  useEffect(() => {
    if (screen !== 'flow') {
      clearTimeout(idleTimer.current)
      clearCountdown()
      return
    }
    const events = ['pointerdown', 'keydown', 'touchstart']
    const handler = () => resetIdleTimer()
    events.forEach(e => window.addEventListener(e, handler, { passive: true }))
    resetIdleTimer()
    return () => {
      events.forEach(e => window.removeEventListener(e, handler))
      clearTimeout(idleTimer.current)
      clearCountdown()
    }
  }, [screen, resetIdleTimer, clearCountdown])

  // ── Unlock audio on first user gesture (iOS/iPad autoplay policy) ───────
  useEffect(() => {
    const events = ['touchend', 'pointerup', 'click'] as const
    events.forEach(e => window.addEventListener(e, unlockAudio, { once: true, passive: true }))
    return () => events.forEach(e => window.removeEventListener(e, unlockAudio))
  }, [])

  // ── Detect new bot messages when nodes change ────────────────────────────
  useEffect(() => {
    if (processedGenRef.current >= nodesGenRef.current) return
    processedGenRef.current = nodesGenRef.current
    const showNext = () => {
      if (!nodes.length) return
      let botText = nodes.flatMap(n => n.messages.map(m => m.text)).filter(Boolean).join(' ')
      if (firstMessageRef.current) { firstMessageRef.current = false; botText = dropGreeting(botText) }
      // "Say ready when…" is answered by the kiosk, so that sentence is not shown or read out
      if (nodes.some(isReadyPrompt)) botText = splitSentences(botText).filter(s => !isReadyText(s)).join(' ')
      const hasRealText = nodes.some(n => n.messages?.some(m => m.text?.trim()))
      if (botText) setCurrentBotText(botText)
      else if (!hasRealText && nodes.some(n => n.type === 'question_text')) {
        // Webhook pass-through — show spinner, block input until auto-skip advances
        setWaiting({ title: ONE_MOMENT })
        setTypewriterDone(false)
      } else { setWaiting(null); setTypewriterDone(true) }
      if (nodes.some(n => n.type === 'end')) setPendingFinal(true)
    }
    // Face check finished: let the ring complete and the last tick show, then move on
    if (scanRef.current) {
      setScanDone(true)
      clearTimeout(scanFinishTimer.current)
      scanFinishTimer.current = setTimeout(() => {
        setScanPhotoUrl(null)
        setScanDone(false)
        showNext()
      }, SCAN_FINISH_MS)
      return
    }
    showNext()
  }, [nodes])
  useEffect(() => () => clearTimeout(scanFinishTimer.current), [])

  // ── Sentence reveal + ElevenLabs TTS ─────────────────────────────────────
  useEffect(() => {
    if (!currentBotText) return
    setShownCount(0)
    setTypewriterDone(false)

    let cancelled = false
    let audioEl: HTMLAudioElement | null = null
    let twTimer: ReturnType<typeof setTimeout> | null = null
    let revealStarted = false

    const words = splitWords(currentBotText)

    // Text reveal starts only when audio begins (onplaying), so text and voice are synced.
    // msPerWord derived from audio duration so words appear at the same rate as TTS speaks.
    // Called once; subsequent calls are no-ops.
    const startReveal = (msPerWord = 350) => {
      if (revealStarted) return
      revealStarted = true
      let i = 0
      const next = () => {
        if (cancelled) return
        i++
        setShownCount(i)
        if (i >= words.length) { setTypewriterDone(true); return }
        // newline markers are instant; words appear paced to TTS duration
        twTimer = setTimeout(next, words[i] === '\n' ? 0 : msPerWord)
      }
      twTimer = setTimeout(next, 50)
    }

    const speakWithBrowser = () => {
      if (cancelled) return
      if (!window.speechSynthesis) return
      const synth = window.speechSynthesis
      synth.cancel()
      // iOS drops an utterance spoken immediately after cancel() — wait 100ms
      setTimeout(() => {
        if (cancelled) return
        const voices = synth.getVoices()
        const best = voices.find(v => /samantha/i.test(v.name))
          ?? voices.find(v => v.localService && /en[-_]US/i.test(v.lang))
          ?? voices.find(v => /en/i.test(v.lang))
        const utt = new SpeechSynthesisUtterance(currentBotText)
        utt.rate = 0.95
        utt.lang = best?.lang ?? 'en-US'
        if (best) utt.voice = best
        synth.speak(utt)
        if (synth.paused) synth.resume()
      }, 100)
    }

    const ac = new AbortController()
    // 6s timeout: abort fetch and start reveal anyway so the user isn't stuck
    const timeoutId = setTimeout(() => { ac.abort(); startReveal() }, 6000)

    fetchTTS(currentBotText, ac.signal).then(blob => {
      clearTimeout(timeoutId)
      if (cancelled) return
      if (blob) {
        const url = URL.createObjectURL(blob)
        audioEl = new Audio(url)
        _activeAudio = audioEl
        audioEl.onplaying = () => {
          // pace words to match TTS: total duration / word count
          const dur = audioEl!.duration
          const wordCount = words.filter(w => w !== '\n').length
          const msPerWord = dur > 0 && wordCount > 0 ? (dur * 1000) / wordCount : 350
          startReveal(msPerWord)
        }
        audioEl.play().catch(() => { speakWithBrowser(); startReveal() })
        audioEl.onended = () => { URL.revokeObjectURL(url); _activeAudio = null }
        return
      }
      speakWithBrowser()
      startReveal()
    })

    return () => {
      cancelled = true
      clearTimeout(timeoutId)
      ac.abort()
      if (twTimer) clearTimeout(twTimer)
      audioEl?.pause()
      audioEl = null
      _activeAudio = null
      window.speechSynthesis?.cancel()
    }
  }, [currentBotText])

  // ── Scroll history to bottom ─────────────────────────────────────────────
  useEffect(() => {
    // setTimeout lets the camera overlay unmount and the history item paint
    // before scrolling, so the photo is visible immediately after "Use This"
    const t = setTimeout(() => historyEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 50)
    return () => clearTimeout(t)
  }, [history])

  // ── Trigger end after typewriter finishes ────────────────────────────────
  const triggerEnded = useCallback(() => {
    setEndText(lastBotTextRef.current)
    setScreen('ended')
    let n = COUNTDOWN_START
    setCountdown(n)
    endResetTimer.current = setInterval(() => {
      n -= 1
      setCountdown(n)
      if (n <= 0) {
        clearInterval(endResetTimer.current)
        storage.clearSession()
        setNodes([])
        setHistory(h => { h.forEach(i => i.imageUrl && URL.revokeObjectURL(i.imageUrl)); return [] })
        storage.clearHistory()
        setCurrentBotText('')
        setShownCount(0)
        setCountdown(null)
        setScreen('welcome')
      }
    }, 1_000)
  }, [])

  useEffect(() => () => clearInterval(endResetTimer.current), [])

const END_MESSAGE_DELAY_MS = 1200  // the last message is repeated on the Thank-you page, so move on sooner (was 3000)

useEffect(() => {
  if (typewriterDone && pendingFinal) {
    const t = setTimeout(() => {
      setPendingFinal(false)
      triggerEnded()
    }, END_MESSAGE_DELAY_MS)
    return () => clearTimeout(t)
  }
}, [typewriterDone, pendingFinal, triggerEnded])

  // ── On mount: restore session ────────────────────────────────────────────
  useEffect(() => {
    const sess = storage.getSession()
    if (!sess) return
    ;(async () => {
      setScreen('loading')
      try {
        const envelope = await api.getSession(sess.session_id, sess.api_key)
        nodesGenRef.current++
        setNodes(envelope.nodes)
        setHistory(storage.getHistory())
        setScreen('flow')
      } catch (err: unknown) {
        storage.clearSession()
        const code = (err as { error_code?: string }).error_code
        if (code !== 'session_expired') { /* fall through */ }
        setScreen('welcome')
      }
    })()
  }, [])

  // ── Start flow ───────────────────────────────────────────────────────────
  const startFlow = useCallback(async () => {
    const apiKey = storage.getApiKey()
    const flowId = storage.getFlowId()
    if (!apiKey || !flowId) {
      setErrorMsg('Missing API key or flow ID. Configure them in the Admin panel.')
      setScreen('error')
      return
    }
    clearScan()
    lastBotTextRef.current = ''
    setEndText('')
    setWaiting(null)
    setScreen('loading')
    setHistory([])
    storage.clearHistory()
    setCurrentBotText('')
    setShownCount(0)
    setTypewriterDone(true)
    setPendingFinal(false)
    try {
      const envelope = await api.startFlow(flowId, apiKey)
      storage.setSession({
        session_id: envelope.session_id,
        api_key: apiKey,
        user_id: storage.getUserId(),
        flow_id: flowId,
        expires_at: envelope.expires_at,
      })
      firstMessageRef.current = true
      autoSkippedGenRef.current = 0
      nodesGenRef.current++
      setNodes(envelope.nodes)
      setScreen('flow')
      if (envelope.is_final) setPendingFinal(true)
    } catch (err: unknown) {
      setErrorMsg(extractMessage(err))
      setScreen('error')
    }
  }, [clearScan])

  // ── Send answer ──────────────────────────────────────────────────────────
  const sendAnswer = useCallback(async (answer: AnswerPayload, key: string, retry = 0) => {
    const sess = storage.getSession()
    if (!sess) { setScreen('welcome'); return }

    setSubmitting(true)
    try {
      let envelope
      if (answer.type === 'file') {
        envelope = await api.uploadFile(sess.session_id, sess.api_key, answer.file, key)
      } else {
        const input =
          answer.type === 'option'
            ? { type: 'option' as const, option_id: answer.option_id }
            : { type: 'text' as const, value: answer.value }
        envelope = await api.sendMessage(sess.session_id, sess.api_key, input, key)
      }

      nodesGenRef.current++
      setNodes(envelope.nodes)
      if (envelope.is_final) setPendingFinal(true)
    } catch (err: unknown) {
      const code   = (err as { error_code?: string }).error_code
      const status = (err as { status?: number }).status

      if ((status === 409 || code === 'duplicate_request') && retry < 2) {
        setTimeout(() => sendAnswer(answer, key, retry + 1), 500)
        return
      }
      clearScan()
      if (code === 'file_too_large' || code === 'invalid_file') {
        // Recoverable: show error on the active node, don't leave the flow screen.
        // The backend has already incremented its retry counter; the node stays
        // active so the user can try a smaller file or the backend routes out.
        setNodes(prev => {
          if (!prev.length) return prev
          const last = prev[prev.length - 1]
          return [...prev.slice(0, -1), { ...last, error: { code: code ?? 'file_too_large', message: extractMessage(err) } }]
        })
        setTypewriterDone(true)
        setWaiting(null)
        clearScan()
        return
      }
      if (code === 'invalid_option_id') {
        setErrorMsg("Invalid option — please restart.")
        setHistory(h => { h.forEach(i => i.imageUrl && URL.revokeObjectURL(i.imageUrl)); return [] })
        setScreen('error')
        return
      }
      if (code === 'session_expired' || code === 'session_ended' || status === 404) {
        storage.clearSession()
        setHistory(h => { h.forEach(i => i.imageUrl && URL.revokeObjectURL(i.imageUrl)); return [] })
        setScreen('welcome')
        return
      }
      // engine_error means the flow engine has no more nodes — treat as graceful end.
      // This happens when the final node returns inbound_type != "none" so the session
      // stays active, and the next continue call causes the engine to fail.
      if (code === 'engine_error') {
        storage.clearSession()
        triggerEnded()
        return
      }
      setErrorMsg(extractMessage(err))
      setHistory(h => { h.forEach(i => i.imageUrl && URL.revokeObjectURL(i.imageUrl)); return [] })
      setScreen('error')
    } finally {
      setSubmitting(false)
    }
  }, [triggerEnded, clearScan])

  // ── Auto-advance question_text nodes with no real message (webhook pass-through) ──
  useEffect(() => {
    if (submitting) return
    const hasRealText = nodes.some(n => n.messages?.some(m => m.text?.trim()))
    if (hasRealText) return
    const waitNode = nodes.slice().reverse().find(n => n.type === 'question_text')
    if (!waitNode) return
    if (autoSkippedGenRef.current >= nodesGenRef.current) return
    autoSkippedGenRef.current = nodesGenRef.current
    const key = crypto.randomUUID()
    idempotencyKey.current = key
    sendAnswer({ type: 'text', value: '' }, key)
  }, [nodes, submitting, sendAnswer])

  // ── Session moved on without a tap here (file uploaded from the phone) ─────
  const onAdvance = useCallback((env: SessionEnvelope) => {
    const botEntry = currentBotText ? { role: 'bot' as const, text: currentBotText } : null
    setHistory(h => {
      const updated = [...h, ...(botEntry ? [botEntry] : []), { role: 'user' as const, text: 'File uploaded from phone' }]
      storage.setHistory(updated)
      return updated
    })
    setCurrentBotText('')
    setShownCount(0)
    setTypewriterDone(false)
    nodesGenRef.current++
    setNodes(env.nodes)
    if (env.is_final) setPendingFinal(true)
  }, [currentBotText])

  // ── Active input node ────────────────────────────────────────────────────
  const activeInputNode = nodes
    .slice()
    .reverse()
    .find(n => ['question_text', 'question_options', 'question_capture'].includes(n.type)) ?? null

  const onAnswer = useCallback((answer: AnswerPayload) => {
    // push current bot message + user answer to history
    const botEntry = currentBotText ? { role: 'bot' as const, text: currentBotText } : null
    // Reuse the previewUrl created in NodeRenderer (already an object URL); avoids a second createObjectURL on the same File.
    const fileUrl  = answer.type === 'file' ? (answer.previewUrl ?? URL.createObjectURL(answer.file)) : undefined
    const fileMime = answer.type === 'file' ? answer.file.type : undefined
    const fileName = answer.type === 'file' ? answer.file.name : undefined
    const userEntry = { role: 'user' as const, text: answerText(answer), imageUrl: fileUrl, fileMime, fileName }
    setHistory(h => {
      const updated = [...h, ...(botEntry ? [botEntry] : []), userEntry]
      storage.setHistory(updated)
      return updated
    })
    // Same rule NodeRenderer uses: camera capture that is not an ID card = face
    const ct = activeInputNode?.input?.capture_type
    const isFaceCapture = activeInputNode?.type === 'question_capture' && !!ct && ct !== 'file' && ct !== 'id'
    setScanPhotoUrl(answer.type === 'file' && isFaceCapture ? (fileUrl ?? null) : null)
    setWaiting(waitingText(answer, activeInputNode))
    setCurrentBotText('')
    setShownCount(0)
    setTypewriterDone(false)
    idempotencyKey.current = crypto.randomUUID()
    pendingAnswer.current = answer
    sendAnswer(answer, idempotencyKey.current)
  }, [currentBotText, sendAnswer, activeInputNode])

  // One-answer steps: once the message has been shown, answer for the patient after a short wait
  const autoStep = screen === 'flow' && !pendingFinal ? autoAnswerFor(activeInputNode, nodes) : null
  const autoStepRef = useRef(autoStep)
  autoStepRef.current = autoStep
  const autoStepKey = autoStep ? `${nodesGenRef.current}` : ''
  useEffect(() => {
    if (!autoStepKey || !typewriterDone || submitting) return
    const step = autoStepRef.current
    if (!step) return
    const t = setTimeout(() => onAnswer(step.answer), step.delayMs)
    return () => clearTimeout(t)
  }, [autoStepKey, typewriterDone, submitting, onAnswer])

  const isIdle = countdown !== null && screen === 'flow'

  // ── Render ───────────────────────────────────────────────────────────────
  return (
    <div className={`kiosk-screen${isIdle ? ' is-idle' : ''}`} role="main">

      {/* progress bar */}
      {(screen === 'loading' || submitting) && <div className="kiosk-progress" />}

      <BrandHeader />

      {/* Slow, faded brand-colour background */}
      <div className="kiosk-bg" aria-hidden="true"><span /><span /><span /></div>

      {/* Conversation so far: a round chat button, filled so it is easy to spot */}
      <button
        className={`history-toggle${historyOpen ? ' is-open' : ''}`}
        onClick={() => setHistoryOpen(o => !o)}
        aria-label={historyOpen ? 'Close conversation' : 'Show conversation'}
        aria-expanded={historyOpen}
      >
        {historyOpen
          ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" /></svg>
          : <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.5c-4.97 0-9 3.4-9 7.6 0 2.25 1.16 4.27 3 5.66V20.5l3.53-1.94c.8.17 1.62.26 2.47.26 4.97 0 9-3.4 9-7.71S16.97 3.5 12 3.5Z" /><circle cx="8" cy="11.2" r="1.15" className="chat-dot" /><circle cx="12" cy="11.2" r="1.15" className="chat-dot" /><circle cx="16" cy="11.2" r="1.15" className="chat-dot" /></svg>}
      </button>

      {/* Start new session — visible mid-flow so staff can reset for next user */}
      {(screen === 'flow' || screen === 'ended' || screen === 'error') && (
        <button className="kiosk-reset-btn" onClick={resetToWelcome} title="Start new session">
          {/* one round arrow back to the start */}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
            <path d="M3.5 4v4.5H8" />
          </svg>
          New Session
        </button>
      )}

      {/* ── screens ── */}

      {screen === 'welcome' && (
        <div className="kiosk-welcome">
          <div className="welcome-card">
            <h1 className="welcome-headline">Hello, welcome<br />to the hospital.</h1>
            <p className="welcome-sub">Touch the button below to begin your check-in.</p>
            <button className="kiosk-begin-btn" onClick={() => { unlockAudio(); startFlow() }} aria-label="Start check-in">
              <TouchIcon />
            </button>
          </div>
        </div>
      )}

      {screen === 'loading' && (
        <div className="kiosk-loading">
          <WaitingCard title="Starting your check-in…" />
        </div>
      )}

      {screen === 'flow' && (
        <div className="kiosk-flow">
          {/* typewriter stage */}
          <div className="kiosk-stage">
            {currentBotText && (
              <div className="typewriter-wrap">
                <p className="typewriter-text" aria-label={currentBotText}>
                  {splitWords(currentBotText).map((w, i) =>
                    w === '\n'
                      ? <br key={i} />
                      : <span key={i} className={`tw-word${i < shownCount ? ' is-in' : ''}`}>{w}{' '}</span>
                  )}
                </p>
              </div>
            )}
            {!currentBotText && scanPhotoUrl && <FaceScanLoader photoUrl={scanPhotoUrl} done={scanDone} />}
            {!currentBotText && !scanPhotoUrl && (waiting || submitting) && (
              <WaitingCard {...(waiting ?? { title: ONE_MOMENT })} />
            )}
            {/* One-answer step with nothing left to read: straight to the loader */}
            {!currentBotText && !scanPhotoUrl && !waiting && !submitting && autoStep && (
              <WaitingCard title={ONE_MOMENT} />
            )}
          </div>

          {/* One-answer step ("Okay"): a small loader under the message instead of a button */}
          {autoStep && currentBotText && (
            <div className={`kiosk-answer${typewriterDone ? ' is-in' : ''}`} aria-hidden={!typewriterDone}>
              <span className="kiosk-waiting-spin auto-step-spin" role="status" aria-label={ONE_MOMENT} />
            </div>
          )}

          {/* node input — shown when typewriter done */}
          {/* The answer area takes its place under the question straight away (so the question
              doesn't jump), and fades in once the message has finished */}
          {activeInputNode && !autoStep && !pendingFinal && (currentBotText || typewriterDone) &&
           (activeInputNode.type === 'question_capture' || activeInputNode.messages?.some(m => m.text?.trim())) && (
            <div className={`kiosk-answer${typewriterDone ? ' is-in' : ''}`} aria-hidden={!typewriterDone}>
              <NodeRenderer
                node={activeInputNode}
                onAnswer={onAnswer}
                onAdvance={onAdvance}
                disabled={submitting}
                shown={typewriterDone}
              />
            </div>
          )}
        </div>
      )}

      {screen === 'ended' && (
        <div className="kiosk-end">
          <div className="end-title">
            <svg className="end-check-svg" viewBox="0 0 52 52" aria-hidden="true">
              <circle className="end-check-circle" cx="26" cy="26" r="25" />
              <path className="end-check-path" d="M14 27 L22 35 L38 17" />
            </svg>
            <p className="end-headline">Thank you!</p>
          </div>
          <div className="end-message">
            <p className="end-message-text">{endText || 'Your check-in is complete.'}</p>
            {/* Token card: extracted from the flow message if present */}
            {(() => {
              const tok = extractToken(endText)
              if (!tok) return null
              return (
                <div className="end-token">
                  <span className="end-token-label">Your token number</span>
                  <span className="end-token-num">{tok.number}</span>
                  {tok.counter && <span className="end-token-where">Please head to <strong>Counter {tok.counter}</strong></span>}
                </div>
              )
            })()}
          </div>
          {/* The countdown lives in the button: the number counts down and the lighter band drains away */}
          <button
            type="button"
            className="end-session-btn"
            onClick={resetToWelcome}
            aria-label={countdown !== null ? `End session. Ends by itself in ${countdown} seconds` : 'End session'}
            style={{ '--left': countdown !== null ? countdown / COUNTDOWN_START : 0 } as React.CSSProperties}
          >
            <span>End session</span>
            {countdown !== null && <span className="end-session-count" aria-hidden="true">{countdown}s</span>}
          </button>
        </div>
      )}

      {screen === 'error' && (
        <div className="kiosk-error">
          <div className="error-card" role="alert">
            <span className="error-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5M12 16.5h.01" />
              </svg>
            </span>
            <p className="error-title">Something went wrong</p>
            <p className="error-message">{errorMsg}</p>
            <div className="k-error-actions">
              <button className="k-ghost-btn"   onClick={resetToWelcome}>Start over</button>
              <button className="k-primary-btn" onClick={startFlow}>Try again</button>
            </div>
          </div>
        </div>
      )}

      {/* idle overlay — full screen */}
      {isIdle && (
        <div className="kiosk-idle-overlay" role="alertdialog" aria-live="assertive">
          <p className="kiosk-idle-title">Still there?</p>
          <p className="kiosk-idle-sub">Your session will reset in</p>
          <div className="kiosk-idle-count">{countdown}</div>
          <button className="kiosk-idle-btn" onClick={resetIdleTimer}>
            I'm here
          </button>
        </div>
      )}

      {/* Ask staff for help: always in the bottom-left corner */}
      {!staffHelp && (
        <button type="button" className="kiosk-help-btn" onClick={() => setStaffHelp(true)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.8" />
            <path d="M12 17h.01" />
          </svg>
          Ask staff for help
        </button>
      )}

      {/* Staff help pop-up, same full-screen style as "Still there?" */}
      {staffHelp && (
        <div className="kiosk-idle-overlay kiosk-help-overlay" role="alertdialog" aria-live="assertive" aria-labelledby="help-title">
          <span className="kiosk-help-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 8.5a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 14.5 6 8.5Z" />
              <path d="M10.2 20a2 2 0 0 0 3.6 0" />
            </svg>
          </span>
          <p className="kiosk-idle-title" id="help-title">Help is on the way</p>
          <p className="kiosk-idle-sub">We have notified the staff. They will be with you soon.</p>
          <button type="button" className="kiosk-idle-btn" onClick={() => setStaffHelp(false)}>
            Back
          </button>
        </div>
      )}

      {/* history drawer */}
      {historyOpen && (
        <aside className="history-drawer" aria-label="Conversation history">
          {/* closed with the chat button (now an ✕) */}
          <div className="history-drawer-header">
            <h2 className="history-drawer-title">History</h2>
          </div>
          {history.length === 0 && <p className="history-drawer-empty">No messages yet.</p>}
          {history.map((item, i) => (
            <div key={i} className={`h-item h-${item.role}${item.imageUrl ? ' h-has-photo' : ''}`}>
              {item.imageUrl && item.fileMime?.startsWith('image/')
                ? <div className="h-photo-wrap">
                    <img className="h-photo" src={item.imageUrl} alt="" />
                    <a className="h-photo-download" href={item.imageUrl}
                      download={item.fileName ?? 'capture.jpg'} aria-label="Download photo">
                      <svg viewBox="0 0 20 20" fill="currentColor" width="16" height="16">
                        <path d="M10 3a.75.75 0 0 1 .75.75v7.19l2.47-2.47a.75.75 0 1 1 1.06 1.06l-3.75 3.75a.75.75 0 0 1-1.06 0L5.72 9.53a.75.75 0 0 1 1.06-1.06l2.47 2.47V3.75A.75.75 0 0 1 10 3ZM3.75 15a.75.75 0 0 0 0 1.5h12.5a.75.75 0 0 0 0-1.5H3.75Z"/>
                      </svg>
                    </a>
                  </div>
                : item.imageUrl && item.fileMime?.startsWith('video/')
                  ? <video className="h-video" src={item.imageUrl} controls playsInline />
                  : item.imageUrl && item.fileMime?.startsWith('audio/')
                    ? <audio className="h-audio" src={item.imageUrl} controls />
                    : item.imageUrl && item.fileMime === 'application/pdf'
                      ? <iframe className="h-pdf" src={item.imageUrl} title="PDF preview" />
                      : item.fileMime
                        ? <span className="h-file-badge">📎 {item.fileName || item.text}</span>
                        : item.text
              }
            </div>
          ))}
          <div ref={historyEndRef} />
        </aside>
      )}
    </div>
  )
}

function extractMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>
    if (typeof e.message === 'string') return e.message
  }
  return 'An unexpected error occurred. Please try again.'
}

function TouchIcon() {
  return (
    <span className="touch-icon" aria-hidden="true">
      <svg viewBox="30 30 132 158" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path className="touch-arc touch-arc-in" fill="#7AD7F0" d="M109.399 77.0547L101.019 78.8736C99.733 72.9481 96.2924 67.7443 91.4542 64.4071C86.6161 61.0698 80.7768 59.8725 75.2209 61.0785C69.6651 62.2845 64.8477 65.7951 61.8286 70.8378C58.8095 75.8806 57.836 82.0425 59.1222 87.9681L50.7428 89.787C48.9421 81.4912 50.305 72.8645 54.5317 65.8046C58.7585 58.7448 65.5028 53.83 73.281 52.1416C81.0593 50.4532 89.2343 52.1294 96.0076 56.8016C102.781 61.4737 107.598 68.7589 109.399 77.0547Z" />
        <path className="touch-arc touch-arc-out" fill="#ADE9FF" d="M126.601 73.3205L113.307 76.2063C111.263 66.7927 105.802 58.5247 98.1239 53.2212C90.446 47.9178 81.1805 46.0133 72.3656 47.9267C63.5508 49.8401 55.9088 55.4147 51.1206 63.4241C46.3325 71.4336 44.7906 81.2217 46.834 90.6354L33.5394 93.5212C30.6787 80.3421 32.8374 66.6386 39.5408 55.4254C46.2442 44.2122 56.943 36.4078 69.2838 33.729C81.6245 31.0502 94.5963 33.7165 105.345 41.1414C116.094 48.5662 123.74 60.1414 126.601 73.3205Z" />
        <path className="touch-hand" fill="#014073" d="M137.246 104.067C135.081 104.545 133.089 105.626 131.471 107.2C129.924 105.526 128.015 104.284 125.922 103.588C123.828 102.892 121.618 102.766 119.497 103.22C117.332 103.699 115.34 104.779 113.722 106.353C111.638 104.115 108.923 102.673 106.018 102.263C103.114 101.852 100.192 102.496 97.7292 104.092L92.6828 80.8439C91.9077 77.2731 89.8388 74.1362 86.9313 72.1234C84.0237 70.1106 80.5157 69.3867 77.1789 70.111C73.8421 70.8353 70.9499 72.9485 69.1385 75.9856C67.3272 79.0228 66.745 82.7351 67.5201 86.3059L78.3336 136.122L67.5007 131.331C64.9859 130.087 62.1815 129.739 59.5127 130.339C57.0159 130.874 54.746 132.192 52.9916 134.124C51.2373 136.056 50.0777 138.516 49.6604 141.191C49.243 143.866 49.5868 146.635 50.6479 149.146C51.709 151.657 53.4395 153.796 55.6195 155.292L96.2814 180.772C102.019 184.29 108.718 185.464 115.089 184.067L136.058 179.515C143.844 177.825 150.593 172.895 154.819 165.808C159.046 158.721 160.404 150.059 158.595 141.727L152.75 114.8C151.975 111.229 149.906 108.092 146.999 106.079C144.091 104.066 140.583 103.342 137.246 104.067ZM150.208 143.548C151.5 149.499 150.529 155.687 147.51 160.748C144.491 165.81 139.671 169.332 134.11 170.539L113.141 175.091C108.914 176.066 104.454 175.364 100.592 173.116L60.1396 147.591C59.1834 146.923 58.5017 145.89 58.2415 144.713C58.0605 143.88 58.1001 143.016 58.3556 142.218C58.6112 141.42 59.0727 140.72 59.6884 140.196C60.3041 139.672 61.0497 139.345 61.8416 139.251C62.6336 139.158 63.4406 139.301 64.1722 139.666L90.4231 151.356L75.9077 84.4853C75.6493 83.295 75.8434 82.0575 76.4472 81.0452C77.051 80.0328 78.015 79.3284 79.1273 79.087C80.2395 78.8455 81.4089 79.0868 82.3781 79.7577C83.3473 80.4287 84.0369 81.4743 84.2953 82.6646L95.0114 132.032L103.399 130.211L100.476 116.748C100.218 115.557 100.412 114.32 101.016 113.308C101.62 112.295 102.584 111.591 103.696 111.349C104.808 111.108 105.978 111.349 106.947 112.02C107.916 112.691 108.606 113.737 108.864 114.927L111.787 128.391L120.174 126.57L118.226 117.594C117.967 116.404 118.161 115.167 118.765 114.154C119.369 113.142 120.333 112.437 121.445 112.196C122.558 111.954 123.727 112.196 124.696 112.867C125.665 113.538 126.355 114.583 126.613 115.774L128.562 124.749L136.949 122.929L135.975 118.441C135.717 117.251 135.911 116.013 136.515 115.001C137.118 113.988 138.082 113.284 139.195 113.043C140.307 112.801 141.476 113.042 142.445 113.713C143.415 114.384 144.104 115.43 144.363 116.62L150.208 143.548Z" />
      </svg>
    </span>
  )
}
