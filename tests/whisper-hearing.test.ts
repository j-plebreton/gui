import { describe, expect, test } from 'bun:test'
import { cardFits } from '../native/whisper/card'
import {
  Feed,
  HEAR_EVERY_MS,
  type Heard,
  Hearing,
  LONGEST_MS,
  PAUSE_MS,
  RATE,
  samplesOf,
  segments,
  wav,
  words,
} from '../native/whisper/hearing'

// Windows' transcriber (native/whisper): whisper's JSON as Gui's transcript, and when Voice
// mode's words are heard again and settle. A fake stands in for whisper; tones and silence
// for speech.

const token = (text: string, from: number, to: number) => ({ text, offsets: { from, to } })

describe("whisper's transcript", () => {
  test('tokens join into words, and whisper’s own tokens are left out', () => {
    expect(
      words([
        token('[_BEG_]', 0, 0),
        token(' The', 0, 100),
        token(' price', 100, 300),
        token(' is', 300, 400),
        token(' mis', 400, 500),
        token('aligned', 500, 900),
        token('.', 900, 950),
        token('[_TT_312]', 950, 950),
      ]),
    ).toEqual([
      { start: 0, end: 100, text: 'The' },
      { start: 100, end: 300, text: 'price' },
      { start: 300, end: 400, text: 'is' },
      { start: 400, end: 950, text: 'misaligned.' },
    ])
  })

  test('a character split between two tokens comes out whole', () => {
    const bytes = Buffer.from(' 今日 à', 'utf8').toString('latin1')
    // Within 日's three bytes, and before the last of à's two, which latin1 reads as a space.
    const tokens = [bytes.slice(0, 5), bytes.slice(5, 7), bytes.slice(7, -1), bytes.slice(-1)]
    expect(words(tokens.map((text, i) => token(text, i * 100, i * 100 + 100)))).toEqual([
      { start: 0, end: 200, text: '今日' },
      { start: 200, end: 400, text: 'à' },
    ])
    expect(segments([{ offsets: { from: 0, to: 400 }, text: bytes }])[0]?.text).toBe('今日 à')
  })

  test('segments are trimmed, and ones that aren’t speech are left out', () => {
    expect(
      segments([
        { offsets: { from: 0, to: 1000 }, text: ' [BLANK_AUDIO]', tokens: [] },
        {
          offsets: { from: 1000, to: 2000 },
          text: ' Bigger. ',
          tokens: [token(' Bigger.', 1000, 1500)],
        },
        { offsets: { from: 2000, to: 3000 }, text: ' (music)' },
      ]),
    ).toEqual([
      {
        start: 1000,
        end: 2000,
        text: 'Bigger.',
        words: [{ start: 1000, end: 1500, text: 'Bigger.' }],
      },
    ])
  })
})

describe('the audio', () => {
  const bytes = (...samples: number[]) => {
    const out = new Uint8Array(samples.length * 2)
    const view = new DataView(out.buffer)
    for (const [i, sample] of samples.entries()) view.setInt16(i * 2, sample, true)
    return out
  }

  test('a sample split between two chunks is read whole', () => {
    const feed = new Feed()
    const all = bytes(1, -2, 300, -32768)
    feed.push(all.subarray(0, 3))
    feed.push(all.subarray(3, 5))
    feed.push(all.subarray(5))
    expect(feed.size).toBe(4)
    expect([...feed.range(0, 4)]).toEqual([1, -2, 300, -32768])
  })

  test('positions stay the same after what’s before them is forgotten', () => {
    const feed = new Feed()
    feed.push(bytes(1, 2))
    feed.push(bytes(3, 4))
    feed.push(bytes(5, 6))
    feed.forget(3)
    expect(feed.size).toBe(6)
    expect([...feed.range(2, 6)]).toEqual([3, 4, 5, 6])
    // What's forgotten reads as silence.
    expect([...feed.range(0, 3)]).toEqual([0, 0, 3])
  })

  test('a WAV of 16 kHz mono 16-bit audio', () => {
    const file = wav(new Int16Array([1, -1]))
    const view = new DataView(file.buffer)
    expect(new TextDecoder().decode(file.subarray(0, 4))).toBe('RIFF')
    expect(view.getUint32(24, true)).toBe(RATE)
    expect(view.getUint32(40, true)).toBe(4)
    expect(view.getInt16(46, true)).toBe(-1)
  })
})

