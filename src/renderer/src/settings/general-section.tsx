import { useState } from 'react'
import { YOUR_COMPUTER } from '../../../shared/platform'
import { shortcutText } from '../../../shared/shortcuts'
import {
  GUI_SOUNDS,
  GUI_TUNES,
  type GuiSound,
  isSoundChoice,
  TUNE_LABELS,
} from '../../../shared/sounds'
import {
  customSize,
  type KeepAwakeMode,
  type SettingsState,
  type ViewportPreset,
  type WhileWorking,
} from '../../../shared/types'
import { Button } from '../components/ui/button'
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control'
import { Switch } from '../components/ui/switch'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Select } from '../lib/field'
import { Play } from '../lib/icons'
import { playGuiSound } from '../lib/sounds'
import { List, ListItem } from '../lib/surface'
import { SettingsGroup } from './settings-group'

const NOTIFY_DONE_LABEL = 'Notify me when an agent finishes'
const NOTIFY_WAITING_LABEL = 'Notify me when an agent is waiting for me'
const SOUND_EFFECTS_LABEL = 'Play sounds'

const SOUND_LABELS: Record<GuiSound, string> = {
  done: 'When an agent finishes',
  waiting: 'When an agent needs input',
  error: 'When an agent hits an error',
}

const KEEP_AWAKE_SEGMENTS: readonly { value: KeepAwakeMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'working', label: 'While agents work' },
  { value: 'always', label: 'Always' },
]

/** The segments say when; this says what it doesn't do. */
const KEEP_AWAKE_DETAIL = `The screen still turns off, and closing the lid still puts ${YOUR_COMPUTER} to sleep.`

