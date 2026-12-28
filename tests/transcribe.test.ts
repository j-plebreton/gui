import { afterAll, describe, expect, mock, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from '../src/main/process'
import { IS_WINDOWS } from '../src/shared/platform'

const root = resolve(import.meta.dirname, '..')
mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => root,
    getPath: () => tmpdir(),
    once: () => {},
    off: () => {},
  },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  nativeImage: { createFromDataURL: () => ({ isEmpty: () => true }) },
}))
// Electron's; the helper itself reports an older macOS too.
const system = process as typeof process & { getSystemVersion?: () => string }
system.getSystemVersion ??= () =>
  process.platform === 'darwin'
    ? execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()
    : '0'
const {
  modelMissing,
  prepareTranscription,
  transcribe,
  transcriberExitMessage,
  transcriberPath,
  transcriptionUnavailable,
} = await import('../src/main/transcribe')

const dir = await mkdtemp(join(tmpdir(), 'gui-transcribe-'))
afterAll(() => rm(dir, { recursive: true, force: true }))

/**
 * A stub transcriber: a script, which runs as Windows' does, with this process's runtime (Bun's
 * here, Electron's as Node in Gui; spawnTranscriber).
 */
async function helper(name: string, script: string) {
  const file = join(dir, `${name}.js`)
  await writeFile(file, `${script}\n`)
  return file
}

const available = transcriptionUnavailable() === null

describe.skipIf(!available)('transcribe', () => {
  test("reads the helper's segments, in order and trimmed", async () => {
    const fake = await helper(
      'ok',
      `process.stdout.write('{"locale":"en-US","segments":[{"start":900,"end":1500,"text":" second ","words":[]},{"start":0,"end":800,"text":"first","words":[{"start":0,"end":400,"text":"first"}]},{"start":1600,"end":1700,"text":"  "}]}')`,
    )
    const result = await transcribe('in.wav', new AbortController().signal, fake)
    expect(result).toEqual({
      engine: IS_WINDOWS ? 'whisper' : 'apple',
      locale: 'en-US',
      segments: [
        { start: 0, end: 800, text: 'first', words: [{ start: 0, end: 400, text: 'first' }] },
        { start: 900, end: 1500, text: 'second', words: [] },
      ],
    })
  })

  test('a script transcriber is told the names to expect; a program is not', async () => {
    // It prints what it was asked, as a transcript.
    const echo = `process.stdout.write(JSON.stringify({locale:'en-US',segments:[{start:0,end:1,text:JSON.stringify(process.argv.slice(2)),words:[]}]}))`
    const fake = await helper('args', echo)
    const result = await transcribe('in.wav', new AbortController().signal, fake, [
      'Harbour Street Budget Planner',
      '--locale',
    ])
    expect(JSON.parse(result.segments[0]?.text ?? '')).toEqual([
      'in.wav',
      '--hint',
      'Harbour Street Budget Planner',
    ])
  })

  test('says why when this computer or language cannot transcribe', async () => {
    const unavailable = await helper('unavailable', 'console.error("nope"); process.exit(3)')
    await expect(transcribe('in.wav', new AbortController().signal, unavailable)).rejects.toThrow(
      transcriberExitMessage(3) ?? '',
    )
    const failed = await helper(
      'failed',
      'console.error("Electron says something first."); console.error("The file is not audio."); process.exit(1)',
    )
    await expect(transcribe('in.wav', new AbortController().signal, failed)).rejects.toThrow(
      'Couldn’t transcribe: The file is not audio.',
    )
    const garbled = await helper('garbled', `process.stdout.write('{"segments":"no"}')`)
    await expect(transcribe('in.wav', new AbortController().signal, garbled)).rejects.toThrow(
      'Couldn’t read the transcript.',
    )
    for (const missing of ['missing', 'missing.js'])
      await expect(
        transcribe('in.wav', new AbortController().signal, join(dir, missing)),
      ).rejects.toThrow('The transcriber is missing from this copy of Gui.')
  })

  test('doesn’t wait for the listening model once the one for files is here', async () => {
    const getting = await helper(
      'getting-more',
      `process.stdout.write('{"file":true}\\n'); setTimeout(() => process.exit(1), 3000)`,
    )
    const quick = await helper('quick', `process.stdout.write('{"locale":"en-US","segments":[]}')`)
    let over = false
    const model = prepareTranscription(getting).then(() => {
      over = true
    })
    await transcribe('in.wav', new AbortController().signal, quick)
    expect(over).toBe(false)
    await model
  })

  test('waits for the speech model that’s on its way, and stops waiting when asked', async () => {
    const here = JSON.stringify(join(dir, 'model'))
    const getting = await helper(
      'getting',
      `setTimeout(() => require('node:fs').writeFileSync(${here}, ''), 400)`,
    )
    const needs = await helper(
      'needs',
      `if (!require('node:fs').existsSync(${here})) process.exit(1)
process.stdout.write('{"locale":"en-US","segments":[]}')`,
    )
    const model = prepareTranscription(getting)
    const abort = new AbortController()
    const stopped = transcribe('in.wav', abort.signal, needs)
    abort.abort()
    await expect(stopped).rejects.toThrow('Transcription stopped.')
    expect((await transcribe('in.wav', new AbortController().signal, needs)).segments).toEqual([])
    expect(await model).toBe(true)
  })

  test('gets the model again when the transcriber turns out not to have it', async () => {
    const gone = await helper('gone', 'process.exit(1)')
    // It's here, as the test before got it: nothing runs.
    expect(await prepareTranscription(gone)).toBe(true)
    modelMissing()
    expect(await prepareTranscription(gone)).toBe(false)
  })

  test('a transcriber left without a model that works gets one, and hears after all', async () => {
    const got = JSON.stringify(join(dir, 'got'))
    const lost = await helper(
      'lost',
      `const fs = require('node:fs')
if (process.argv.includes('--prepare')) fs.writeFileSync(${got}, '')
else if (!fs.existsSync(${got})) process.exit(5)
else process.stdout.write('{"locale":"en-US","segments":[]}')`,
    )
    expect((await transcribe('in.wav', new AbortController().signal, lost)).segments).toEqual([])
  })

  test('stops when asked', async () => {
    const slow = await helper('slow', 'setTimeout(() => {}, 5000)')
    const abort = new AbortController()
    const running = transcribe('in.wav', abort.signal, slow)
    abort.abort()
    await expect(running).rejects.toThrow('Transcription stopped.')
  })

  // The real helper on real speech, where it's been built (scripts/build-native.sh): macOS's
  // `say` speaks it.
  test.skipIf(process.platform !== 'darwin' || !existsSync(transcriberPath()))(
    'transcribes speech with word times',
    async () => {
      const aiff = join(dir, 'speech.aiff')
      const wav = join(dir, 'speech.wav')
      execFileSync('say', ['-o', aiff, 'Make this button bigger.'])
      execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, wav])
      const result = await transcribe(wav, new AbortController().signal)
      const said = result.segments.map((segment) => segment.text).join(' ')
      expect(said.toLowerCase()).toContain('button')
      const words = result.segments.flatMap((segment) => segment.words)
      expect(words.length).toBeGreaterThan(2)
      for (const word of words) expect(word.end).toBeGreaterThanOrEqual(word.start)
    },
    30_000,
  )
})
