import { describe, expect, test } from 'bun:test'
import { hintWords, PAGE_WORDS } from '../src/shared/voice'

// The names on a preview page that dictation and a narrated recording expect (PAGE_WORDS,
// src/shared/voice.ts), run against a stand-in for the page's document.

interface Heading {
  textContent: string
  hidden?: boolean
}

function wordsOn(title: string, headings: Heading[]) {
  const document = {
    title,
    querySelectorAll: () =>
      headings.map((heading) => ({
        textContent: heading.textContent,
        checkVisibility: () => !heading.hidden,
      })),
  }
  return hintWords(new Function('document', `return ${PAGE_WORDS}`)(document))
}

describe("the page's names", () => {
  test('are the parts of its title, then its headings that show, each once', () => {
    expect(
      wordsOn('Login — Harbour Street Budget Planner', [
        { textContent: '  Harbour Street\n Budget Planner ' },
        { textContent: 'Budget and savings' },
        { textContent: 'Hidden menu', hidden: true },
      ]),
    ).toEqual(['Login', 'Harbour Street Budget Planner', 'Budget and savings'])
  })

  test('a title split with a bar or a hyphen, and none, both work', () => {
    expect(wordsOn('Savings | Harbour Street - Planner', [])).toEqual([
      'Savings',
      'Harbour Street',
      'Planner',
    ])
    // A hyphen inside a word isn't a split.
    expect(wordsOn('Re-finance', [])).toEqual(['Re-finance'])
    expect(wordsOn('', [{ textContent: 'Rent' }])).toEqual(['Rent'])
  })

  test('long runs of words are left out, and there are at most eight', () => {
    const many = Array.from({ length: 12 }, (_, index) => ({ textContent: `Heading ${index}` }))
    expect(wordsOn('', many)).toHaveLength(8)
    expect(wordsOn('x'.repeat(61), [])).toEqual([])
  })
})
