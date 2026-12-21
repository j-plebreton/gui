import { describe, expect, mock, test } from 'bun:test'
import { resolve } from 'node:path'
import type { ListenEnd, ListenEvents, Listener, VoiceDeps } from '../src/main/voice'
import { MAX_VOICE_COMMENT_MS } from '../src/shared/bounded'
import { type DictationUpdate, isDictationUpdate, MICROPHONE_OFF } from '../src/shared/voice'

// Dictation (src/main/dictation.ts): the message box's microphone button, from main's side.
// Stand-ins for the transcriber, the microphone's permission, the clock and the chat page.

const root = resolve(import.meta.dirname, '..')
mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => root,
    getPath: () => root,
    on: () => {},
    once: () => {},
    off: () => {},
    commandLine: { appendSwitch: () => {} },
  },
  systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true },
}))
const { Dictation } = await import('../src/main/dictation')
const { GETTING_MODEL, MODEL_READY, NO_MODEL, NOT_HEARD } = await import('../src/main/voice')

class StubListener implements Listener {
  written = 0
  finished = false
  cancelled = false
  constructor(
    readonly events: ListenEvents,
    readonly hints: readonly string[],
  ) {}
  write(pcm: Uint8Array) {
    this.written += pcm.byteLength
  }
  finish() {
    this.finished = true
  }
  cancel() {
    this.cancelled = true
  }
}

