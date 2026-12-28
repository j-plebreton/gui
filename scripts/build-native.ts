// Builds Gui's native helpers (scripts/build-native.sh) where they can be built: on a Mac.
// Elsewhere there's nothing to build, and no `sh` to ask on Windows. Windows' transcriber
// (native/whisper) is built with the main process instead (electron.vite.config.ts).
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

if (process.platform === 'win32') process.exit(0)
if (process.platform !== 'darwin') {
  console.error("build-native: no swiftc here; narrated recordings won't be transcribed.")
  process.exit(0)
}
const script = join(import.meta.dirname, 'build-native.sh')
const { status } = spawnSync('sh', [script], { stdio: 'inherit' })
process.exit(status ?? 1)
