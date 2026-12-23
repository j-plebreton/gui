// What gui-transcribe for Windows (main.ts) decides, apart from whisper.cpp: whisper's JSON as
// Gui's transcript, and, while listening, when the words since the last settled ones are heard
// again and when a pause settles them. tests/whisper-hearing.test.ts drives it with a fake
// whisper.

export interface Word {
  start: number
  end: number
  text: string
}

export interface Segment {
  start: number
  end: number
  text: string
  words: Word[]
}

export interface WhisperToken {
  text: string
  offsets: { from: number; to: number }
}

export interface WhisperSegment {
  offsets: { from: number; to: number }
  text: string
  tokens?: WhisperToken[]
}

/** What whisper writes for no speech: "[BLANK_AUDIO]", "(music)", "[ Silence ]", "*sigh*". */
const NOT_SPEECH = /^\s*(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*)\s*$/

/**
 * whisper-cli writes a character split between two tokens as two broken pieces, so its JSON is
 * read as bytes (latin1), and becomes text only once the tokens are joined.
 */
const decoded = (bytes: string) => Buffer.from(bytes, 'latin1').toString('utf8').trim()
/** Whitespace in those bytes: JavaScript's \s also takes 0xA0, which is part of a character. */
const SPACE_FIRST = /^[ \t\r\n]/

export const notSpeech = (text: string) => !text.trim() || NOT_SPEECH.test(text)

/**
 * Tokens to words: a token that starts with a space starts a word, and one that doesn't
 * ("aligned" after " mis", or ",") ends the word before it. whisper's own tokens ([_BEG_],
 * [_TT_312]) are left out. The tokens' text is bytes (`decoded`).
 */
export function words(tokens: WhisperToken[]): Word[] {
  const out: Word[] = []
  for (const token of tokens) {
    if (!token.text || token.text.startsWith('[_')) continue
    const last = out.at(-1)
    if (last && !SPACE_FIRST.test(token.text)) {
      last.text += token.text
      last.end = Math.max(last.end, token.offsets.to)
      continue
    }
    if (/[^ \t\r\n]/.test(token.text))
      out.push({ start: token.offsets.from, end: token.offsets.to, text: token.text })
  }
  return out
    .map((word) => ({ ...word, text: decoded(word.text) }))
    .filter((word) => !notSpeech(word.text))
}

/** whisper-cli's `-ojf` transcription, read as latin1, as Gui's segments, without the ones that aren't speech */
export function segments(transcription: WhisperSegment[]): Segment[] {
  return transcription
    .map((segment) => ({
      start: segment.offsets.from,
      end: segment.offsets.to,
      text: decoded(segment.text),
      words: words(segment.tokens ?? []),
    }))
    .filter((segment) => !notSpeech(segment.text))
}

// MARK: Listening

export const RATE = 16_000
/** Loudness is measured over 30 ms frames. */
const FRAME_MS = 30
export const FRAME = (RATE * FRAME_MS) / 1000
/** A pause this long after speech settles the words before it. */
export const PAUSE_MS = 700
/** The words not yet settled are heard again at most this often. */
export const HEAR_EVERY_MS = 900
/** Speech that runs on this long settles anyway: hearing it again would take ever longer. */
export const LONGEST_MS = 20_000
/** Before anything is said, only this much is kept, for the start of the first word. */
const LEAD_MS = 300

export const msOf = (samples: number) => (samples * 1000) / RATE
export const samplesOf = (ms: number) => Math.round((ms * RATE) / 1000)

/** The RMS of each whole 30 ms frame of `pcm` */
export function frameLevels(pcm: Int16Array): number[] {
  const levels: number[] = []
  for (let at = 0; at + FRAME <= pcm.length; at += FRAME) {
    let sum = 0
    for (let i = at; i < at + FRAME; i++) sum += pcm[i] * pcm[i]
    levels.push(Math.sqrt(sum / FRAME))
  }
  return levels
}

/** The room: the quietest tenth of the frames heard lately */
export function roomLevel(levels: number[]): number {
  if (!levels.length) return 0
  const sorted = [...levels].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 10)]
}

/**
 * Speech is well above the room, and above a floor, so a quiet room's breathing isn't. The
 * threshold has a ceiling too: when all there's been is talking, the room is the talking.
 */
export const isSpeech = (level: number, room: number) =>
  level > Math.max(300, Math.min(room * 3, 1500))

/** A 16 kHz mono 16-bit WAV of `pcm` */
export function wav(pcm: Int16Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + pcm.byteLength)
  const view = new DataView(out.buffer)
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + pcm.byteLength, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, RATE, true)
  view.setUint32(28, RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, pcm.byteLength, true)
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i], true)
  return out
}

/**
 * The audio heard so far, as 16-bit samples from raw little-endian bytes that may split a
 * sample between two chunks. Positions count from the first sample ever heard, also after
 * `forget` drops what's before one.
 */
