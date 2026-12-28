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
const { applyDictation, endDictation, toggleDictation, useDictation } = await import(
  '../src/renderer/src/chat/dictation'
)
const { noteSend, setDraft, settleSend, useChat } = await import('../src/renderer/src/chat/store')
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

  test('sending the message ends it at once, and later words are dropped', async () => {
    const id = await listening()
    hear(id, 'Fix')
    endDictation()
    expect(state()).toBe('off')
    expect(stopped).toEqual([id])
    expect(microphones.at(-1)?.stopped).toBe(true)
    noteSend('Fix', [])
    hear(id, 'Fix this')
    settleSend(true, 'Fix', [])
    await cleared()
    expect(text()).toBe('')
    setDraft('Also')
    hear(id, 'Fix this now')
    applyDictation({ id, kind: 'done' })
    expect(text()).toBe('Also')
  })

  test('sending as it starts stops main listening too', async () => {
    toggleDictation()
    expect(state()).toBe('starting')
    endDictation()
    expect(state()).toBe('off')
    for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    expect(state()).toBe('off')
    expect(stopped).toEqual([ids])
  })

  test('sending with nothing being said does nothing', () => {
    endDictation()
    expect(state()).toBe('off')
    expect(stopped).toEqual([])
  })
})

describe('the microphone button while a message is being sent', () => {
  test('does nothing until the message has left the message box', async () => {
    setDraft('Fix this')
    noteSend('Fix this', [])
    toggleDictation()
    expect(state()).toBe('off')
    settleSend(true, 'Fix this', [])
    toggleDictation()
    expect(state()).toBe('off')
    await cleared()
    expect(text()).toBe('')
    hear(await listening(), 'the footer')
    expect(text()).toBe('the footer')
  })

  test('works again when main doesn’t take the message', async () => {
    setDraft('Fix this')
    noteSend('Fix this', [])
    settleSend(false, 'Fix this', [])
    hear(await listening(), 'now')
    expect(text()).toBe('Fix this now')
  })
})
