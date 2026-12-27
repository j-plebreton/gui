import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import type { GuiSession, LaunchOptions } from './helpers/session'
import { expect, test } from './helpers/test'

// Dictation (chat/dictation.ts, main/dictation.ts): the message box's microphone button. A
// click opens the microphone in the chat page, and the words are written where the caret is
// as they're heard, each guess over the one before; another click closes it, and the last
// words settle into the message. Neither the microphone nor the speech model is touched:
// Chromium's fake capture plays a recorded tone where the microphone would be
// (GUI_E2E_VOICE_AUDIO), and a script that prints scripted words stands in for the
// transcriber (GUI_E2E_VOICE_HELPER), run as Windows' is, by Gui's Electron as Node.

/**
 * The transcriber's stand-in: ready at once, a guess once audio has come, and the settled
 * words when the audio ends.
 */
const STUB = String.raw`
const say = (line) => process.stdout.write(JSON.stringify(line) + '\n')
if (process.argv.includes('--prepare')) process.exit(0)
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'args.json'), JSON.stringify(process.argv.slice(2)))
say({ ready: true })
let bytes = 0
let guessed = false
process.stdin.on('data', (chunk) => {
  bytes += chunk.length
  if (guessed || bytes < 3200) return
  guessed = true
  say({ text: 'Make the heading', final: false })
})
process.stdin.on('end', () => say({ text: 'Make the heading bigger.', final: true }))
`

/** Three seconds of a 220 Hz tone, 48 kHz mono 16-bit: Chromium's fake microphone loops it. */
function toneWav(path: string) {
  const rate = 48_000
  const samples = rate * 3
  const out = Buffer.alloc(44 + samples * 2)
  out.write('RIFF', 0)
  out.writeUInt32LE(out.length - 8, 4)
  out.write('WAVE', 8)
  out.write('fmt ', 12)
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20)
  out.writeUInt16LE(1, 22)
  out.writeUInt32LE(rate, 24)
  out.writeUInt32LE(rate * 2, 28)
  out.writeUInt16LE(2, 32)
  out.writeUInt16LE(16, 34)
  out.write('data', 36)
  out.writeUInt32LE(samples * 2, 40)
  for (let index = 0; index < samples; index++)
    out.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * 220 * index) / rate) * 6000),
      44 + index * 2,
    )
  writeFileSync(path, out)
}

type Launch = (options: LaunchOptions) => Promise<GuiSession>

/** Launches with `stub` for the transcriber and a tone for the microphone. */
async function dictating(
  launch: Launch,
  stub: string,
  run: (session: GuiSession) => Promise<void>,
) {
  const doors = mkdtempSync(join(tmpdir(), 'gui-dictation-e2e-'))
  try {
    const helper = join(doors, 'gui-transcribe.js')
    writeFileSync(helper, stub)
    const wav = join(doors, 'voice.wav')
    toneWav(wav)
    await run(
      await launch({
        fixture: 'vite',
        env: { GUI_E2E_VOICE_HELPER: helper, GUI_E2E_VOICE_AUDIO: wav },
      }),
    )
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
}

test('Dictation: words said go into the message where the caret is, and settle when it stops', async ({
  launch,
}) => {
  const doors = mkdtempSync(join(tmpdir(), 'gui-dictation-e2e-'))
  try {
    const stub = join(doors, 'gui-transcribe.js')
    writeFileSync(stub, STUB)
    const wav = join(doors, 'voice.wav')
    toneWav(wav)
    const session = await launch({
      fixture: 'vite',
      env: { GUI_E2E_VOICE_HELPER: stub, GUI_E2E_VOICE_AUDIO: wav },
    })
    await session.waitForPreview()
    const box = session.chat.getByRole('textbox', { name: /^Message / })
    await box.click()
    await box.pressSequentially('Please:')

    const dictate = session.chat.getByRole('button', { name: 'Dictate' })
    await dictate.click()
    const stop = session.chat.getByRole('button', { name: 'Stop dictating' })
    await expect(stop).toHaveAttribute('aria-pressed', 'true')
    // The guess is written after what was typed, with a space between.
    await expect(box).toHaveText('Please: Make the heading')
    // The transcriber was told the names on the preview page: its title, then its heading.
    const args = JSON.parse(readFileSync(join(doors, 'args.json'), 'utf8')) as string[]
    expect(args).toContain('--listen')
    expect(args.filter((_, index) => args[index - 1] === '--hint')).toEqual(['Gui Vite fixture'])

    await stop.click()
    // The settled words replace the guess, and the button is ready to dictate again.
    await expect(box).toHaveText('Please: Make the heading bigger.')
    await expect(dictate).toHaveAttribute('aria-pressed', 'false')
  } finally {
    rmSync(doors, { recursive: true, force: true })
  }
})

const button = (session: GuiSession, name: string) =>
  session.chat.getByRole('button', { name, exact: true })

/** Starts dictating, and waits for the first words. */
async function dictate(session: GuiSession) {
  await button(session, 'Dictate').click()
  await expect(button(session, 'Stop dictating')).toHaveAttribute('aria-pressed', 'true')
  await expect(session.chat.getByRole('textbox', { name: /^Message / })).toHaveText(
    /Make the heading/,
  )
}

const sendDraft = (session: GuiSession) =>
  session.chat
    .locator('form:has([data-composer])')
    .evaluate((form) => (form as HTMLFormElement).requestSubmit())

test('Dictation: sending the message ends it, and its last words stay out of the next', async ({
  launch,
}) => {
  const notes = mkdtempSync(join(tmpdir(), 'gui-dictation-e2e-'))
  const said = join(notes, 'said')
  // It leaves a file once it has said its last words, as the microphone closes.
  const stub = `${STUB}
process.stdin.on('end', () => require('node:fs').writeFileSync(${JSON.stringify(said)}, ''))
`
  try {
    await dictating(launch, stub, async (session) => {
      await session.waitForPreview()
      const box = session.chat.getByRole('textbox', { name: /^Message / })
      await dictate(session)
      await sendDraft(session)
      await expect(button(session, 'Dictate')).toHaveAttribute('aria-pressed', 'false')
      await expect(box).toHaveText('')
      await waitFor(() => existsSync(said), 'the last words')
      await box.pressSequentially('Next')
      await expect(box).toHaveText('Next')
      // And the button dictates into the next message.
      await dictate(session)
      await expect(box).toHaveText('Next Make the heading')
    })
  } finally {
    rmSync(notes, { recursive: true, force: true })
  }
})
