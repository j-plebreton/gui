import { type GuiTune, renderSoundWav } from '../../../shared/sounds'

/** Minimum spacing between identical sounds so simultaneous tabs never stack loudly. */
const COOLDOWN_MS = 250

/** Each chime's WAV, made when it first plays. */
const urls = new Map<GuiTune, string>()
const lastPlayed = new Map<GuiTune, number>()
/** Chimes asked for that the system's sound has yet to start. */
const starting = new Set<GuiTune>()

function urlFor(kind: GuiTune): string {
  const made = urls.get(kind)
  if (made) return made
  const url = URL.createObjectURL(new Blob([renderSoundWav(kind)], { type: 'audio/wav' }))
  urls.set(kind, url)
  return url
}

/**
 * Plays one of Gui's synthesized chimes at `volume` (0..1 of its full level). Safe to call from
 * any renderer (chrome or Settings preview); fails silently if the OS has no audio output.
 *
 * Through an `<audio>` element rather than an `AudioContext`: making one of those holds the
 * whole page until the system's sound answers, 20 seconds with a stuck driver.
 */
export function playGuiSound(kind: GuiTune, volume: number, { force = false } = {}) {
  if (volume <= 0) return
  // However many wait for sound that's stuck, they'd all start at once: one of a kind is enough.
  if (starting.has(kind)) return
  const now = performance.now()
  if (!force) {
    const prev = lastPlayed.get(kind) ?? -Infinity
    if (now - prev < COOLDOWN_MS) return
  }
  lastPlayed.set(kind, now)
  starting.add(kind)
  // An element of its own each time, so chimes may overlap.
  const audio = new Audio(urlFor(kind))
  audio.volume = volume
  audio
    .play()
    .catch(() => undefined)
    .finally(() => starting.delete(kind))
}
