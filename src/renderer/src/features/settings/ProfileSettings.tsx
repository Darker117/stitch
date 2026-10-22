// Settings → General → Your profile: the player's name, personality and avatar
// (uploaded or generated). Stories use it as the default player.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ImagePlus, Trash2, WandSparkles } from 'lucide-react'
import { create } from 'zustand'
import { isFlowCanceled, withFlow } from '@/lib/flows'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { promptFormat } from '@/lib/prompt-format'
import { errorText, fileUrl, streamLlm } from '@/lib/api'
import { sceneImageRequest, withChoice } from '@/lib/characters'
import { chosenRecipe, imageChoice } from '@/lib/image-settings'
import { ImageUseButton } from '@/components/image-settings'
import { ease, spring } from '@/lib/motion'
import { pickAndImport } from '@/components/media'
import { Button } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Avatar, Field, ProgressRing, SectionTitle, Surface } from '@/components/ui/misc'
import { Popover } from '@/components/ui/overlay'
import { db, useDoc } from '@/stores/db'
import { SwitchRow } from '@/components/ui/controls'
import { PROFILE_CHARACTER_ID } from '@shared/profile'
import { useNavigate } from 'react-router'
import { useGen, waitForJob } from '@/stores/gen'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { useAssetNsfw } from '@/components/nsfw'

/** The avatar job outlives the settings page, so its state lives here. */
const useAvatarJob = create<{ jobId?: string; running: boolean }>(() => ({ running: false }))

async function describeLook(name: string, personality: string, model?: LlmChoice): Promise<string> {
  const llm = model ?? defaultLlm()
  const fallback = `${name || 'an adventurer'}, ${personality || 'friendly and curious'}`
  if (!llm) return fallback
  try {
    const res = await streamLlm({
      ...llm,
      system: 'You write short visual descriptions for portrait avatars. Reply with one line: appearance, clothing, expression and mood. No names, no preamble.',
      messages: [{ role: 'user', content: `Name: ${name || 'unknown'}\nPersonality: ${personality || 'unspecified'}` }],
      maxTokens: 120,
      temperature: 0.8
    }).done
    return res.text.trim().split('\n')[0] || fallback
  } catch {
    return fallback
  }
}

async function generateAvatar(look: string, name: string, personality: string): Promise<void> {
  if (useAvatarJob.getState().running) return
  useAvatarJob.setState({ running: true, jobId: undefined })
  try {
    // An automation (lib/flows.ts): the look's words pick the image family, and the text and image models
    // are placed where they fit.
    const intent = look.trim() || personality
    let described = look.trim()
    // The model chosen for avatars (Settings → Images) with its settings, else the plan picks one.
    const choice = imageChoice('avatar')
    const mine = chosenRecipe('avatar')
    const chosenModel = typeof choice.params?.model === 'string' ? choice.params.model : undefined
    const done = await withFlow({ kind: 'profile-avatar', label: 'Profile avatar', prompt: intent, needs: { ...(look.trim() ? {} : { text: { purpose: 'creative' as const, context: 1024 } }), image: { intent, ...(mine ? { recipeId: mine.id, model: chosenModel } : {}) } } }, async (run) => {
      const subject = look.trim() || (await run.step('text', () => describeLook(name, personality, run.llm)))
      described = subject
      // The plan's pick when it reads a sentence like this one (natural language or Anima), else Automatic.
      const pick = mine ? { recipeId: mine.id, model: chosenModel } : run.image && ['natural', 'anima'].includes(promptFormat(run.image.recipeId, run.image.model).format) ? run.image : undefined
      const req = await withChoice(sceneImageRequest({ prompt: `Portrait avatar of ${subject}. Head and shoulders, centred, looking at the camera, soft cinematic light, clean simple background.`, characters: [], aspect: '1:1', recipeId: pick?.recipeId, extraParams: pick?.model ? { model: pick.model } : undefined }), choice)
      req.label = 'Profile avatar'
      const [job] = await useGen.getState().submit(run.pin(req))
      useAvatarJob.setState({ jobId: job.id })
      return run.step('images', () => waitForJob(job.id))
    })
    if (done.status !== 'done' || !done.outputs?.[0]) throw new Error(done.error ?? 'The image model returned nothing')
    // The look it was painted from becomes your appearance for stories, unless you wrote one yourself.
    const had = useSettings.getState().settings?.persona?.appearance?.trim()
    await useSettings.getState().update({ persona: { avatarAssetId: done.outputs[0], ...(!had && described ? { appearance: described } : {}) } })
    toast.success('New avatar ready')
  } catch (err) {
    if (!isFlowCanceled(err)) toast.error('Couldn’t generate an avatar', errorText(err))
  } finally {
    useAvatarJob.setState({ running: false, jobId: undefined })
  }
}

function GeneratePopover({ name, personality }: { name: string; personality: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [look, setLook] = useState('')
  const online = useGen((s) => s.comfy.some((c) => c.online))
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button size="sm" variant="secondary" className="max-md:h-9 max-md:px-3.5" icon={<WandSparkles className="size-3.5" />}>
          Generate
        </Button>
      }
    >
      <div className="w-[300px] max-w-full space-y-3 p-1">
        <Field label="How should your avatar look?" help={personality ? 'Leave empty to imagine it from your personality.' : undefined}>
          <Textarea value={look} onChange={(e) => setLook(e.target.value)} minRows={3} maxRows={6} placeholder="e.g. silver-haired ranger, green cloak, warm smile" autoFocus />
        </Field>
        {!online && <p className="text-[12px] text-warning">ComfyUI isn’t running — start it to generate images.</p>}
        <div className="flex justify-end">
          <Button
            variant="primary"
            size="sm"
            disabled={!online}
            icon={<WandSparkles className="size-3.5" />}
            onClick={() => {
              setOpen(false)
              void generateAvatar(look, name, personality)
            }}
          >
            Generate avatar
          </Button>
        </div>
      </div>
    </Popover>
  )
}

