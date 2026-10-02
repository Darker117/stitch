// Sounds: short samples — effects, loops and one-shots (Stable Audio). A description, then Type (One-Shot / Loop),
// BPM (Auto or a tempo) and Key (Any or a key).
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Dices, X } from 'lucide-react'
import { ease } from '@/lib/motion'
import { Textarea } from '@/components/ui/input'
import { Select } from '@/components/ui/overlay'
import { useCreateDraft } from './draft'
import { Card, Choice, OptionRow, ToolButton, Well } from './parts'
import { BpmField } from './MoreOptions'
import { KEYS, SOUND_IDEAS } from '../engine/styles'
import { offeredCaps, resolveModel, useMusicRecipes } from '../engine/models'

const INTRO_KEY = 'stitch.music.soundsIntro'

function introHidden(): boolean {
  try {
    return localStorage.getItem(INTRO_KEY) === '0'
  } catch {
    return false
  }
}

export function SoundsForm({ flash }: { flash?: number }): React.JSX.Element {
  const draft = useCreateDraft((s) => s.draft)
  const set = useCreateDraft((s) => s.set)
  const recipes = useMusicRecipes()
  const [intro, setIntro] = useState(() => !introHidden())
  const [open, setOpen] = useState(true)
  const [adv, setAdv] = useState(true)
  const [idea, setIdea] = useState(() => SOUND_IDEAS[Math.floor(Math.random() * SOUND_IDEAS.length)])
  const sound = draft.sound ?? { type: 'one-shot' as const }
  const caps = draft.model === 'auto' ? offeredCaps('auto', recipes) : resolveModel(draft, recipes).model.caps
  const setSound = (patch: Partial<typeof sound>): void => set({ sound: { ...sound, ...patch } })
  return (
    <div className="space-y-3">
      <AnimatePresence initial={false}>
        {intro && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="flex items-start gap-3 px-1 pt-1">
              <p className="flex-1 text-[12.5px] leading-relaxed text-fg-2">Create short samples — effects, loops, and one-shots. Ready to drop into anything.</p>
              <button
                aria-label="Hide"
                onClick={() => {
                  setIntro(false)
                  try {
                    localStorage.setItem(INTRO_KEY, '0')
                  } catch {
                    /* fine */
                  }
                }}
                className="clay-ghost grid size-7 shrink-0 place-items-center rounded-lg text-fg-3 hover:text-fg"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <Card
        title="Sound"
        open={open}
        onOpen={setOpen}
        flash={flash}
        actions={
          <ToolButton
            label="Give me an idea"
            onClick={() => {
              set({ description: idea })
              setIdea(SOUND_IDEAS[Math.floor(Math.random() * SOUND_IDEAS.length)])
            }}
          >
            <Dices />
          </ToolButton>
        }
      >
        <Well>
          <Textarea bare value={draft.description ?? ''} onChange={(e) => set({ description: e.target.value })} minRows={4} maxRows={10} placeholder="Describe the sound you want" className="text-[13px] leading-relaxed" />
        </Well>
      </Card>
      <Card title="Advanced Options" open={adv} onOpen={setAdv}>
        <div className="space-y-2">
          <OptionRow label="Type" info="One-shot: a single hit or effect. Loop: seamless bars that repeat.">
            <Choice value={sound.type} onChange={(v) => setSound({ type: v ?? 'one-shot' })} options={[{ value: 'one-shot', label: 'One-Shot' }, { value: 'loop', label: 'Loop' }]} />
          </OptionRow>
          <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
            <OptionRow label="BPM" info="Tempo for loops (a loop is 8 bars). Auto lets the model decide." disabled={!caps.bpm} reason="This model can’t set the tempo.">
              <BpmField value={sound.bpm} onChange={(bpm) => setSound({ bpm })} />
            </OptionRow>
            <OptionRow label="Key" info="Musical key for tonal sounds." disabled={!caps.key} reason="This model can’t set the key.">
              <Select size="sm" className="w-[112px]" align="end" value={sound.key ?? 'any'} onChange={(v) => setSound({ key: v === 'any' ? undefined : v })} options={[{ value: 'any', label: 'Any' }, ...KEYS.map((k) => ({ value: k, label: k }))]} />
            </OptionRow>
          </div>
        </div>
      </Card>
    </div>
  )
}