const CHAT_POSITIONS = [
  { value: 'floating', label: 'Floating' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
] as const

const WHILE_WORKING_OPTIONS: readonly { value: WhileWorking; label: string }[] = [
  { value: 'queue', label: 'Queue' },
  { value: 'steer', label: 'Steer' },
]

/** Settings → General: app-wide chat layout, message queuing, notifications, sounds, preview sizes, and power behavior. */
export function GeneralSection({ settings }: { settings: SettingsState }) {
  const position = settings.chatSidebar ? settings.chatSidebarSide : 'floating'
  /** The volume while its slider is dragged; saved when it's let go */
  const [dragged, setDragged] = useState<number | null>(null)
  const volume = dragged ?? settings.soundVolume
  const sounding = settings.soundEffects
  /** Plays what's chosen for `sound` at `level`, to hear it before it's needed. */
  const preview = (sound: GuiSound, level = volume) => {
    const choice = settings.soundChoices[sound]
    if (choice !== 'off') playGuiSound(choice, level, { force: true })
  }
  const firstHeard = GUI_SOUNDS.find((sound) => settings.soundChoices[sound] !== 'off') ?? 'done'
  const saveVolume = () => {
    if (dragged === null) return
    gui.setSoundVolume(dragged)
    preview(firstHeard, dragged)
    setDragged(null)
  }

  return (
    <>
      <SettingsGroup heading="Chat">
        <List>
          <ListItem
            heading="Chat position"
            trailing={
              <SegmentedControl
                aria-label="Chat position"
                value={position}
                onValueChange={(next) => {
                  if (!next) return
                  if (next === 'floating') gui.setChatDocked(false)
                  else {
                    gui.setChatSidebarSide(next)
                    gui.setChatDocked(true)
                  }
                }}
              >
                {CHAT_POSITIONS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
          <ListItem
            heading="Sending while the agent works"
            detail={`Queue waits until the agent finishes. Steer adds to the reply under way. ${shortcutText('sendOther')} does the other for one message.`}
            trailing={
              <SegmentedControl
                aria-label="Sending while the agent works"
                value={settings.whileWorking}
                onValueChange={(next) => {
                  if (next) gui.setWhileWorking(next)
                }}
              >
                {WHILE_WORKING_OPTIONS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
        </List>
      </SettingsGroup>

      {/* Both kinds come only while nobody's looking at that agent's chat (waiting-notice.ts). */}
      <SettingsGroup
        heading="Notifications"
        description="Notifications come when you’re not looking at the agent’s chat."
      >
        <List>
          <ListItem
            heading={<label htmlFor="notify-when-done">{NOTIFY_DONE_LABEL}</label>}
            trailing={
              <Switch
                id="notify-when-done"
                aria-label={NOTIFY_DONE_LABEL}
                checked={settings.notifyWhenDone}
                onCheckedChange={(on) => gui.setNotifyWhenDone(on)}
              />
            }
          />
          <ListItem
            heading={<label htmlFor="notify-when-waiting">{NOTIFY_WAITING_LABEL}</label>}
            trailing={
              <Switch
                id="notify-when-waiting"
                aria-label={NOTIFY_WAITING_LABEL}
                checked={settings.notifyWhenWaiting}
                onCheckedChange={(on) => gui.setNotifyWhenWaiting(on)}
              />
            }
          />
          <ListItem
            heading={<label htmlFor="sound-effects">{SOUND_EFFECTS_LABEL}</label>}
            detail="When an agent finishes, asks for input, or hits an error."
            trailing={
              <Switch
                id="sound-effects"
                aria-label={SOUND_EFFECTS_LABEL}
                checked={sounding}
                onCheckedChange={(on) => {
                  gui.setSoundEffects(on)
                  if (on) preview(firstHeard)
                }}
              />
            }
          />
          <ListItem
            heading={
              <label htmlFor="sound-volume" className={cn(!sounding && 'text-muted')}>
                Volume
              </label>
            }
            trailing={
              <div className="flex items-center gap-2">
                <input
                  id="sound-volume"
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  disabled={!sounding}
                  value={Math.round(volume * 100)}
                  onChange={(event) => setDragged(Number(event.currentTarget.value) / 100)}
                  onPointerUp={saveVolume}
                  onKeyUp={saveVolume}
                  onBlur={saveVolume}
                  className="w-36 accent-accent disabled:opacity-50"
                />
                <span className="w-9 text-right text-small text-muted tabular-nums">
                  {Math.round(volume * 100)}%
                </span>
              </div>
            }
          />
          {GUI_SOUNDS.map((sound) => (
            <ListItem
              key={sound}
              heading={
                <label htmlFor={`sound-${sound}`} className={cn(!sounding && 'text-muted')}>
                  {SOUND_LABELS[sound]}
                </label>
              }
              trailing={
                <>
                  <Select
                    id={`sound-${sound}`}
                    disabled={!sounding}
                    value={settings.soundChoices[sound]}
                    onChange={(event) => {
                      const choice = event.currentTarget.value
                      if (!isSoundChoice(choice)) return
                      gui.setSoundChoice(sound, choice)
                      if (choice !== 'off') playGuiSound(choice, volume, { force: true })
                    }}
                  >
                    {GUI_TUNES.map((tune) => (
                      <option key={tune} value={tune}>
                        {TUNE_LABELS[tune]}
                      </option>
                    ))}
                    <option value="off">None</option>
                  </Select>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    icon={Play}
                    aria-label={`Preview: ${SOUND_LABELS[sound]}`}
                    title="Preview"
                    disabled={!sounding || settings.soundChoices[sound] === 'off'}
                    onClick={() => preview(sound)}
                  />
                </>
              }
            />
          ))}
        </List>
      </SettingsGroup>

      {settings.viewportPresets.length > 0 && (
        <SettingsGroup
          heading="Preview sizes"
          description="Sizes you added with Custom Size… in the viewport menu."
        >
          <List>
            {settings.viewportPresets.map((preset) => (
              <ViewportPresetRow key={preset.viewport} preset={preset} />
            ))}
          </List>
        </SettingsGroup>
      )}

      <SettingsGroup heading="Power">
        <List>
          <ListItem
            heading="Keep awake"
            detail={KEEP_AWAKE_DETAIL}
            trailing={
              <SegmentedControl
                aria-label="Keep awake"
                value={settings.keepAwakeMode}
                onValueChange={(next) => {
                  if (next) gui.setKeepAwakeMode(next)
                }}
              >
                {KEEP_AWAKE_SEGMENTS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
        </List>
      </SettingsGroup>
    </>
  )
}

/** A size the user added: its name and size, and Delete, which takes it out of the menu. */
function ViewportPresetRow({ preset }: { preset: ViewportPreset }) {
  const size = customSize(preset.viewport)
  const dimensions = size ? `${size.width} × ${size.height}` : preset.viewport
  const name = preset.name || dimensions
  return (
    <ListItem
      heading={
        <span className="truncate" title={name}>
          {name}
        </span>
      }
      detail={preset.name ? <span className="tabular-nums">{dimensions}</span> : undefined}
      trailing={
        <Button
          variant="ghost"
          bleed="end"
          aria-label={`Delete ${name}`}
          onClick={() => gui.deleteViewportPreset(preset.viewport)}
        >
          Delete
        </Button>
      }
    />
  )
}
