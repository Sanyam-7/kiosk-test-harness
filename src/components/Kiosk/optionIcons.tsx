// Small line icons for answer cards. Matched on the answer's words; cards with no match show the number only.
const I = (d: string[]) => d

const ICONS: [RegExp, string[]][] = [
  [/^(yes|correct|confirm|that'?s (right|correct))\b/i, I(['M5 12.5l4.5 4.5L19 7.5'])],
  [/^(no|wrong|change|incorrect)\b/i, I(['M6.5 6.5l11 11M17.5 6.5l-11 11'])],
  [/help me|not sure|decide|don'?t know/i, I(['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.8', 'M12 17h.01'])],
  [/appointment|booking|schedule/i, I(['M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z', 'M4 10h16M8 3v4M16 3v4', 'M9 15l2 2 4-4'])],
  [/visit|visitor|patient'?s? (friend|family)/i, I(['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M2.5 20c.8-3.4 3.4-5.5 6.5-5.5s5.7 2.1 6.5 5.5', 'M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.8c1.8.8 3 2.6 3.5 5.2'])],
  [/bill|payment|pay\b|insurance|cashier/i, I(['M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z', 'M3 10h18M7 15h4'])],
  [/ortho|bone|fracture|joint/i, I(['M8.5 15.5l7-7', 'M6.3 13.3a2.4 2.4 0 1 0 1.4 4.4 2.4 2.4 0 1 0 2.6 1.6M17.7 10.7a2.4 2.4 0 1 0-1.4-4.4 2.4 2.4 0 1 0-2.6-1.6'])],
  [/cardio|heart/i, I(['M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20Z', 'M7 12.5h2.5l1.3-2.3 2 4 1.2-1.7H17'])],
  [/paed|pediat|child|kid|baby/i, I(['M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z', 'M12 5c0-1.3 1-2 2-2', 'M9.5 11.5h.01M14.5 11.5h.01', 'M9.5 15c1.4 1.3 3.6 1.3 5 0'])],
  [/gyn|obstet|maternity|pregnan|women/i, I(['M12 14a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z', 'M12 14v7M9 18h6'])],
  [/\bENT\b|ear|nose|throat/i, I(['M7 10a5 5 0 0 1 10 0c0 3-2.5 3.8-3 6.2-.4 2.2-1.8 3.8-3.7 3.8A3.3 3.3 0 0 1 7 16.7', 'M10 10a2 2 0 0 1 4 0c0 1.3-1.5 1.6-1.5 3'])],
  [/derma|skin/i, I(['M12 3.5s6 6.4 6 10.5a6 6 0 0 1-12 0c0-4.1 6-10.5 6-10.5Z', 'M9.5 14.5a2.5 2.5 0 0 0 2.5 2.5'])],
  [/ophthal|eye|vision/i, I(['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'])],
  [/neuro|brain|nerve/i, I(['M12 5.5a3 3 0 0 0-5.6-1.2A3 3 0 0 0 4 8.8a3.2 3.2 0 0 0 .5 5.7A3 3 0 0 0 8 19a3 3 0 0 0 4 1V5.5Z', 'M12 5.5a3 3 0 0 1 5.6-1.2A3 3 0 0 1 20 8.8a3.2 3.2 0 0 1-.5 5.7A3 3 0 0 1 16 19a3 3 0 0 1-4 1'])],
  [/dental|dentist|teeth|tooth/i, I(['M7.5 3.5c1.6 0 2.8.9 4.5.9s2.9-.9 4.5-.9c2.3 0 3.6 2 3.4 4.4-.2 2.6-1.4 3.8-1.9 6.4-.5 2.7-.8 6.2-2.4 6.2-1.8 0-1.4-5-3.6-5s-1.8 5-3.6 5c-1.6 0-1.9-3.5-2.4-6.2-.5-2.6-1.7-3.8-1.9-6.4-.2-2.4 1.1-4.4 3.4-4.4Z'])],
  [/doctor|consult|general medicine|physician|medicine/i, I(['M6 3.5H4.5v5a4.5 4.5 0 0 0 9 0v-5H12', 'M9 13v1.5a5 5 0 0 0 10 0V12', 'M19 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z'])],
]

export function OptionIcon({ label }: { label: string }) {
  const hit = ICONS.find(([re]) => re.test(label.trim()))
  if (!hit) return null
  return (
    <span className="k-opt-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {hit[1].map((d, i) => <path key={i} d={d} />)}
      </svg>
    </span>
  )
}
