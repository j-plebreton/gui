import { describe, expect, test } from 'bun:test'
import { playGuiSound } from '../src/renderer/src/lib/sounds'
import {
  DEFAULT_SOUND_CHOICES,
  DEFAULT_SOUND_VOLUME,
  GUI_SOUNDS,
  GUI_TUNES,
  isGuiSound,
  isSoundPlay,
  renderSoundPcm,
  renderSoundWav,
  SOUND_PEAK,
  soundChoicesFrom,
  soundToPlay,
  soundVolumeFrom,
} from '../src/shared/sounds'

describe('Gui sounds', () => {
  test('recognizes only the built-in sound identifiers', () => {
    for (const kind of GUI_SOUNDS) expect(isGuiSound(kind)).toBe(true)
    expect(isGuiSound('beep')).toBe(false)
    expect(isGuiSound(null)).toBe(false)
  })

  test('renders warm, click-free, peak-normalized PCM for every chime', () => {
    const rendered = new Map<string, Float32Array>()
    const peaks = new Map<string, number>()
    for (const tune of GUI_TUNES) {
      const pcm = renderSoundPcm(tune, 48_000)
      rendered.set(tune, pcm)
      expect(pcm.length).toBeGreaterThan(20_000)
      expect(pcm.length).toBeLessThan(160_000)
      let peak = 0
      for (const sample of pcm) {
        expect(Number.isFinite(sample)).toBe(true)
        const abs = Math.abs(sample)
        if (abs > peak) peak = abs
      }
      expect(peak).toBeLessThanOrEqual(SOUND_PEAK)
      expect(peak).toBeGreaterThan(SOUND_PEAK / 2)
      peaks.set(tune, peak)
      expect(Math.abs(pcm[0] ?? 1)).toBeLessThan(0.001)
      expect(Math.abs(pcm[pcm.length - 1] ?? 1)).toBeLessThan(0.001)
    }
    // By default an error is never quieter than a chat that only waits.
    expect(peaks.get(DEFAULT_SOUND_CHOICES.error) ?? 0).toBeGreaterThan(
      peaks.get(DEFAULT_SOUND_CHOICES.waiting) ?? 1,
    )
    // Each chime has its own motif.
    for (const [index, a] of GUI_TUNES.entries()) {
      for (const b of GUI_TUNES.slice(index + 1)) {
        const one = rendered.get(a) ?? new Float32Array(0)
        const other = rendered.get(b) ?? new Float32Array(0)
        let diff = Math.abs(one.length - other.length) / 1000
        for (let i = 0; i < Math.min(one.length, other.length); i += 100) {
          diff += Math.abs((one[i] ?? 0) - (other[i] ?? 0))
        }
        expect(diff).toBeGreaterThan(1)
      }
    }
  })

  test('saved choices keep what is valid for each moment, and the default for the rest', () => {
    expect(soundChoicesFrom(undefined)).toEqual({ ...DEFAULT_SOUND_CHOICES })
    expect(soundChoicesFrom({ done: 'bell', waiting: 'off', error: 'beep', extra: 'tap' })).toEqual(
      {
        done: 'bell',
        waiting: 'off',
        error: DEFAULT_SOUND_CHOICES.error,
      },
    )
  })

  test('a saved volume is kept between silent and full, in hundredths', () => {
    expect(soundVolumeFrom(0.333)).toBe(0.33)
    expect(soundVolumeFrom(-1)).toBe(0)
    expect(soundVolumeFrom(4)).toBe(1)
    for (const damaged of [Number.NaN, '0.5', null]) {
      expect(soundVolumeFrom(damaged)).toBe(DEFAULT_SOUND_VOLUME)
    }
  })

  test('each moment plays its own chime at the volume, or nothing', () => {
    const settings = {
      soundChoices: { done: 'bell', waiting: 'off', error: 'low' } as const,
      soundVolume: 0.4,
    }
    expect(soundToPlay('done', settings)).toEqual({ tune: 'bell', volume: 0.4 })
    expect(soundToPlay('error', settings)).toEqual({ tune: 'low', volume: 0.4 })
    expect(soundToPlay('waiting', settings)).toBeNull()
    expect(soundToPlay('done', { ...settings, soundVolume: 0 })).toBeNull()
  })

  test('a window plays only a chime there is, at a volume there can be', () => {
    expect(isSoundPlay({ tune: 'bell', volume: 0.5 })).toBe(true)
    expect(isSoundPlay({ tune: 'off', volume: 0.5 })).toBe(false)
    expect(isSoundPlay({ tune: 'bell', volume: 2 })).toBe(false)
    expect(isSoundPlay('done')).toBe(false)
  })

  test('writes every chime as a 16-bit mono WAV', () => {
    for (const tune of GUI_TUNES) {
      const pcm = renderSoundPcm(tune, 48_000)
      const wav = new DataView(renderSoundWav(tune))
      const text = (at: number) => String.fromCharCode(...new Uint8Array(wav.buffer, at, 4))
      expect([0, 8, 12, 36].map(text)).toEqual(['RIFF', 'WAVE', 'fmt ', 'data'])
      expect(wav.byteLength).toBe(44 + pcm.length * 2)
      expect(wav.getUint32(4, true)).toBe(wav.byteLength - 8)
      expect(wav.getUint32(16, true)).toBe(16)
      // PCM, channels, bytes a sample, bits a sample
      expect([20, 22, 32, 34].map((at) => wav.getUint16(at, true))).toEqual([1, 1, 2, 16])
      // Samples and bytes a second
      expect([24, 28].map((at) => wav.getUint32(at, true))).toEqual([48_000, 96_000])
      expect(wav.getUint32(40, true)).toBe(pcm.length * 2)
      // Every sample as rendered, but for rounding to 16 bits
      let off = 0
      pcm.forEach((sample, i) => {
        off = Math.max(off, Math.abs(wav.getInt16(44 + i * 2, true) - sample * 0x7fff))
      })
      expect(off).toBeLessThanOrEqual(0.5)
    }
  })

  test('keeps every chime under 5 seconds', () => {
    // Chromium takes a longer <audio> for something the user plays: the media keys and Now
    // Playing would control it.
    for (const tune of GUI_TUNES) {
      const wav = new DataView(renderSoundWav(tune))
      const seconds = wav.getUint32(40, true) / wav.getUint32(28, true)
      // The quick tap is the shortest, just over half a second.
      expect(seconds).toBeGreaterThan(0.5)
      expect(seconds).toBeLessThan(5)
    }
  })
})