export function ProfileSettings(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const [name, setName] = useState(settings.userName)
  const [personality, setPersonality] = useState(settings.persona?.personality ?? '')
  const [appearance, setAppearance] = useState(settings.persona?.appearance ?? '')
  useEffect(() => setName(settings.userName), [settings.userName])
  useEffect(() => setPersonality(settings.persona?.personality ?? ''), [settings.persona?.personality])
  useEffect(() => setAppearance(settings.persona?.appearance ?? ''), [settings.persona?.appearance])
  const avatar = useDoc('assets', settings.persona?.avatarAssetId)
  const meChar = useDoc('characters', PROFILE_CHARACTER_ID)
  const navigate = useNavigate()
  const avatarNsfw = useAssetNsfw(avatar)
  const { running, jobId } = useAvatarJob()
  const job = useGen((s) => (jobId ? s.jobs[jobId] : undefined))
  const progress = job?.progress ? job.progress.value / Math.max(1, job.progress.max) : undefined

  const upload = async (): Promise<void> => {
    const [asset] = await pickAndImport('image', false, { name: 'Profile avatar' })
    if (asset) await update({ persona: { avatarAssetId: asset.id } })
  }

  return (
    <div className="space-y-4">
      <SectionTitle>Your profile</SectionTitle>
      <Surface className="relative overflow-hidden p-5 max-md:p-4">
        <div className="pointer-events-none absolute -top-24 -left-16 size-64 rounded-full bg-grad opacity-[0.12] blur-3xl" />
        <div className="relative flex gap-6 max-md:flex-col max-md:gap-5">
          <div className="flex w-[132px] shrink-0 flex-col items-center gap-3 max-md:w-full">
            <div className="relative">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div key={avatar?.id ?? 'none'} initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.95 }} transition={spring}>
                  <Avatar src={avatar ? fileUrl(avatar.path) : undefined} name={name || 'Storyteller'} size={112} className="text-[34px] ring-2 ring-[color-mix(in_oklab,var(--accent)_45%,transparent)]" blur={avatarNsfw.blur} />
                </motion.div>
              </AnimatePresence>
              <AnimatePresence>
                {running && (
                  <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="absolute inset-0 grid place-items-center rounded-full bg-black/55 backdrop-blur-sm">
                    <ProgressRing value={progress} size={40} />
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
            <div className="flex flex-wrap justify-center gap-1.5">
              <Button size="sm" variant="secondary" className="max-md:h-9 max-md:px-3.5" icon={<ImagePlus className="size-3.5" />} onClick={() => void upload()}>
                Upload
              </Button>
              <GeneratePopover name={name} personality={personality} />
              <ImageUseButton use="avatar" title="Avatar model & settings" icon />
            </div>
            {avatar && !running && (
              <button onClick={() => void update({ persona: { avatarAssetId: '' } })} className="flex items-center gap-1 text-[11.5px] text-fg-3 transition hover:text-danger max-md:h-8">
                <Trash2 className="size-3" /> Remove photo
              </button>
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-4">
            <Field label="Name" help="Shown in the sidebar and used as your player name in stories.">
              <Input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => void update({ userName: name.trim() || 'Storyteller' })} placeholder="Storyteller" />
            </Field>
            <Field label="Personality" help="Who you are when you play — temperament, background, how you talk. Stories use it for your player character.">
              <Textarea
                value={personality}
                onChange={(e) => setPersonality(e.target.value)}
                onBlur={() => void update({ persona: { personality: personality.trim() } })}
                minRows={4}
                maxRows={10}
                placeholder="A dry-witted cartographer who trusts maps more than people, quick to joke and slow to anger…"
              />
            </Field>
            <Field
              label="Appearance"
              help={
                avatar
                  ? 'How you look, in words. Story pictures and clips use your avatar as your reference; this helps models that can’t take a picture, and the story itself.'
                  : 'How you look, in words — stories describe you with it. Add an avatar and story pictures and clips show you from it.'
              }
            >
              <Textarea
                value={appearance}
                onChange={(e) => setAppearance(e.target.value)}
                onBlur={() => void update({ persona: { appearance: appearance.trim() } })}
                minRows={2}
                maxRows={6}
                placeholder="Tall, freckled, auburn hair in a loose braid, green eyes, weathered leather coat…"
              />
            </Field>
          </div>
        </div>
        <div className="mt-5 border-t border-line pt-4">
          <SwitchRow
            label="You as a character"
            help={
              <>
                You’re in every character picker — Generate, the Director, a story’s cast — and can have a reference sheet and a voice like your characters. Its name, personality, look and portrait stay the same as this profile.
                {meChar && (
                  <button type="button" onClick={() => navigate(`/characters/${PROFILE_CHARACTER_ID}`)} className="ml-1.5 font-semibold text-accent hover:underline">
                    Open my character
                  </button>
                )}
              </>
            }
            checked={settings.persona?.asCharacter !== false && !!meChar}
            onChange={(on) => {
              if (on) void update({ persona: { asCharacter: true } })
              // Off: it goes to the Trash (with its sheet and voice), so switching it on brings it back.
              else void db.remove('characters', PROFILE_CHARACTER_ID)
            }}
          />
        </div>
      </Surface>
    </div>
  )
}
