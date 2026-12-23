/// <reference types="vite/client" />
import { afterEach, describe, expect, mock, test } from 'bun:test'
import type { DictationStart } from '../src/shared/voice'

// Which message dictated words go in (src/renderer/src/chat/dictation.ts): the one that was
// being written, never the next. Stand-ins for main and the microphone.

const stopped: number[] = []
let ids = 0
const gui = new Proxy(
  {},
  {
    get(_target, name: string) {
      if (name === 'startDictation') return async (): Promise<DictationStart> => ({ id: ++ids })
      if (name === 'stopDictation') return (id: number) => stopped.push(id)
      return () => () => {}
    },
  },
)
mock.module('../src/renderer/src/lib/api', () => ({ gui }))
mock.module('../src/renderer/src/app/voice-capture', () => ({
  failure: () => 'failed',
  Microphone: class {
    stopped = false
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
const { noteSend, sendAnswered, setDraft, settleSend, useChat } = await import(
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
const hear = (id: number, words: string) =>
  applyDictation({ id, kind: 'heard', text: words, final: false })

afterEach(() => {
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
    setDraft('')
    hear(id, 'the heading')
    expect(text()).toBe('')
    expect(state()).toBe('off')
  })

  test('wait while a message is being sent, and go in it when main doesn’t take it', async () => {
    for (const refuse of [
      () => settleSend(false, 'Fix this', []),
      // The send threw.
      () => sendAnswered(false),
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
    toggleDictation()
    for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    expect(state()).toBe('starting')
    settleSend(true, 'Fix this', [])
    for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    expect(state()).toBe('listening')
    // The message box clears a moment after main takes the message.
    setDraft('')
    hear(ids, 'the footer')
    expect(text()).toBe('the footer')
  })
})
