/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import type { DictationStart, DictationUpdate } from '../src/shared/voice'

// The message box's microphone button, from the chat page's side
// (src/renderer/src/chat/dictation.ts). Stand-ins for main and the microphone.

let say: (update: DictationUpdate) => void = () => {}
let answer: (start: DictationStart) => void = () => {}
const stopped: number[] = []
const gui = new Proxy(
  {},
  {
    get(_target, name: string) {
      if (name === 'startDictation')
        return () =>
          new Promise<DictationStart>((resolve) => {
            answer = resolve
          })
      if (name === 'stopDictation') return (id: number) => stopped.push(id)
      if (name === 'onDictation')
        return (listener: typeof say) => {
          say = listener
          return () => {
            say = () => {}
          }
        }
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
const { stopDictation, toggleDictation, useDictation, watchDictation } = await import(
  '../src/renderer/src/chat/dictation'
)
const { useChat } = await import('../src/renderer/src/chat/store')

for (const name of Object.keys(page)) Reflect.deleteProperty(globalThis, name)

const state = () => useDictation.getState().state
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve()
}
let ids = 0
async function listening() {
  toggleDictation()
  answer({ id: ++ids })
  await settle()
  expect(state()).toBe('listening')
  return ids
}

let unwatch = () => {}
beforeEach(() => {
  jest.useFakeTimers()
  stopped.length = 0
  useChat.setState({ seen: true, notice: null })
  unwatch = watchDictation()
})
afterEach(() => {
  unwatch()
  jest.runOnlyPendingTimers()
  jest.useRealTimers()
})

describe('the microphone button', () => {
  test('is ready again once the last words are in, with the message box gone meanwhile', async () => {
    const id = await listening()
    stopDictation()
    expect(state()).toBe('settling')
    expect(stopped).toEqual([id])
    say({ id, kind: 'done' })
    expect(state()).toBe('off')
  })

  test('stops when nobody can see the chat', async () => {
    const id = await listening()
    useChat.setState({ seen: false })
    expect(stopped).toEqual([id])
    say({ id, kind: 'done' })
    expect(state()).toBe('off')
  })

  test('never spins for good: it gives up on last words that don’t come, and says so', async () => {
    await listening()
    stopDictation()
    // Stopped again (the message box went away): no more time for it.
    jest.advanceTimersByTime(5000)
    stopDictation()
    expect(state()).toBe('settling')
    jest.advanceTimersByTime(70_000)
    expect(state()).toBe('off')
    expect(useChat.getState().notice).toBe('Gui didn’t get the last words. Try again.')
    await listening()
  })

  test('never spins for good: it gives up on a start that main doesn’t answer', async () => {
    toggleDictation()
    expect(state()).toBe('starting')
    jest.advanceTimersByTime(60_000)
    expect(state()).toBe('off')
    expect(useChat.getState().notice).toBe('Dictation didn’t start. Try again.')
  })

  test('a start stopped before main answered doesn’t leave main listening', async () => {
    toggleDictation()
    stopDictation()
    expect(state()).toBe('off')
    answer({ id: ++ids })
    await settle()
    expect(stopped).toEqual([ids])
    expect(state()).toBe('off')
  })
})
