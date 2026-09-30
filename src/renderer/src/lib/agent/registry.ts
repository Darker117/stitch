// The app tool catalogue: every tool from `tools/*`, run with a uniform guard (destructive tools confirm first,
// renders ask first where the chat says so, errors become results), plus the relay that runs harness calls
// (main's MCP server → `agent:toolCall`) in the desktop window.
import type { AppToolCallRequest, AppToolGroup, AppToolResult, AppToolSpec } from '@shared/agents'
import type { LlmTool } from '@shared/ipc'
import { errorText, invoke, on } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { db } from '@/stores/db'
import { defaultLlm } from '@/lib/llm'
import type { AppTool, AppToolContext } from './types'
import { fail } from './helpers'
import * as agentsMod from './tools/agents'
import * as appMod from './tools/app'
import * as charactersMod from './tools/characters'
import * as imagesMod from './tools/images'
import * as jobsMod from './tools/jobs'
import * as libraryMod from './tools/library'
import * as musicMod from './tools/music'
import * as settingsMod from './tools/settings'
import * as storiesMod from './tools/stories'
import * as videoMod from './tools/video'
import * as voicesMod from './tools/voices'

/** A tools module: its tools, and optionally system-prompt lines on using them well (`guide`). */
interface ToolModule {
  tools: AppTool[]
  guide?: (ctx: { groups: 'all' | AppToolGroup[]; vision: boolean; voice: boolean }) => string
}

const MODULES: ToolModule[] = [appMod, settingsMod, libraryMod, jobsMod, imagesMod, videoMod, storiesMod, charactersMod, musicMod, voicesMod, agentsMod]
const ALL: AppTool[] = MODULES.flatMap((m) => m.tools)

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
  if (spec.destructive && args.confirm !== true) {
    return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `This changes or removes the user's things. Tell the user exactly what ${name} will do with these arguments and ask them; only if they say yes, call it again with confirm: true.` }) }
  }
  if (spec.generative && !opts.approved && ctx.chatId && db.get('chats', ctx.chatId)?.askBeforeGenerating && args.approved !== true) {
    return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: 'This chat asks before generating: describe what you would make and ask the user; if they agree, call again with approved: true.' }) }
  }
  if (spec.vision && ctx.vision === false) return fail('The current model can’t look at pictures.')
  try {
    return await tool.run(args, ctx)
  } catch (err) {
    return fail(errorText(err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
  }
}

/** Specs with `approved` for chats that ask first (so the model can pass it after the user agreed). */
export function withApprovalParam(spec: AppToolSpec): AppToolSpec {
  if (!spec.generative) return spec
  const p = spec.parameters as { properties?: Record<string, unknown> }
  return { ...spec, parameters: { ...spec.parameters, properties: { ...(p.properties ?? {}), approved: ASK_PARAM } } }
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
  const chat = req.ctx.chatId ? db.get('chats', req.ctx.chatId) : undefined
  const ctx: AppToolContext = {
    source: req.ctx.source,
    chatId: req.ctx.chatId,
    projectId: req.ctx.projectId ?? chat?.projectId,
    agentId: req.ctx.agentId,
    voice: req.ctx.voice,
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