describe('listening', () => {
  /** `ms` of a loud tone: speech, as far as the hearing can tell */
  const speech = (ms: number, loud = 6000) => {
    const pcm = new Int16Array(samplesOf(ms))
    for (let i = 0; i < pcm.length; i++) pcm[i] = i % 2 ? loud : -loud
    return pcm
  }
  const silence = (ms: number) => new Int16Array(samplesOf(ms))

  /** A hearing whose whisper hears "word" for each whole 500 ms of sound in what it's given */
  function setUp() {
    const feed = new Feed()
    const said: Heard[] = []
    const heard: number[] = []
    const hearing = new Hearing(
      feed,
      async (pcm) => {
        heard.push(pcm.length)
        let loud = 0
        for (const sample of pcm) if (sample !== 0) loud++
        return Array(Math.floor(loud / samplesOf(500)))
          .fill('word')
          .join(' ')
      },
      (line) => said.push(line),
    )
    /** Audio comes for `ms`, a step at every HEAR_EVERY_MS of it, as the helper's loop takes */
    const play = async (pcm: Int16Array) => {
      const step = samplesOf(HEAR_EVERY_MS)
      for (let at = 0; at < pcm.length; at += step) {
        const part = pcm.subarray(at, at + step)
        feed.push(new Uint8Array(part.buffer, part.byteOffset, part.byteLength))
        await hearing.step(false)
      }
    }
    return { hearing, said, heard, play }
  }

  test('silence is never sent to whisper, which makes up words for it', async () => {
    const { hearing, said, heard, play } = setUp()
    await play(silence(10_000))
    await hearing.step(true)
    expect(heard).toEqual([])
    expect(said).toEqual([])
  })

  test('words come as they’re said, and a pause settles them', async () => {
    const { said, play } = setUp()
    await play(silence(1000))
    await play(speech(1800))
    expect(said.at(-1)).toEqual({ text: 'word word word', final: false })
    expect(said.every((line) => 'final' in line && !line.final)).toBe(true)
    await play(silence(PAUSE_MS + HEAR_EVERY_MS))
    expect(said.at(-1)).toEqual({ text: 'word word word', final: true })
  })

  test('settled words stay, and the next ones follow them', async () => {
    const { said, play } = setUp()
    await play(speech(1000))
    await play(silence(PAUSE_MS + HEAR_EVERY_MS))
    const settled = said.at(-1)
    await play(speech(2 * HEAR_EVERY_MS))
    expect(settled).toEqual({ text: 'word word', final: true })
    expect(said.at(-1)).toEqual({ text: 'word word word word word', final: false })
  })

  test('the end of the audio settles what’s still a guess', async () => {
    const { hearing, said, play } = setUp()
    await play(speech(2000))
    await hearing.step(true)
    expect(said.at(-1)).toEqual({ text: 'word word word word', final: true })
  })

  test('words shown as a guess settle, though the room’s measure has risen over the speech', async () => {
    const { said, play } = setUp()
    await play(silence(2000))
    // Quiet speech without a pause: soon it's all the room has had, so none of it stands out.
    await play(speech(15_000, 1000))
    const guess = said.findIndex((line) => 'final' in line && !line.final)
    const final = said.find((line, at) => at > guess && 'final' in line && line.final)
    expect(guess).toBeGreaterThanOrEqual(0)
    expect(final && 'text' in final ? final.text : '').toStartWith('word word')
  })

  test('softer words shown after loud ones settle with them', async () => {
    const { said, play } = setUp()
    await play(silence(2000))
    await play(speech(2000, 4000))
    await play(speech(9000, 1000))
    const count = (line?: Heard) => (line && 'text' in line ? line.text.split(' ').length : 0)
    const guess = Math.max(...said.filter((line) => 'final' in line && !line.final).map(count))
    const final = said.find((line) => 'final' in line && line.final)
    expect(guess).toBeGreaterThan(5)
    expect(count(final)).toBeGreaterThanOrEqual(guess)
  })

  test('a pause leaves the soft start of the next words for them', async () => {
    const { said, play } = setUp()
    await play(silence(900))
    await play(speech(900))
    // Heard again well into the pause, then the next words begin too softly to count yet.
    await play(silence(500))
    const start = new Int16Array(samplesOf(900))
    start.set(speech(400, 200), samplesOf(500))
    await play(start)
    expect(said.at(-1)).toEqual({ text: 'word', final: true })
    await play(speech(600))
    expect(said.at(-1)).toEqual({ text: 'word word word', final: false })
  })

  test('speech that runs on settles anyway, so each hearing stays short', async () => {
    const { said, heard, play } = setUp()
    await play(speech(LONGEST_MS + 2 * HEAR_EVERY_MS))
    expect(said.some((line) => 'final' in line && line.final)).toBe(true)
    expect(Math.max(...heard)).toBeLessThanOrEqual(samplesOf(LONGEST_MS + HEAR_EVERY_MS))
  })

  test('it hears again only when there’s more to hear', async () => {
    const { hearing, heard, play } = setUp()
    await play(speech(HEAR_EVERY_MS))
    const before = heard.length
    await hearing.step(false)
    await hearing.step(false)
    expect(heard.length).toBe(before)
  })
})

describe('the graphics card', () => {
  test('hears when it is NVIDIA’s, with a driver for CUDA 12.4 and the memory', () => {
    expect(cardFits('610.88, 16311\n')).toBe(true)
    expect(cardFits('551.61, 4096')).toBe(true)
    // The first card is the one whisper.cpp uses.
    expect(cardFits('560.94, 8192\n470.10, 2048\n')).toBe(true)
  })

  test('the processor hears instead with an old driver, little memory, or no answer', () => {
    expect(cardFits('551.52, 16311')).toBe(false)
    expect(cardFits('537.13, 16311')).toBe(false)
    expect(cardFits('610.88, 2048')).toBe(false)
    expect(cardFits('')).toBe(false)
    expect(cardFits(null)).toBe(false)
    expect(cardFits('[N/A], [N/A]')).toBe(false)
  })
})
