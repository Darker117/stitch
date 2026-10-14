// The mode (Light classic / Dark classic), backgrounds (sunset, Wallpaper Engine, custom, see-through to the desktop)
// and accent colours.
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Droplet, Film, ImageIcon, Layers, Monitor, Moon, Paintbrush, Palette, Sparkles, Sun, SunMoon, Upload, Wand2 } from 'lucide-react'
import type { BackgroundSettings, ThemeSettings } from '@shared/types'
import { SUNSET, SUNSET_STOPS, THEME_MODES, themeModeOf, themeModePatch, tintFrom, tuneAccent, type ThemeMode } from '@shared/theme'
import { errorText, invoke } from '@/lib/api'
import { accentsForBackground, blurFor, buttonOpacityFor, glassFor } from '@/lib/theme'
import { desktopWallpaper, useBackdrop } from '@/lib/backdrop'
import { isPhone } from '@/lib/platform'
import { rise, stagger } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Segmented, SliderField, SwitchRow } from '@/components/ui/controls'
import { SectionTitle, Spinner } from '@/components/ui/misc'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { WallpaperPicker } from './wallpaper/WallpaperPicker'

type Source = 'sunset' | 'wallpaper' | 'custom' | 'plain' | 'desktop'

/** Phone: segmented controls stretch to the full width with equal segments. */
const segFull = 'max-md:flex max-md:w-full max-md:[&>button]:h-9 max-md:[&>button]:min-w-0 max-md:[&>button]:flex-1 max-md:[&>button]:justify-center max-md:[&>button]:px-1.5'
/** Phone: the background sources sit in a two-column grid (the highlight still glides between them). */
const segGrid = 'max-md:grid max-md:w-full max-md:grid-cols-2 max-md:[&>button]:h-9 max-md:[&>button]:justify-center max-md:[&>button]:px-2 max-md:[&>button]:whitespace-nowrap'

function sourceOf(bg: BackgroundSettings): Source {
  if (bg.type === 'gradient') return 'sunset'
  if (bg.type === 'none') return 'plain'
  if (bg.type === 'desktop') return 'desktop'
  return bg.wallpaperId ? 'wallpaper' : 'custom'
}

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }): React.JSX.Element {
  return (
    <label className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.03] p-2.5 max-md:min-w-0">
      <span className="relative size-9 overflow-hidden rounded-lg ring-1 ring-white/15" style={{ background: value }}>
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)} className="absolute inset-0 size-full cursor-pointer opacity-0" />
      </span>
      <div>
        <div className="label-caps">{label}</div>
        <div className="font-mono text-[12px] text-fg-2 uppercase">{value}</div>
      </div>
    </label>
  )
}

