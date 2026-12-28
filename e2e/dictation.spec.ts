import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sleep, waitFor } from './helpers/env'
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

/**
 * Deletes a test's folder. Gui is still open, and on Windows the sound can't be deleted while
 * Chromium reads it.
 */
const discard = (folder: string) =>
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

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
    discard(doors)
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
    discard(doors)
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

/** The button is off, not spinning, and dictates again when it's clicked. */
async function readyAgain(session: GuiSession) {
  await expect(button(session, 'Dictate')).toHaveAttribute('aria-pressed', 'false')
  await expect(button(session, 'Dictate')).not.toHaveAttribute('aria-busy', 'true')
  // Because main said it was over, not because the button gave up waiting.
  await expect(session.chat.getByText('Gui didn’t get the last words')).toHaveCount(0)
  await session.shot('ready-again')
  await button(session, 'Dictate').click()
  await expect(button(session, 'Stop dictating')).toHaveAttribute('aria-pressed', 'true')
}

/** The chat shrinks to its bubble, as picking does, long enough for the last words to come. */
async function toBubbleAndBack(session: GuiSession) {
  await session.chrome.evaluate(() => window.gui.toggleSelect())
  await expect(button(session, 'Show chat')).toBeVisible()
  await expect(session.chat.locator('[data-composer]')).toHaveCount(0)
  await sleep(1500)
  await (await session.pickPage()).keyboard.press('Escape')
  await expect(session.chat.locator('[data-composer]')).toBeVisible()
}

test('Dictation: the chat shrinking to its bubble stops it, and it’s ready when the chat is back', async ({
  launch,
}) => {
  await dictating(launch, STUB, async (session) => {
    await session.waitForPreview()
    await dictate(session)
    await toBubbleAndBack(session)
    await readyAgain(session)
    // The last words came while there was no message box, and are in the message all the same.
    const box = session.chat.getByRole('textbox', { name: /^Message / })
    await expect(box).toHaveText(/^Make the heading bigger\./)
  })
})

test('Dictation: it’s ready after a message is sent and the chat shrinks to its bubble', async ({
  launch,
}) => {
  await dictating(launch, STUB, async (session) => {
    await session.waitForPreview()
    await dictate(session)
    await sendDraft(session)
    await toBubbleAndBack(session)
    await readyAgain(session)
  })
})

test('Dictation: hiding the chat stops it, and it’s ready when the chat is back', async ({
  launch,
}) => {
  await dictating(launch, STUB, async (session) => {
    await session.waitForPreview()
    await dictate(session)
    await session.chrome.evaluate(() => window.gui.toggleChat())
    await waitFor(async () => !(await session.state()).chatVisible, 'a hidden chat')
    await sleep(1500)
    await session.chrome.evaluate(() => window.gui.toggleChat())
    await waitFor(async () => (await session.state()).chatVisible, 'the chat again')
    await readyAgain(session)
  })
})

test('Dictation: it goes on as the sidebar’s chat pops out into its own window', async ({
  launch,
}) => {
  await dictating(launch, STUB, async (session) => {
    await session.waitForPreview()
    await session.chat.evaluate(() => window.gui.toggleDock())
    await expect(session.chat.locator('[data-composer]')).toBeVisible()
    await dictate(session)
    await session.chat.evaluate(() => window.gui.togglePopOut())
    await waitFor(async () => (await session.windowCount()) === 2, 'the chat in its own window')
    await sleep(1500)
    await expect(button(session, 'Stop dictating')).toHaveAttribute('aria-pressed', 'true')
  })
})

/** The stand-in, never ending once the audio has */
const STUCK_STUB = `${STUB.replace(/process\.stdin\.on\('end'.*\n/, '')}setInterval(() => {}, 1000)\n`

test('Dictation: the spinner ends when the last words never come', async ({ launch }) => {
  await dictating(launch, STUCK_STUB, async (session) => {
    await session.waitForPreview()
    await dictate(session)
    await button(session, 'Stop dictating').click()
    await readyAgain(session)
  })
})

test('Dictation: sending the message while it listens, or settles, leaves it ready', async ({
  launch,
}) => {
  await dictating(launch, STUB, async (session) => {
    await session.waitForPreview()
    await dictate(session)
    await button(session, 'Stop dictating').click()
    await sendDraft(session)
    await readyAgain(session)
    await sendDraft(session)
    await sleep(1500)
    await expect(
      session.chat.getByRole('button', { name: /^(Dictate|Stop dictating)$/ }),
    ).not.toHaveAttribute('aria-busy', 'true')
  })
})