export class Feed {
  private chunks: Int16Array[] = []
  /** The position of chunks[0]'s first sample */
  private start = 0
  private total = 0
  private carry: number | null = null

  push(bytes: Uint8Array) {
    let data = bytes
    if (this.carry !== null) {
      data = new Uint8Array(bytes.length + 1)
      data[0] = this.carry
      data.set(bytes, 1)
      this.carry = null
    }
    if (data.length % 2 === 1) {
      this.carry = data[data.length - 1]
      data = data.subarray(0, data.length - 1)
    }
    if (!data.length) return
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const samples = new Int16Array(data.length / 2)
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true)
    this.chunks.push(samples)
    this.total += samples.length
  }

  /** Samples heard so far, forgotten ones included */
  get size() {
    return this.total
  }

  /** Samples [from, to); forgotten ones read as silence. */
  range(from: number, to: number): Int16Array {
    const out = new Int16Array(Math.max(0, to - from))
    let offset = this.start
    for (const chunk of this.chunks) {
      const lo = Math.max(from, offset)
      const hi = Math.min(to, offset + chunk.length)
      if (lo < hi) out.set(chunk.subarray(lo - offset, hi - offset), lo - from)
      offset += chunk.length
      if (offset >= to) break
    }
    return out
  }

  /** Drops whole chunks that end before `position`. */
  forget(position: number) {
    while (this.chunks.length && this.start + this.chunks[0].length <= position) {
      this.start += this.chunks[0].length
      this.chunks.shift()
    }
  }
}

export type Heard = { ready: true } | { text: string; final: boolean }

/**
 * Hears the feed's audio as it comes: `hear` (whisper) turns audio into words. Each `step`
 * looks at what came since the last: the words since the last settled ones are heard again
 * when enough is new, and settle at a pause, or once they run on too long. `say` gets every
 * line for stdout. Silence before anything is said is dropped, so it's never sent to whisper,
 * which makes up words ("Thank you.") for it.
 */
export class Hearing {
  private readonly settled: string[] = []
  /** Where the words not yet settled begin */
  private from = 0
  /** How far the audio had come when it was last heard */
  private heardTo = 0
  private lastSaid: string | null = null
  private levels: number[] = []
  private levelsTo = 0

  constructor(
    private readonly feed: Feed,
    private readonly hear: (pcm: Int16Array) => Promise<string>,
    private readonly say: (line: Heard) => void,
  ) {}

  private text(more = '') {
    return [...this.settled, more].filter(Boolean).join(' ')
  }

  private async settle(to: number) {
    const words = await this.hear(this.feed.range(this.from, to))
    if (!notSpeech(words)) this.settled.push(words.trim())
    this.from = to
    this.heardTo = to
    this.lastSaid = this.text()
    this.say({ text: this.lastSaid, final: true })
    this.feed.forget(to)
  }

  /** Looks at the audio so far; `ended` once no more will come, which settles the rest. */
  async step(ended: boolean) {
    const end = this.feed.size
    const whole = end - ((end - this.levelsTo) % FRAME)
    this.levels.push(...frameLevels(this.feed.range(this.levelsTo, whole)))
    this.levelsTo = whole
    if (this.levels.length > 2000) this.levels = this.levels.slice(-1000)
    const room = roomLevel(this.levels.slice(-400))

    const window = this.feed.range(this.from, end)
    const speech = frameLevels(window).map((level) => isSpeech(level, room))
    const first = speech.indexOf(true)
    const last = speech.lastIndexOf(true)

    // Words shown as a guess settle, even once the room's measure has risen over them.
    const guessed = this.lastSaid !== null && this.lastSaid !== this.text()
    if (ended) {
      if (first >= 0 || guessed) await this.settle(end)
      return
    }
    if (first < 0 && guessed) {
      await this.settle(end)
      return
    }
    if (first < 0) {
      if (msOf(end - this.from) > LEAD_MS * 4) {
        this.from = end - samplesOf(LEAD_MS)
        this.heardTo = this.from
        this.feed.forget(this.from)
      }
      return
    }
    const quietMs = (speech.length - 1 - last) * FRAME_MS
    if (quietMs >= PAUSE_MS) {
      // The pause's start, and a little after the last word for its end. When a guess shown
      // heard further than that, softer words may follow the loud ones: what it heard settles.
      // Not what came since, which may be the start of the next words.
      const pause = this.from + (last + 1) * FRAME + samplesOf(LEAD_MS)
      await this.settle(Math.min(end, guessed ? Math.max(pause, this.heardTo) : pause))
      return
    }
    if (msOf(end - this.from) >= LONGEST_MS) {
      await this.settle(end)
      return
    }
    if (msOf(end - this.heardTo) < HEAR_EVERY_MS / 2) return
    this.heardTo = end
    const words = await this.hear(window)
    const text = this.text(notSpeech(words) ? '' : words.trim())
    if (text === this.lastSaid) return
    this.lastSaid = text
    this.say({ text, final: false })
  }
}
