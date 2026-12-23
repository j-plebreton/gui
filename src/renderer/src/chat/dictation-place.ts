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
 * Where the first words go when the message changed from `was` while they were on their way:
 * where the caret is now; null when it was sent or cleared, as they were for what's gone.
 */
export function placeAgain(was: string, text: string, caret: number): Place | null {
  return was && !text ? null : placeAt(text, caret)
}

/**
 * `text` with `heard` (everything heard so far) written at `place`, over what was written
 * there before, and where the caret goes: after the words when it was there (or in them), else
 * where the user has it (`caret`; -1 a range), as they may be typing past them; null when the text there isn't what was written (the
 * message was sent, cleared or typed over), as nothing should be written into something else.
 */
export function placeWords(text: string, place: Place, heard: string, caret = -1) {
  const { at, written, gap } = place
  const end = at + written.length
  if (text.slice(at, at + written.length) !== written) return null
  const words = heard.trim()
  const next = words ? `${gap}${words}` : ''
  const after = at + next.length
  return {
    text: text.slice(0, at) + next + text.slice(end),
    caret: caret > end ? caret - end + after : caret >= 0 && caret < at ? caret : after,
    written: next,
  }
}