test('chimes overlap but never stack, and stay silent where there is no sound', async () => {
  const realAudio = globalThis.Audio
  const played: { url: string; volume: number; start: () => void; fail: () => void }[] = []
  globalThis.Audio = class {
    volume = 1
    constructor(private readonly url: string) {}
    play() {
      return new Promise<void>((start, fail) =>
        played.push({ url: this.url, volume: this.volume, start, fail }),
      )
    }
  } as unknown as typeof Audio
  const settled = () => new Promise((done) => setTimeout(done))
  try {
    // The system's sound is stuck: of each kind, one waits for it, whatever else is asked for.
    playGuiSound('boarding', 0.4)
    playGuiSound('boarding', 0.4, { force: true })
    playGuiSound('low', 1)
    // Silent, there's nothing to play.
    playGuiSound('bell', 0, { force: true })
    expect(played.map(({ volume }) => volume)).toEqual([0.4, 1])
    for (const { start } of played) start()
    await settled()
    // The same chime again so soon is skipped, unless it's forced: then it overlaps.
    playGuiSound('boarding', 0.4)
    expect(played).toHaveLength(2)
    playGuiSound('boarding', 0.4, { force: true })
    expect(played).toHaveLength(3)
    expect(played[2]?.url).toBe(played[0]?.url)
    // No sound output isn't an error, and the next chime is tried again.
    played[2]?.fail()
    await settled()
    playGuiSound('boarding', 0.4, { force: true })
    expect(played).toHaveLength(4)
  } finally {
    globalThis.Audio = realAudio
  }
})
