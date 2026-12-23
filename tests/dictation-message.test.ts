/// <reference types="vite/client" />
import { afterEach, describe, expect, mock, test } from 'bun:test'
import type { DictationStart } from '../src/shared/voice'

// Which message dictated words go in (src/renderer/src/chat/dictation.ts): the one that was
// being written, never the next. Stand-ins for main and the microphone.

const stopped: number[] = []
const microphones: { stopped: boolean }[] = []
let ids = 0
const gui = new Proxy(
  {},
  {
    get(_target, name: string) {
      if (name === 'startDictation') return async (): Promise<DictationStart> => ({ id: ++ids })
      if (name === 'stopDictation') return (id: number) => stopped.push(id)
      // Read as the icons load, by other tests' files too: this stand-in outlives this one.
      if (name === 'getSymbols') return () => Promise.resolve({})
      return () => () => {}
    },
  },
)
mock.module('../src/renderer/src/lib/api', () => ({ gui }))
mock.module('../src/renderer/src/app/voice-capture', () => ({
  failure: () => 'failed',
  Microphone: class {
    stopped = false
    constructor() {
      microphones.push(this)
    }
    async open() {}
    stop() {
      this.stopped = true
    }
  },
}))
// What the chat's modules read of the page as they load; taken away again, as other tests' pages
// are their own.
const page = {
  matchMedia: () => ({ matches: true, addEventListener: () => {} }),
  document: { visibilityState: 'visible', addEventListener: () => {} },
}
Object.assign(globalThis, page)
const { applyDictation, toggleDictation, useDictation } = await import(
  '../src/renderer/src/chat/dictation'
)
const { noteSend, sendOver, setDraft, setNotice, settleSend, useChat } = await import(
  '../src/renderer/src/chat/store'
)
const { draftText } = await import('../src/renderer/src/chat/draft')
for (const name of Object.keys(page)) Reflect.deleteProperty(globalThis, name)

const text = () => draftText(useChat.getState().draft.doc)
const state = () => useDictation.getState().state
async function listening() {
  toggleDictation()
  for (let turn = 0; turn < 5; turn++) await Promise.resolve()
  expect(state()).toBe('listening')
  return ids
}
/** Past the moment (SENT_CLEAR_MS) the message box keeps a message main took */
const cleared = () => new Promise((resolve) => setTimeout(resolve, 350))
const hear = (id: number, words: string) =>
  applyDictation({ id, kind: 'heard', text: words, final: false })

afterEach(async () => {
  // A message still on its way out goes first.
  await cleared()
  applyDictation({ id: ids, kind: 'done' })
  stopped.length = 0
  setDraft('')
})

describe('dictated words', () => {
  test('go in the message being written, also after what’s typed before the first of them', async () => {
    const id = await listening()
    setDraft('Hello')
    hear(id, 'there')
    expect(text()).toBe('Hello there')
  })

  test('don’t go in the next message, whatever’s typed in it already', async () => {
    setDraft('Fix this')
    const id = await listening()
    noteSend('Fix this', [])
    settleSend(true, 'Fix this', [])
    setDraft('Also')
    await cleared()
    hear(id, 'the heading')
    expect(text()).toBe('Also')
    expect(stopped).toEqual([id])
    expect(state()).toBe('off')
  })

  test('don’t go in the next message when both started empty', async () => {
    const id = await listening()
    setDraft('Fix this')
    noteSend('Fix this', [])
    settleSend(true, 'Fix this', [])
    await cleared()
    hear(id, 'the heading')
    expect(text()).toBe('')
    expect(state()).toBe('off')
  })

  test('wait while a message is being sent, and go in it when main doesn’t take it', async () => {
    for (const refuse of [
      () => settleSend(false, 'Fix this', []),
      // The send threw.
      () => sendOver(false),
    ]) {
      setDraft('Fix this')
      const id = await listening()
      noteSend('Fix this', [])
      hear(id, 'the heading')
      applyDictation({ id, kind: 'done' })
      expect(text()).toBe('Fix this')
      refuse()
      expect(text()).toBe('Fix this the heading')
      expect(state()).toBe('off')
    }
    expect(stopped).toEqual([])
  })

  test('said for the next message while the last is being sent, go in the next', async () => {
    setDraft('Fix this')
    noteSend('Fix this', [])
    const id = await listening()
    hear(id, 'the')
    settleSend(true, 'Fix this', [])
    // The message box clears a moment after main takes the message; the words wait for that.
    expect(text()).toBe('Fix this')
    await cleared()
    expect(text()).toBe('the')
    hear(id, 'the footer')
    expect(text()).toBe('the footer')
  })

  test('ended while a message is being sent: the microphone closes, and it says why', async () => {
    for (const taken of [true, false]) {
      setDraft('Fix this')
      setNotice(null)
      noteSend('Fix this', [])
      const id = await listening()
      applyDictation({ id, kind: 'stopped', message: 'Getting the speech model ready.' })
      expect(microphones.at(-1)?.stopped).toBe(true)
      settleSend(taken, 'Fix this', [])
      if (taken) await cleared()
      expect(state()).toBe('off')
      expect(useChat.getState().notice).toBe('Getting the speech model ready.')
    }
  })

  test('a sent message clears the notice from before it, not a newer one', () => {
    setNotice('Old')
    noteSend('Fix this', [])
    settleSend(true, 'Fix this', [])
    expect(useChat.getState().notice).toBeNull()
    noteSend('Fix that', [])
    setNotice('New')
    settleSend(true, 'Fix that', [])
    expect(useChat.getState().notice).toBe('New')
  })
})
