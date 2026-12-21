// Where dictation's words go in the message (dictation.ts), apart from the microphone.

/** Where dictated words go in a message's text, and what's written there so far */
export interface Place {
  at: number
  written: string
  gap: string
}

/** Where words said into `text` go, with the caret at `caret` (-1: a range, so at the end) */
export function placeAt(text: string, caret: number): Place {
  const at = caret < 0 ? text.length : caret
  return { at, written: '', gap: at > 0 && !/\s$/.test(text.slice(0, at)) ? ' ' : '' }
}

/**
 * `text` with `heard` (everything heard so far) written at `place`, over what was written
 * there before, and the caret after it; null when the text there isn't what was written (the
 * message was sent, cleared or typed over), as nothing should be written into something else.
 */
export function placeWords(text: string, place: Place, heard: string) {
  const { at, written, gap } = place
  if (text.slice(at, at + written.length) !== written) return null
  const words = heard.trim()
  const next = words ? `${gap}${words}` : ''
  return {
    text: text.slice(0, at) + next + text.slice(at + written.length),
    caret: at + next.length,
    written: next,
  }
}
