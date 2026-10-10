// The app tool catalogue: every tool from `tools/*`, run with a uniform guard (destructive tools confirm first,
// renders ask first where the chat says so, errors become results), plus the relay that runs harness calls
// (main's MCP server → `agent:toolCall`) in the desktop window.
import type { AppToolCallRequest, AppToolGroup, AppToolResult, AppToolSpec } from '@shared/agents'
import type { LlmTool } from '@shared/ipc'
import { errorText, invoke, on } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { db, loadCollection } from '@/stores/db'
import { defaultLlm } from '@/lib/llm'
import type { AppTool, AppToolContext } from './types'
import { approvalModeOf } from '@shared/approvals'
import { confirmed, fail } from './helpers'
import * as agentsMod from './tools/agents'
import * as subagentsMod from './tools/subagents'
import * as workflowsMod from './tools/workflows'
import * as appMod from './tools/app'
import * as charactersMod from './tools/characters'
import * as chatsMod from './tools/chats'
import * as chubMod from './tools/chub'
import * as guideMod from './tools/guide'
import * as imagesMod from './tools/images'
import * as modelsMod from './tools/models'
import * as stylesMod from './tools/styles'
import * as backupsMod from './tools/backups'
import * as comfyMod from './tools/comfy'
import * as jobsMod from './tools/jobs'
import * as libraryMod from './tools/library'
import * as musicMod from './tools/music'
import * as musicMoreMod from './tools/music-more'
import * as recipesMod from './tools/recipes'
import * as settingsMod from './tools/settings'
import * as storiesMod from './tools/stories'
import * as storyMoreMod from './tools/story-more'
import * as studioMod from './tools/studio'
import * as directorMod from './tools/director'
import * as systemMod from './tools/system'
import * as uiMod from './tools/ui'
import * as videoMod from './tools/video'
import * as voicesMod from './tools/voices'
import { ensureRestorePoint } from './effects'

/** A tools module: its tools, and optionally system-prompt lines on using them well (`guide`). */
interface ToolModule {
  tools: AppTool[]
  guide?: (ctx: { groups: 'all' | AppToolGroup[]; vision: boolean; voice: boolean }) => string
}

const MODULES: ToolModule[] = [
  appMod,
  guideMod,
  uiMod,
  chatsMod,
  settingsMod,
  systemMod,
  libraryMod,
  jobsMod,
  imagesMod,
  modelsMod,
  stylesMod,
  backupsMod,
  comfyMod,
  recipesMod,
  videoMod,
  studioMod,
  directorMod,
  storiesMod,
  storyMoreMod,
  chubMod,
  charactersMod,
  musicMod,
  musicMoreMod,
  voicesMod,
  agentsMod,
  subagentsMod,
  workflowsMod
]
const ALL: AppTool[] = MODULES.flatMap((m) => m.tools)
guideMod.setGuideCatalogue(() => ALL.map((t) => t.spec))

const byName = new Map<string, AppTool>()
for (const t of ALL) {
  if (byName.has(t.spec.name)) console.warn(`[agent] duplicate app tool ${t.spec.name}`)
  byName.set(t.spec.name, t)
}

const CONFIRM_PARAM = { type: 'boolean', description: 'Set only after the user has clearly said yes to exactly this.' }
const ASK_PARAM = { type: 'boolean', description: 'Set only after the user has agreed to this render (this chat asks before generating).' }

/** The spec as models see it: destructive tools get `confirm`. */
function published(spec: AppToolSpec): AppToolSpec {
  if (!spec.destructive) return spec
  const p = spec.parameters as { properties?: Record<string, unknown> }
  return { ...spec, parameters: { ...spec.parameters, properties: { ...(p.properties ?? {}), confirm: CONFIRM_PARAM } } }
}

export function appTool(name: string): AppTool | undefined {
  return byName.get(name)
}

export function isAppTool(name: string): boolean {
  return byName.has(name)
}

/** Every tool's spec (as published), optionally only some groups / without vision tools. */
export function appToolSpecs(opts: { groups?: 'all' | 'none' | AppToolGroup[]; vision?: boolean } = {}): AppToolSpec[] {
  const groups = opts.groups ?? 'all'
  if (groups === 'none') return []
  return ALL.filter((t) => (groups === 'all' || groups.includes(t.spec.group)) && (opts.vision !== false || !t.spec.vision)).map((t) => published(t.spec))
}

/** System-prompt lines from each module whose tools are offered. */
export function appToolGuide(opts: { groups?: 'all' | 'none' | AppToolGroup[]; vision?: boolean; voice?: boolean } = {}): string {
  const groups = opts.groups ?? 'all'
  if (groups === 'none') return ''
  return MODULES.filter((m) => m.guide && m.tools.some((t) => groups === 'all' || groups.includes(t.spec.group)))
    .map((m) => m.guide?.({ groups, vision: opts.vision ?? false, voice: opts.voice ?? false }).trim())
    .filter(Boolean)
    .join('\n')
}

