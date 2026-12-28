import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { deviceNow, heardOnCard, noCard } from '../native/whisper/card'
import { execFileSync } from '../src/main/process'

// Windows' transcriber (native/whisper/main.ts) getting its models ready, with stand-ins for
// everything it would download already there.

const homes: string[] = []
afterAll(() => Promise.all(homes.map((home) => rm(home, { recursive: true, force: true }))))

const CPU = [
  'whisper-b5907/Release/whisper-cli.exe',
  'whisper-b5907/Release/whisper-server.exe',
  'models/ggml-small.en-q5_1.bin',
  'models/ggml-base.en.bin',
]
const CARD = [
  'whisper-b5907-cuda/Release/whisper-cli.exe',
  'whisper-b5907-cuda/Release/whisper-server.exe',
  'models/ggml-large-v3-turbo-q5_0.bin',
]

/** A folder with `files` in it, all empty: there, but nothing that runs. */
async function homeWith(files: string[]) {
  const home = await mkdtemp(join(tmpdir(), 'gui-whisper-'))
  homes.push(home)
  for (const file of files) {
    await mkdir(dirname(join(home, file)), { recursive: true })
    await writeFile(join(home, file), '')
  }
  return home
}

function run(home: string, args: string[], chosen?: string, extra: Record<string, string> = {}) {
  const { GUI_WHISPER_DEVICE: _, ...env } = process.env
  try {
    const out = execFileSync(
      process.execPath,
      [resolve(import.meta.dirname, '../native/whisper/main.ts'), ...args, '--locale', 'en-US'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...env,
          GUI_WHISPER_HOME: home,
          ...extra,
          ...(chosen ? { GUI_WHISPER_DEVICE: chosen } : {}),
        },
      },
    )
    return { code: 0, out: out.trim() }
  } catch (error) {
    const { status, stdout } = error as { status: number | null; stdout: string }
    return { code: status, out: String(stdout).trim() }
  }
}

const remembered = (home: string) => readFile(join(home, 'device'), 'utf8').catch(() => null)

describe.skipIf(process.platform !== 'win32' || process.arch !== 'x64')('the models', () => {
  test('downloads that were cut off are cleared, though there’s nothing left to download', async () => {
    const home = await homeWith(CPU)
    const cutOff = join(home, 'models', 'ggml-small.en-q5_1.bin.1.part')
    const underWay = join(home, 'models', 'ggml-small.en-q5_1.bin.2.part')
    for (const file of [cutOff, underWay]) await writeFile(file, '')
    const before = new Date(Date.now() - 2 * 60 * 60_000)
    await utimes(cutOff, before, before)

    const { code, out } = run(home, ['--prepare'], 'cpu')
    expect(code).toBe(0)
    expect(out).toContain('{"file":true}')
    expect(existsSync(cutOff)).toBe(false)
    expect(existsSync(underWay)).toBe(true)
    for (const file of CPU) expect(existsSync(join(home, file))).toBe(true)
  }, 20_000)

  test('a card that can’t hear leaves it to the processor, and getting ready still works', async () => {
    const home = await homeWith([...CPU, ...CARD])
    expect(run(home, ['--prepare']).code).toBe(0)
    expect(await remembered(home)).toBe('cpu')
  }, 20_000)

  test('the processor’s model comes first, so there’s always one to fall back to', async () => {
    const home = await homeWith(CARD)
    // Nothing can be downloaded: it stops there, and the card isn't tried without it.
    const { code, out } = run(home, ['--prepare'], undefined, {
      HTTPS_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '',
      no_proxy: '',
    })
    expect(code).toBe(1)
    expect(out).toBe('')
    expect(await remembered(home)).toBeNull()
  }, 20_000)

  test('a recording that nothing can hear isn’t blamed on the card', async () => {
    const home = await homeWith([...CPU, ...CARD, 'clip.wav'])
    expect(run(home, [join(home, 'clip.wav')]).code).toBe(1)
    expect(await remembered(home)).toBe('gpu')
  }, 20_000)

  test('a card that fails as it listens asks for the processor’s model when that isn’t here', async () => {
    const home = await homeWith(CARD)
    // Said too, as Gui may never hear of its exit.
    expect(run(home, ['--listen'])).toEqual({ code: 5, out: '{"exit":5}' })
    expect(await remembered(home)).toBe('cpu')
    // Asked for by name, the card is all that's tried.
    const only = await homeWith([...CPU, ...CARD])
    expect(run(only, ['--listen'], 'gpu').code).toBe(1)
    expect(await remembered(only)).toBeNull()
  }, 20_000)
})

describe('what hears', () => {
  test('is what works now: the card, unless it last failed and the processor is here', () => {
    expect(deviceNow({ gpu: true, cpu: true }, null)).toBe('gpu')
    expect(deviceNow({ gpu: true, cpu: true }, 'gpu')).toBe('gpu')
    expect(deviceNow({ gpu: true, cpu: true }, 'cpu')).toBe('cpu')
    // The card's kit isn't here yet: what is here goes on hearing.
    expect(deviceNow({ gpu: false, cpu: true }, null)).toBe('cpu')
    expect(deviceNow({ gpu: true, cpu: false }, 'cpu')).toBeNull()
    expect(deviceNow({ gpu: false, cpu: false }, null)).toBeNull()
  })

  test('is the card only when whisper.cpp says so', () => {
    expect(heardOnCard('whisper_backend_init_gpu: using CUDA0 backend\n')).toBe(true)
    expect(noCard('whisper_backend_init_gpu: using CUDA0 backend\n')).toBe(false)
    expect(heardOnCard('whisper_backend_init_gpu: no GPU found\n')).toBe(false)
    expect(noCard('whisper_backend_init_gpu: no GPU found\n')).toBe(true)
  })
})
