import { useRef, useState } from 'react'

const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const THOUSANDS = /^[+-]?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d*)?$/

// The number a complete entry stands for, or null. parseFloat is not used: it
// reads "25,000" as 25 and "0,5" as 0.
function parseNumberText(text) {
  const entry = text.trim()
  const digits = THOUSANDS.test(entry) ? entry.replaceAll(',', '') : entry
  if (!DECIMAL.test(digits)) return null
  const number = Number(digits)
  return Number.isFinite(number) ? number : null
}

/**
 * Raw text of a number field while it is being edited. A complete number is
 * committed as it is typed. Any other text puts back the value from before the
 * edit, so the digits typed on the way to an unreadable entry (the 0 of "0,5")
 * are never left in the form.
 *
 * commit(number, restored): restored is true when the earlier value is put back.
 */
export default function useNumericDraft(value, commit) {
  const [draft, setDraft] = useState(null)
  const before = useRef(null) // { value } once this edit has committed a number

  const edit = input => {
    const text = input.value
    const number = parseNumberText(text)
    // A number input reports text it cannot read as an empty value.
    const unreadable = input.validity?.badInput || text.trim() !== ''
    setDraft({ text, invalid: number === null && unreadable })
    if (number !== null) {
      before.current ??= { value }
      commit(number, false)
    } else if (before.current) {
      const { value: previous } = before.current
      before.current = null
      commit(previous, true)
    }
  }
  const endEdit = () => {
    before.current = null
    setDraft(null)
  }
  return { text: draft?.text ?? null, invalid: draft?.invalid ?? false, edit, endEdit }
}
