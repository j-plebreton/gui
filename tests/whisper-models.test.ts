import { afterAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from '../src/main/process'

// Windows' transcriber (native/whisper/main.ts) getting its models ready, with stand-ins for
// everything it would download already there.

const home = await mkdtemp(join(tmpdir(), 'gui-whisper-'))
afterAll(() => rm(home, { recursive: true, force: true }))

test.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
  'downloads that were cut off are cleared, though there’s nothing left to download',
  async () => {
    const release = join(home, 'whisper-b5907', 'Release')
    const models = join(home, 'models')
    await mkdir(release, { recursive: true })
    await mkdir(models)
    const there = [
      join(release, 'whisper-cli.exe'),
      join(release, 'whisper-server.exe'),
      join(models, 'ggml-small.en-q5_1.bin'),
      join(models, 'ggml-base.en.bin'),
    ]
    const cutOff = join(models, 'ggml-small.en-q5_1.bin.1.part')
    const underWay = join(models, 'ggml-small.en-q5_1.bin.2.part')
    for (const file of [...there, cutOff, underWay]) await writeFile(file, '')
    const before = new Date(Date.now() - 2 * 60 * 60_000)
    await utimes(cutOff, before, before)

    const out = execFileSync(
      process.execPath,
      [resolve(import.meta.dirname, '../native/whisper/main.ts'), '--prepare', '--locale', 'en-US'],
      {
        encoding: 'utf8',
        env: { ...process.env, GUI_WHISPER_HOME: home, GUI_WHISPER_DEVICE: 'cpu' },
      },
    )
    expect(out.trim()).toBe('{"file":true}')
    expect(existsSync(cutOff)).toBe(false)
    expect(existsSync(underWay)).toBe(true)
    for (const file of there) expect(existsSync(file)).toBe(true)
  },
  20_000,
)