export function toLlmTool(spec: AppToolSpec): LlmTool {
  return { name: spec.name, description: spec.description, parameters: spec.parameters }
}

/**
 * Run one app tool. Destructive tools answer the first call with what to ask the user; renders in a chat that asks
 * first do the same unless `approved` (the chat's own loop asks through its approval card and passes it).
 */
export async function runAppTool(name: string, args: Record<string, unknown>, ctx: AppToolContext, opts: { approved?: boolean } = {}): Promise<AppToolResult> {
  const tool = byName.get(name)
  if (!tool) return fail(`There is no app tool called ${name}.`)
  const { spec } = tool
  if (spec.destructive && !confirmed(args, ctx, spec.risk ?? 'unsafe')) {
    return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `This changes or removes the user's things. Tell the user exactly what ${name} will do with these arguments and ask them; only if they say yes, call it again with confirm: true.` }) }
  }
  if (isGenerativeCall(tool, args) && !opts.approved && ctx.chatId && db.get('chats', ctx.chatId)?.askBeforeGenerating && args.approved !== true) {
    return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: 'This chat asks before generating: describe what you would make and ask the user; if they agree, call again with approved: true.' }) }
  }
  if (spec.vision && ctx.vision === false) return fail('The current model can’t look at pictures.')
  // A restore point before this turn's first change (`effects.ts`): undo is always one step away.
  await ensureRestorePoint(name, args, ctx)
  try {
    return await tool.run(args, ctx)
  } catch (err) {
    return fail(errorText(err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
  }
}

/** Does this call render (a generative tool, and — when it says per call — this action of it)? */
export function isGenerativeCall(tool: AppTool | undefined, args: Record<string, unknown>): boolean {
  if (!tool?.spec.generative) return false
  return tool.generativeCall ? tool.generativeCall(args) : true
}

/** Specs with `approved` for chats that ask first (so the model can pass it after the user agreed). */
export function withApprovalParam(spec: AppToolSpec): AppToolSpec {
  if (!spec.generative) return spec
  const p = spec.parameters as { properties?: Record<string, unknown> }
  return { ...spec, parameters: { ...spec.parameters, properties: { ...(p.properties ?? {}), approved: ASK_PARAM } } }
}

// Dev (and `--mode development` test builds): run app tools directly — `__agentTools.run('ui_snapshot', {})`.
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__agentTools = {
    specs: (opts?: Parameters<typeof appToolSpecs>[0]) => appToolSpecs(opts),
    guide: (opts?: Parameters<typeof appToolGuide>[0]) => appToolGuide(opts),
    run: (name: string, args: Record<string, unknown> = {}, ctx: Partial<AppToolContext> = {}, opts: { approved?: boolean } = {}) => runAppTool(name, args, { source: 'chat', llm: defaultLlm(), ...ctx }, opts)
  }
}

// ─── relay (desktop window) ──────────────────────────────────────────────────

let relayOn = false

/**
 * Register the catalogue with main and run the calls harness sessions make through its MCP server. Desktop only:
 * the phone app shares this renderer but its calls go through the PC.
 */
export function installToolRelay(): void {
  if (relayOn || isPhone || !window.stitch) return
  relayOn = true
  const specs = ALL.map((t) => published(withApprovalParam(t.spec)))
  void invoke('agent:tools', specs).catch((err) => console.warn('[agent] couldn’t register the app tools', err))
  on('agent:toolCall', (req: AppToolCallRequest) => void relay(req))
}

async function relay(req: AppToolCallRequest): Promise<void> {
  await Promise.all([loadCollection('chats'), loadCollection('agents')]).catch(() => {})
  const chat = req.ctx.chatId ? db.get('chats', req.ctx.chatId) : undefined
  const ctx: AppToolContext = {
    source: req.ctx.source,
    chatId: req.ctx.chatId,
    // The call's card in the chat, when main matched it (what the call starts — a workflow run — is followed there).
    callId: req.ctx.callId,
    projectId: req.ctx.projectId ?? chat?.projectId,
    agentId: req.ctx.agentId,
    voice: req.ctx.voice,
    approvals: approvalModeOf(chat, req.ctx.agentId ? db.get('agents', req.ctx.agentId) : undefined),
    llm: chat?.llm ?? defaultLlm(),
    onJobs: (ids) => void invoke('agent:toolProgress', req.callId, ids).catch(() => {})
  }
  let result: AppToolResult
  try {
    result = await runAppTool(req.name, req.args ?? {}, ctx)
  } catch (err) {
    result = fail(errorText(err))
  }
  await invoke('agent:toolResult', req.callId, result).catch(() => {})
}