function setUp(options: { allowed?: boolean; unavailable?: string | null } = {}) {
  const timers: { run: () => void; cancelled: boolean }[] = []
  const listeners: StubListener[] = []
  const sent: DictationUpdate[] = []
  /** The ids the page may open the microphone for now */
  const armed = new Set<number>()
  let prepared: (ready: boolean) => void = () => {}
  const deps: VoiceDeps = {
    listen: (events, hints) => {
      const listener = new StubListener(events, hints)
      listeners.push(listener)
      return listener
    },
    microphone: async () => options.allowed ?? true,
    prepare: () =>
      new Promise<boolean>((done) => {
        prepared = done
      }),
    unavailable: () => options.unavailable ?? null,
    later: (_ms, run) => {
      const timer = { run, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  }
  const dictation = new Dictation(
    {
      send: (update) => sent.push(update),
      arm: (id) => {
        armed.add(id)
        return () => armed.delete(id)
      },
      hints: async () => ['Harbour Street Budget Planner', 'Dashboard'],
    },
    deps,
  )
  const last = () => {
    const listener = listeners.at(-1)
    if (!listener) throw new Error('Nothing is listening')
    return listener
  }
  /** Starts dictating; the id it listens for */
  const start = async () => {
    const answer = await dictation.start()
    if (!('id' in answer)) throw new Error(`It didn't start: ${answer.message}`)
    return answer.id
  }
  /** The longest a dictation may run passes. */
  const longest = () => {
    for (const timer of timers) if (!timer.cancelled) timer.run()
  }
  const end = (how: ListenEnd = { kind: 'done' }) => last().events.ended(how)
  return {
    dictation,
    listeners,
    sent,
    armed,
    last,
    start,
    end,
    longest,
    prepared: (ready: boolean) => prepared(ready),
  }
}

const audio = new Uint8Array(3200)

describe('dictation', () => {
  test('starts only where it can hear, and says why not', async () => {
    const away = setUp({ unavailable: 'Transcripts need macOS or Windows.' })
    expect(await away.dictation.start()).toEqual({ message: 'Transcripts need macOS or Windows.' })
    const off = setUp({ allowed: false })
    expect(await off.dictation.start()).toEqual({ message: MICROPHONE_OFF })
    for (const each of [away, off]) {
      expect(each.listeners).toEqual([])
      expect(each.armed.size).toBe(0)
    }
  })

  test('the page may open the microphone while it listens, and its words come back', async () => {
    const d = setUp()
    const id = await d.start()
    expect(d.armed.has(id)).toBe(true)
    expect(d.dictation.audio(id, audio)).toBe(true)
    expect(d.last().written).toBe(audio.byteLength)
    d.last().events.heard('Make the', false)
    d.last().events.heard('Make the button bigger.', true)
    d.dictation.stop(id)
    expect(d.last().finished).toBe(true)
    expect(d.armed.has(id)).toBe(false)
    d.end()
    expect(d.sent).toEqual([
      { id, kind: 'heard', text: 'Make the', final: false },
      { id, kind: 'heard', text: 'Make the button bigger.', final: true },
      { id, kind: 'done' },
    ])
  })

  test('listens for the names on the page', async () => {
    const d = setUp()
    await d.start()
    expect(d.last().hints).toEqual(['Harbour Street Budget Planner', 'Dashboard'])
  })

  test('audio for another dictation, or after the microphone closed, goes nowhere', async () => {
    const d = setUp()
    const id = await d.start()
    expect(d.dictation.audio(id + 1, audio)).toBe(false)
    d.dictation.stop(id)
    expect(d.dictation.audio(id, audio)).toBe(false)
    expect(d.last().written).toBe(0)
  })

  test('a new start ends the one before, and nothing more comes from it', async () => {
    const d = setUp()
    const first = await d.start()
    const before = d.last()
    const second = await d.start()
    expect(before.cancelled).toBe(true)
    expect(d.armed.has(first)).toBe(false)
    before.events.heard('stale', false)
    before.events.ended({ kind: 'done' })
    expect(d.sent).toEqual([])
    expect(d.dictation.audio(second, audio)).toBe(true)
  })

  test('a start that the page cancelled while it asked for the microphone gives up', async () => {
    const d = setUp()
    const asking = d.dictation.start()
    d.dictation.cancel()
    expect(await asking).toEqual({ message: '' })
    expect(d.listeners).toEqual([])
    expect(d.armed.size).toBe(0)
  })

  test('it stops by itself as long as a Voice mode comment may run', async () => {
    const d = setUp()
    const id = await d.start()
    expect(MAX_VOICE_COMMENT_MS).toBeGreaterThan(0)
    d.longest()
    expect(d.last().finished).toBe(true)
    expect(d.armed.has(id)).toBe(false)
  })

  test('without the speech model, it gets it, and says when it can listen', async () => {
    const d = setUp()
    const id = await d.start()
    d.end({ kind: 'model' })
    expect(d.sent).toEqual([{ id, kind: 'stopped', message: GETTING_MODEL }])
    expect(d.armed.has(id)).toBe(false)
    d.prepared(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(d.sent.at(-1)).toEqual({ id, kind: 'stopped', message: MODEL_READY })

    const failed = setUp()
    const again = await failed.start()
    failed.end({ kind: 'model' })
    failed.prepared(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(failed.sent.at(-1)).toEqual({ id: again, kind: 'stopped', message: NO_MODEL })
  })

  test('it says why it stopped hearing', async () => {
    const d = setUp()
    const id = await d.start()
    d.end({ kind: 'unavailable', reason: 'Speech transcription is unavailable.' })
    const next = await d.start()
    d.end({ kind: 'failed' })
    expect(d.sent).toEqual([
      { id, kind: 'stopped', message: 'Speech transcription is unavailable.' },
      { id: next, kind: 'stopped', message: NOT_HEARD },
    ])
  })

  test('what main says is checked before the page acts on it', () => {
    expect(isDictationUpdate({ id: 1, kind: 'heard', text: 'hi', final: false })).toBe(true)
    expect(isDictationUpdate({ id: 1, kind: 'done' })).toBe(true)
    expect(isDictationUpdate({ id: 1, kind: 'stopped', message: 'why' })).toBe(true)
    expect(isDictationUpdate({ id: '1', kind: 'done' })).toBe(false)
    expect(isDictationUpdate({ id: 1, kind: 'heard', text: 3, final: false })).toBe(false)
    expect(isDictationUpdate({ id: 1, kind: 'other' })).toBe(false)
    expect(isDictationUpdate(null)).toBe(false)
  })
})
