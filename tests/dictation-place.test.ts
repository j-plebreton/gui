import { describe, expect, test } from 'bun:test'
import { placeAgain, placeAt, placeWords } from '../src/renderer/src/chat/dictation-place'

// Where dictation's words go in the message (src/renderer/src/chat/dictation-place.ts).

describe('dictated words', () => {
  test('go where the caret is, after a space when they’d run into a word', () => {
    expect(placeAt('', 0)).toEqual({ at: 0, written: '', gap: '' })
    expect(placeAt('Make it', 7)).toEqual({ at: 7, written: '', gap: ' ' })
    expect(placeAt('Make it ', 8)).toEqual({ at: 8, written: '', gap: '' })
    // A selected range: at the end.
    expect(placeAt('Make it', -1)).toEqual({ at: 7, written: '', gap: ' ' })
  })

  test('each guess replaces the one before, and what’s around them stays', () => {
    const place = placeAt('Make it. Thanks', 7)
    const first = placeWords('Make it. Thanks', place, 'big')
    expect(first).toEqual({ text: 'Make it big. Thanks', caret: 11, written: ' big' })
    const second = placeWords(first?.text ?? '', { ...place, written: ' big' }, ' bigger ')
    expect(second).toEqual({ text: 'Make it bigger. Thanks', caret: 14, written: ' bigger' })
  })

  test('nothing heard writes nothing, not even the space', () => {
    expect(placeWords('Make it', placeAt('Make it', 7), '  ')).toEqual({
      text: 'Make it',
      caret: 7,
      written: '',
    })
  })

  test('leave the caret where the user is typing past them', () => {
    const place = { at: 0, written: 'Make the heading', gap: '' }
    const text = 'Make the heading and the foot'
    const typing = placeWords(text, place, 'Make the heading bigger', text.length)
    expect(typing?.text).toBe('Make the heading bigger and the foot')
    expect(typing?.caret).toBe(typing?.text.length)
    // Before them it stays too, and right after them it follows them.
    const second = { at: 8, written: 'big', gap: '' }
    expect(placeWords('Make it big', second, 'bigger', 2)?.caret).toBe(2)
    expect(placeWords('Make it big', second, 'bigger', 11)?.caret).toBe(14)
  })

  test('go where the caret is now when the message changed before the first of them', () => {
    expect(placeAgain('', 'Hello', 5)).toEqual({ at: 5, written: '', gap: ' ' })
    // Sent or cleared: they aren't for the next message.
    expect(placeAgain('Fix this', '', 0)).toBeNull()
  })

  test('are not written into a message that changed where they were', () => {
    // Sent: the message box is empty again.
    expect(placeWords('', { at: 0, written: 'Make it', gap: '' }, 'Make it bigger')).toBeNull()
    // Typed over.
    expect(placeWords('Make that', { at: 0, written: 'Make it', gap: '' }, 'Make it')).toBeNull()
  })
})
