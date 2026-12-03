import type { SessionNode } from '../../types'
import { getActiveEnv } from '../../config'

// The flow API has no dedicated "phone" input yet, so a phone question arrives as
// plain text. Treat it as one when the type says so, or when a text question asks
// for a mobile/phone number.
const PHONE_TYPES = ['phone', 'mobile', 'tel', 'phone_number', 'mobile_number']
const PHONE_WORDS = /\b(mobile|phone|cell)\s*(number|no\b)/i

export const PHONE_MAX_DIGITS = 15

// Other answers that are digits only: these get the number pad too
const NUMERIC_TYPES = ['number', 'numeric', 'integer', 'digits', 'zip', 'zipcode', 'zip_code', 'postal_code', 'pincode', 'pin', 'age']
const NUMERIC_WORDS = /\b(zip\s*code|postal\s*code|pin\s*code|digits)\b/i
// A validation pattern that allows nothing but digits, e.g. ^\d{5}$ or ^[0-9]{4,6}$
const DIGITS_ONLY_PATTERN = /^\^?(\\d|\[0-9\])(\{\d+(,\d*)?\}|[+*])?\$?$/

export function isNumericNode(node: SessionNode): boolean {
  if (isPhoneNode(node)) return true
  const t = node.input?.inbound_type?.toLowerCase()
  if (t && NUMERIC_TYPES.includes(t)) return true
  const pattern = node.input?.validation?.pattern
  if (pattern && DIGITS_ONLY_PATTERN.test(pattern)) return true
  if (t && t !== 'text') return false
  return node.messages.some(m => NUMERIC_WORDS.test(m.text ?? ''))
}

export function isPhoneNode(node: SessionNode): boolean {
  const t = node.input?.inbound_type?.toLowerCase()
  if (t && PHONE_TYPES.includes(t)) return true
  if (t && t !== 'text') return false
  return node.messages.some(m => PHONE_WORDS.test(m.text ?? ''))
}

// "Say ready when your ID card is in hand": the only answer is "ready", so a button replaces the keyboard
const READY_PROMPT = /\b(say|type|tap|press|tell me|click|select)\s+["“']?(ready|ok(ay)?|continue|next|proceed|start|done)\b/i
export function isReadyPrompt(node: SessionNode): boolean {
  const t = node.input?.inbound_type?.toLowerCase()
  if (t && t !== 'text') return false
  return node.messages.some(m => READY_PROMPT.test(m.text ?? ''))
}
export function mentionsIdCard(node: SessionNode): boolean {
  return node.messages.some(m => /\bID\b|\bcard\b/i.test(m.text ?? ''))
}

// The ready screen and the ID scan are one step for the patient: the ready screen says what to
// have in hand, and after "Ready" the camera opens straight away (no second "Scan ID Card" screen).
export const READY_ID_TEXT = 'We need some details. Say ready when your ID card is ready.'
export const ACCEPTED_IDS = ['Aadhaar', 'Passport', "Driver's License"]
let idReadyTapped = false
export function markIdReady(on: boolean) { idReadyTapped = on }
export function isIdReady() { return idReadyTapped }

// Country codes the patient can pick next to the number
export type Country = { id: string; name: string; dial: string }
export const COUNTRIES: Country[] = [
  { id: 'us', name: 'United States', dial: '1' },
  { id: 'in', name: 'India', dial: '91' },
  { id: 'gb', name: 'United Kingdom', dial: '44' },
  { id: 'ca', name: 'Canada', dial: '1' },
  { id: 'au', name: 'Australia', dial: '61' },
  { id: 'ae', name: 'United Arab Emirates', dial: '971' },
  { id: 'sg', name: 'Singapore', dial: '65' },
  { id: 'de', name: 'Germany', dial: '49' },
  { id: 'fr', name: 'France', dial: '33' },
]

// Start on the country of the server the kiosk talks to
export function defaultCountry(): Country {
  const id = ({ us: 'us', aus: 'au', eu: 'gb', qa: 'in', staging: 'in' } as Record<string, string>)[getActiveEnv()] ?? 'us'
  return COUNTRIES.find(c => c.id === id) ?? COUNTRIES[0]
}

// Spaced the way people read numbers in that country: (202) 555-0100 · 99896 81027 · plain digits elsewhere
export function formatPhone(digits: string, dial = '1'): string {
  if (dial === '1' && digits.length <= 10) {
    if (digits.length <= 3) return digits
    if (digits.length <= 6) return `(${digits.slice(0, 3)}) ${digits.slice(3)}`
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
  }
  if (dial === '91' && digits.length <= 10 && digits.length > 5) return `${digits.slice(0, 5)} ${digits.slice(5)}`
  return digits
}

// Only the last 4 digits are shown back on a public screen
export function maskPhone(digits: string): string {
  return digits.length > 4 ? `···${digits.slice(-4)}` : digits
}
