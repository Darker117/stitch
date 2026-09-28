// Run a skill tool by hand: arguments as JSON, the permissions it may use for this run, then the result,
// its console output and every `stitch.*` call it made (refused ones marked).
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Ban, Check, FlaskConical, Play, Square, TriangleAlert } from 'lucide-react'
import type { SkillToolDoc } from '@shared/types'
import { useCollection } from '@/stores/db'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { prewarmSkillSandbox, type SandboxLog } from '@/lib/skills-sandbox'
import { runSkillTool, type SkillToolRun } from '@/lib/skills-tools'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Badge } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'

/** Arguments to start from, from a JSON schema: enums pick their first value, numbers their minimum. */
export function exampleArgs(schema: Record<string, unknown>): Record<string, unknown> {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
  const out: Record<string, unknown> = {}
  for (const [k, p] of Object.entries(props)) {
    if (Array.isArray(p.enum) && p.enum.length) out[k] = p.enum[0]
    else if (p.default !== undefined) out[k] = p.default
    else if (p.type === 'number' || p.type === 'integer') out[k] = typeof p.minimum === 'number' ? p.minimum : 1
    else if (p.type === 'boolean') out[k] = false
    else if (p.type === 'array') out[k] = []
    else if (p.type === 'object') out[k] = {}
    else out[k] = ''
  }
  return out
}

export function ToolTester({
  skill,
  tool,
  grants,
  chatContext
}: {
  skill: { id: string; name: string; slug: string; version?: string }
  tool: Pick<SkillToolDoc, 'name' | 'code' | 'timeout' | 'parameters'>
  /** Permissions for this run (the skill's approved ones, or the editor's). */
  grants: string[]
  /** Offer a chat to run in (tools that read "this chat"). */
  chatContext?: boolean
}): React.JSX.Element {
  const [args, setArgs] = useState(() => JSON.stringify(exampleArgs(tool.parameters), null, 2))
  const [chatId, setChatId] = useState('none')
  const [busy, setBusy] = useState(false)
  const [live, setLive] = useState<SandboxLog[]>([])
  const [res, setRes] = useState<SkillToolRun | null>(null)
  const [argError, setArgError] = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  const chats = useCollection('chats')
  const chatOptions = useMemo(() => [{ value: 'none', label: 'Not in a chat' }, ...chats.slice(0, 30).map((c) => ({ value: c.id, label: c.title || 'Untitled chat' }))], [chats])

  const paramsKey = JSON.stringify(tool.parameters)
  useEffect(() => prewarmSkillSandbox(), [])
  useEffect(() => {
    setArgs(JSON.stringify(exampleArgs(JSON.parse(paramsKey) as Record<string, unknown>), null, 2))
    setRes(null)
  }, [tool.name, paramsKey])

  const run = async (): Promise<void> => {
    let parsed: unknown
    try {
      parsed = args.trim() ? JSON.parse(args) : {}
    } catch (err) {
      setArgError(`Arguments aren't valid JSON: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    setArgError(null)
    setBusy(true)
    setLive([])
    setRes(null)
    const ctl = new AbortController()
    abort.current = ctl
    const chat = chats.find((c) => c.id === chatId)
    const r = await runSkillTool({ ...skill, grants }, tool, parsed, { area: chat ? 'chat' : 'test', chatId: chat?.id, projectId: chat?.projectId, llm: chat?.llm }, { onLog: (l) => setLive((x) => [...x, l]), signal: ctl.signal })
    setRes(r)
    setBusy(false)
    abort.current = null
  }

  const logs = res ? res.logs : live
  const value = res?.ok ? (typeof res.value === 'string' ? res.value : JSON.stringify(res.value, null, 2)) : null
  return (
    <div className="rounded-xl border border-line bg-white/[0.02]">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <FlaskConical className="size-3.5 text-fg-3" />
        <span className="flex-1 text-[12px] font-medium text-fg-2">Test {tool.name}</span>
        {chatContext && (
          <div className="w-44 max-md:w-36">
            <Select value={chatId} onChange={setChatId} options={chatOptions} />
          </div>
        )}
      </div>
      <div className="grid gap-3 p-3 md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2">
          <span className="label-caps">Arguments</span>
          <Textarea value={args} onChange={(e) => setArgs(e.target.value)} minRows={4} spellCheck={false} className="font-mono text-[11.5px]" />
          {argError && <div className="text-[11.5px] text-danger">{argError}</div>}
          <div className="flex gap-2">
            <Button size="sm" variant="primary" icon={<Play className="size-3.5" />} loading={busy} onClick={() => void run()} className="max-md:h-10 max-md:flex-1">
              Run
            </Button>
            {busy && (
              <Button size="sm" variant="ghost" icon={<Square className="size-3" />} onClick={() => abort.current?.abort()} className="max-md:h-10">
                Stop
              </Button>
            )}
          </div>
          <div className="text-[11px] leading-snug text-fg-3">
            Runs with {grants.length ? grants.join(', ') : 'no permissions'} — anything else it tries is blocked.
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <span className="label-caps">Result</span>
          <AnimatePresence mode="wait" initial={false}>
            {res ? (
              <motion.div key="res" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="flex min-w-0 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                  {res.ok ? (
                    <Badge tone="success">
                      <Check className="size-3" /> Done
                    </Badge>
                  ) : (
                    <Badge tone="danger">
                      <TriangleAlert className="size-3" /> {res.timedOut ? 'Timed out' : 'Failed'}
                    </Badge>
                  )}
                  <span className="text-fg-3 tabular-nums">{res.ms} ms</span>
                  {res.line && <span className="text-fg-3">line {res.line}</span>}
                </div>
                {res.error && <div className="rounded-lg border border-danger/25 bg-danger/10 px-2.5 py-2 text-[11.5px] leading-snug break-words text-danger">{res.error}</div>}
                {value !== null && <pre className="selectable max-h-60 overflow-auto rounded-lg bg-black/25 p-2.5 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-fg-2">{value}</pre>}
              </motion.div>
            ) : (
              <motion.div key="idle" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-[11.5px] text-fg-3">
                {busy ? 'Running…' : 'Run the tool to see what it returns.'}
              </motion.div>
            )}
          </AnimatePresence>
          {(res?.calls.length ?? 0) > 0 && (
            <div className="space-y-1">
              {res!.calls.map((c, i) => (
                <div key={i} className={cn('flex items-center gap-2 rounded-md px-2 py-1 font-mono text-[10.5px]', c.denied ? 'bg-danger/10 text-danger' : c.ok ? 'bg-white/[0.04] text-fg-2' : 'bg-warning/10 text-warning')}>
                  {c.denied ? <Ban className="size-3 shrink-0" /> : c.ok ? <Check className="size-3 shrink-0" /> : <TriangleAlert className="size-3 shrink-0" />}
                  <span className="shrink-0">stitch.{c.method}</span>
                  <span className="min-w-0 flex-1 truncate">{c.denied ? 'blocked' : c.error ?? ''}</span>
                  <span className="shrink-0 text-fg-3 tabular-nums">{c.ms} ms</span>
                </div>
              ))}
            </div>
          )}
          {logs.length > 0 && (
            <div className="max-h-36 overflow-auto rounded-lg bg-black/20 p-2 font-mono text-[10.5px] leading-relaxed">
              {logs.map((l, i) => (
                <div key={i} className={cn('break-words whitespace-pre-wrap', l.level === 'error' ? 'text-danger' : l.level === 'warn' ? 'text-warning' : 'text-fg-3')}>
                  {l.message}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
