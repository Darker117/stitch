// Per-adventure script console: the scripts' own log() output and errors,
// what each hook did to the story cards (brains show their new thoughts), and
// Stitch's hints when a script sits idle. Kept across sessions (last 120 lines).
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brain, Check, Copy, Eraser, Layers, Lightbulb, ScrollText } from 'lucide-react'
import { Segmented } from '@/components/ui/controls'
import { ease } from '@/lib/motion'
import { toast } from '@/stores/toast'
import { useScriptLog, useScriptLogStore } from '../../engine/scripts/play'
import { HOOK_LABEL } from '../../engine/scripts/runtime'
import type { ScriptLogEntry } from '../../engine/scripts/types'
import { LogLine } from './TestConsole'

type Filter = 'all' | 'changes' | 'issues'

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

const isIssue = (l: ScriptLogEntry): boolean => l.level === 'error' || l.level === 'warn'

function iconFor(l: ScriptLogEntry): React.ReactNode | undefined {
  if (l.kind === 'change') return /’s (?:mind|brain)/.test(l.message) ? <Brain className="size-3.5 text-accent" /> : <Layers className="size-3.5 text-accent" />
  if (l.kind === 'hint') return <Lightbulb className={l.level === 'warn' ? 'size-3.5 text-warning' : 'size-3.5 text-accent-2'} />
  return undefined
}

export function ScriptConsole({ advId }: { advId: string }): React.JSX.Element {
  const log = useScriptLog(advId)
  const [filter, setFilter] = useState<Filter>('all')
  const [copied, setCopied] = useState(false)
  const changes = log.filter((l) => l.kind === 'change')
  const issues = log.filter(isIssue)
  const shown = filter === 'changes' ? changes : filter === 'issues' ? issues : log

  const copy = (): void => {
    const text = shown.map((l) => `${time(l.at)} [${HOOK_LABEL[l.hook]}] ${l.script} ${l.level}: ${l.message}`).join('\n')
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => toast.error('Could not copy the console'))
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="label-caps flex items-center gap-1.5">
          <ScrollText className="size-3.5" /> Script console
        </span>
        {log.length > 0 && (
          <div className="flex items-center gap-3">
            <button onClick={copy} className="flex items-center gap-1 text-[11px] font-medium text-fg-3 hover:text-fg">
              {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />} Copy
            </button>
            <button onClick={() => useScriptLogStore.getState().clear(advId)} className="flex items-center gap-1 text-[11px] font-medium text-fg-3 hover:text-fg">
              <Eraser className="size-3" /> Clear
            </button>
          </div>
        )}
      </div>
      {log.length > 0 && (
        <Segmented
          size="sm"
          value={filter}
          onChange={setFilter}
          items={[
            { value: 'all', label: 'All', count: log.length },
            { value: 'changes', label: 'Changes', count: changes.length },
            { value: 'issues', label: 'Issues', count: issues.length }
          ]}
          className="self-start max-md:w-full max-md:[&>button]:flex-1 max-md:[&>button]:justify-center"
        />
      )}
      {shown.length ? (
        <div className="max-h-[340px] divide-y divide-line overflow-y-auto rounded-xl border border-line bg-black/20">
          <AnimatePresence initial={false}>
            {[...shown].reverse().map((l) => (
              <motion.div key={l.id} initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2, ease }}>
                <LogLine level={l.level} icon={iconFor(l)} tone={l.kind === 'change' ? 'text-fg' : undefined} meta={`${time(l.at)} · ${l.script} · ${HOOK_LABEL[l.hook]}`}>
                  {l.message}
                </LogLine>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      ) : (
        <p className="text-[12px] text-fg-3">
          {log.length ? 'Nothing here.' : 'What scripts log, the errors they hit and the story cards they change show up here as you play.'}
        </p>
      )}
    </div>
  )
}