export function AppearanceSettings(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const theme = settings.theme
  const bg = theme.background
  const [source, setSource] = useState<Source>(sourceOf(bg))
  const [busy, setBusy] = useState(false)
  const [applying, setApplying] = useState<string>()

  const setTheme = (patch: Partial<ThemeSettings>): Promise<unknown> => update({ theme: patch })

  /** Apply a background and (in auto mode) recolour from it. */
  const applyBackground = async (next: BackgroundSettings, preview?: string, scheme?: string): Promise<void> => {
    setBusy(true)
    try {
      const patch: Partial<ThemeSettings> = { background: next }
      if (theme.accentMode === 'auto') {
        if (next.type === 'gradient' || next.type === 'none') Object.assign(patch, SUNSET)
        else {
          const picked = await accentsForBackground(next, preview, scheme)
          if (picked) Object.assign(patch, picked)
        }
      }
      await setTheme(patch)
    } catch (err) {
      toast.error('Could not apply background', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const supported = useBackdrop((s) => s.supported)
  /** See-through to the desktop: Windows 11's material behind Stitch; accents (in auto mode) from the desktop wallpaper. */
  const applyDesktop = async (material: 'acrylic' | 'mica'): Promise<void> => {
    const wallpaper = await desktopWallpaper()
    const fresh = bg.type !== 'desktop'
    if (fresh) await setTheme({ glass: -1, glassBlur: -1 }) // -1 = automatic
    await applyBackground({ type: 'desktop', material, preview: wallpaper, dim: fresh ? 0.06 : bg.dim, blur: 0 }, wallpaper)
  }

  /** Wallpaper Engine item → background. Scenes are read (and cached) first, which can take a moment. */
  const applyWallpaper = async (id: string): Promise<void> => {
    if (applying) return
    setApplying(id)
    try {
      const r = await invoke('wallpaper:apply', id)
      // Coming from the built-in gradient: start light so the wallpaper shines through.
      const fresh = !bg.wallpaperId
      if (fresh) await setTheme({ glass: -1, glassBlur: -1 }) // -1 = automatic
      await applyBackground({ ...r.background, dim: fresh ? r.background.dim : bg.dim, blur: bg.blur, audio: bg.audio }, r.background.preview, r.schemeColor)
    } catch (err) {
      toast.error('Could not apply wallpaper', errorText(err))
    } finally {
      setApplying(undefined)
    }
  }

  const mode = themeModeOf(theme)
  const applyMode = async (m: ThemeMode): Promise<void> => {
    setSource(m === 'light-classic' ? 'sunset' : 'plain')
    await setTheme(themeModePatch(m, theme.accentMode) as Partial<ThemeSettings>)
  }

  return (
    <div className="space-y-8">
      <div>
        <SectionTitle icon={<SunMoon />}>Mode</SectionTitle>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Segmented
            className={segFull}
            value={(mode ?? '') as ThemeMode}
            onChange={(m) => void applyMode(m)}
            items={[
              { value: 'light-classic', label: THEME_MODES['light-classic'].label, icon: <Sun /> },
              { value: 'dark-classic', label: THEME_MODES['dark-classic'].label, icon: <Moon /> }
            ]}
          />
          <p className="text-[12px] text-fg-3 max-md:w-full">
            {mode === 'light-classic' ? 'The Sunset glow behind airy glass.' : mode === 'dark-classic' ? 'A plain dusk background behind denser glass.' : 'Your own background is on — pick a mode to go back to a classic look.'}
          </p>
        </div>
      </div>

      <div>
        <SectionTitle icon={<ImageIcon />} action={busy && <Spinner className="size-4 text-fg-3" />}>
          Background
        </SectionTitle>
        <div className="mt-4">
          <Segmented
            className={segGrid}
            value={source}
            onChange={(s) => {
              setSource(s)
              if (s === 'sunset') void applyBackground({ type: 'gradient', dim: 0.35, blur: 0 })
              if (s === 'plain') void applyBackground({ type: 'none', dim: 0, blur: 0 })
              if (s === 'desktop' && bg.type !== 'desktop') void applyDesktop('acrylic')
            }}
            items={[
              { value: 'sunset', label: 'Sunset', icon: <Sparkles /> },
              { value: 'wallpaper', label: 'Wallpaper Engine', icon: <Film /> },
              { value: 'custom', label: 'Custom', icon: <Upload /> },
              { value: 'plain', label: 'Plain', icon: <Paintbrush /> },
              { value: 'desktop', label: 'Desktop', icon: <Monitor /> }
            ]}
          />
        </div>
        <AnimatePresence mode="wait">
          <motion.div key={source} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }} className="mt-4">
            {source === 'sunset' && (
              <div className="flex h-24 overflow-hidden rounded-2xl ring-1 ring-line max-md:h-16">
                {SUNSET_STOPS.map((c) => (
                  <div key={c} className="flex-1" style={{ background: c }} />
                ))}
              </div>
            )}
            {source === 'wallpaper' && (
              <WallpaperPicker current={bg.wallpaperId} applying={applying} onApply={(id) => void applyWallpaper(id)} />
            )}
            {source === 'desktop' && (
              <div className="space-y-3">
                <p className="text-[12px] leading-relaxed text-fg-2">
                  {isPhone
                    ? 'See-through shows on the PC. Here, its desktop wallpaper stands in, frosted.'
                    : supported === false
                      ? 'See-through needs Windows 11 (version 22H2 or newer). Until then your desktop wallpaper stands in, frosted.'
                      : 'Stitch turns see-through: your desktop shows through it, frosted by Windows. Accents follow your wallpaper.'}
                </p>
                <Segmented
                  className={segFull}
                  value={bg.material === 'mica' ? 'mica' : 'acrylic'}
                  onChange={(m) => void applyDesktop(m)}
                  items={[
                    { value: 'acrylic', label: 'Frosted', icon: <Layers /> },
                    { value: 'mica', label: 'Tinted', icon: <Droplet /> }
                  ]}
                />
                <p className="text-[11.5px] leading-relaxed text-fg-3">
                  {bg.material === 'mica'
                    ? 'Tinted: only your wallpaper’s colours, softly — calm, and it never shows other windows.'
                    : 'Frosted: whatever is behind Stitch — your wallpaper or other windows — blurred like frosted glass.'}{' '}
                  While Stitch isn’t the active window Windows pauses the frost, and your wallpaper stands in.
                </p>
              </div>
            )}
            {source === 'custom' && (
              <div className="flex items-center gap-3 max-md:flex-col max-md:items-stretch max-md:gap-2">
                <Button
                  className="max-md:w-full"
                  icon={<Upload className="size-3.5" />}
                  onClick={async () => {
                    const r = await invoke('wallpaper:pickCustom')
                    if (r) await applyBackground(r.background)
                  }}
                >
                  Choose image or video
                </Button>
                {bg.path && !bg.wallpaperId && <span className="truncate text-[12px] text-fg-3 max-md:text-center">{bg.path}</span>}
              </div>
            )}
          </motion.div>
        </AnimatePresence>
        {source === 'wallpaper' && !isPhone && (
          <div className="mt-4">
            <SwitchRow
              label="React to what's playing"
              help="Audio-reactive wallpapers follow this PC's sound. It's analysed on the spot, never recorded or sent anywhere."
              checked={bg.audio !== false}
              onChange={(v) => void setTheme({ background: { ...bg, audio: v } })}
            />
          </div>
        )}
        <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-5 max-md:grid-cols-1 max-md:gap-y-6">
          {bg.type !== 'none' && (
            <>
              <SliderField label="Dim" help="Darkens the background itself." value={Math.round(bg.dim * 100)} min={0} max={90} format={(v) => `${v}%`} defaultValue={bg.type === 'gradient' ? 35 : bg.type === 'desktop' ? 6 : 18} onChange={(v) => void setTheme({ background: { ...bg, dim: v / 100 } })} />
              {bg.type !== 'desktop' && <SliderField label="Background blur" help="Softens the whole background." value={bg.blur} min={0} max={40} format={(v) => `${v}px`} defaultValue={0} onChange={(v) => void setTheme({ background: { ...bg, blur: v } })} />}
              <SliderField
                label="Glass opacity"
                help="Lower lets the background show through Stitch's panels."
                value={Math.round(glassFor(theme) * 100)}
                min={20}
                max={95}
                format={(v) => `${v}%`}
                defaultValue={Math.round(glassFor({ ...theme, glass: -1 }) * 100)}
                onChange={(v) => void setTheme({ glass: v / 100 })}
              />
              {bg.type !== 'desktop' && (
                <SliderField
                  label="Frost"
                  help="How much the glass diffuses what's behind it."
                  value={blurFor(theme)}
                  min={0}
                  max={40}
                  format={(v) => `${v}px`}
                  defaultValue={blurFor({ ...theme, glassBlur: -1 })}
                  onChange={(v) => void setTheme({ glassBlur: v })}
                />
              )}
            </>
          )}
          <SliderField
            label="Button opacity"
            help="Lower turns buttons and controls into frosted glass."
            value={Math.round(buttonOpacityFor(theme) * 100)}
            min={20}
            max={100}
            format={(v) => `${v}%`}
            defaultValue={100}
            onChange={(v) => void setTheme({ buttonOpacity: v / 100 })}
          />
        </div>
      </div>

      <div>
        <SectionTitle icon={<Palette />}>Accent colour</SectionTitle>
        <div className="mt-4 flex items-center gap-3">
          <Segmented
            className={segFull}
            value={theme.accentMode}
            onChange={async (m) => {
              await setTheme({ accentMode: m })
              if (m === 'auto') await applyBackground(bg, undefined, undefined)
            }}
            items={[
              { value: 'auto', label: 'From background', icon: <Wand2 /> },
              { value: 'manual', label: 'Choose my own', icon: <Paintbrush /> }
            ]}
          />
        </div>
        <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="mt-4 grid grid-cols-3 gap-3 max-md:grid-cols-2 max-md:gap-2.5">
          <motion.div variants={rise}>
            <ColorField label="Primary" value={theme.accent} onChange={(v) => void setTheme({ accentMode: 'manual', accent: v })} />
          </motion.div>
          <motion.div variants={rise}>
            <ColorField label="Secondary" value={theme.accent2} onChange={(v) => void setTheme({ accentMode: 'manual', accent2: v })} />
          </motion.div>
          <motion.div variants={rise} className="flex items-center gap-3 rounded-xl border border-line p-2.5 max-md:col-span-2">
            <div className="h-9 flex-1 rounded-lg bg-grad" />
            <Button size="sm" variant="primary">
              Preview
            </Button>
          </motion.div>
        </motion.div>
        <div className="mt-4">
          <div className="label-caps mb-2">Sunset swatches</div>
          <div className="flex flex-wrap gap-2 max-md:gap-2.5">
            {SUNSET_STOPS.slice(0, 9).map((c) => (
              <button
                key={c}
                onClick={() => void setTheme({ accentMode: 'manual', accent: tuneAccent(c), tint: tintFrom(c) })}
                className="size-8 rounded-full ring-2 ring-transparent transition hover:scale-110 hover:ring-white/30 max-md:size-9"
                style={{ background: c }}
                title={c}
              />
            ))}
            <button onClick={() => void setTheme({ accentMode: 'manual', ...SUNSET })} className="h-8 rounded-full border border-line px-3 text-[11.5px] font-medium text-fg-2 hover:text-fg max-md:h-9">
              Reset to sunset
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
