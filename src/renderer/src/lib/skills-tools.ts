// Running skill tools: the permission-checked `stitch.*` calls a tool makes from its sandbox, and the chat
// wiring (load_skill / read_skill_file, each loaded skill's tools as LLM tools).
import type { LlmTool } from '@shared/ipc'
import type { Character, Chat, ChatToolCall, CollectionName, GenKind, GenRequest, ID, SkillArea, SkillDoc, SkillToolDoc } from '@shared/types'
import type { FlowNeeds } from '@shared/flows'
import { allows, capabilityInfo, DB_READABLE, DB_WRITABLE, fetchPatterns } from '@shared/skills'
import { invoke } from '@/lib/api'
import { sceneImageRequest } from '@/lib/characters'
import { passthroughRun, startFlow, type FlowRun } from '@/lib/flows'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { webEnabled } from '@/lib/web'
import { db, loadCollection } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { chatSkills, ensureSkills, findChatSkill, loadedSkillIds, LOAD_SKILL, READ_SKILL_FILE } from './skills'
import { DeniedError, runInSandbox, type SandboxLog, type SandboxResult } from './skills-sandbox'

export interface SkillToolContext {
  area: SkillArea | 'test'
  chatId?: ID
  projectId?: ID
  adventureId?: ID
  /** Text model for `stitch.llm` (the chat's); else the default one. */
  llm?: LlmChoice
  onJobs?: (ids: ID[]) => void
}

export type SkillToolRun = SandboxResult & { jobIds: ID[]; assets: ID[] }

type SkillRef = Pick<SkillDoc, 'id' | 'name' | 'slug' | 'version' | 'grants'>

function need(grants: readonly string[], cap: string): void {
  if (!allows(grants, cap)) throw new DeniedError(`Blocked: this skill may not ${capabilityInfo(cap).label.replace(/^./, (c) => c.toLowerCase())} — it needs the permission "${cap}".`)
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))
const clamp = (v: unknown, min: number, max: number, dflt: number): number => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt
}

function collection(c: unknown, write: boolean): CollectionName {
  const name = str(c)
  const ok = (write ? (DB_WRITABLE as readonly string[]) : (DB_READABLE as readonly string[])).includes(name)
  if (!ok) throw new DeniedError(`Blocked: skills can't ${write ? 'change' : 'read'} "${name}"`)
  return name as CollectionName
}

function characterByName(names: unknown): Character[] {
  if (!Array.isArray(names)) return []
  const all = db.all('characters')
  return names
    .map((n) => str(n).toLowerCase().trim())
    .map((n) => all.find((c) => c.name.toLowerCase() === n) ?? all.find((c) => n && c.name.toLowerCase().includes(n)))
    .filter((c): c is Character => !!c)
}

/**
 * A tool run's automation plan (`lib/flows.ts`), made on its first `stitch.llm` / `stitch.generate`: the
 * text model and the renders are placed together (no dialogs; a chat's own model stays loaded).
 */
type FlowOf = () => Promise<FlowRun>

function lazyFlow(skill: SkillRef, ctx: SkillToolContext): { flowOf: FlowOf; done: () => void } {
  let flow: Promise<FlowRun> | undefined
  const flowOf: FlowOf = () => {
    const llm = ctx.llm ?? defaultLlm()
    const needs: FlowNeeds = {
      ...(allows(skill.grants, 'llm') && llm ? { text: { purpose: 'creative' as const, ...(ctx.llm ? { llm } : { prefer: llm }), keep: !!ctx.chatId } } : {}),
      ...(allows(skill.grants, 'generate') ? { image: {} } : {})
    }
    flow ??= startFlow({ kind: 'skill-tool', label: skill.name, needs }, { background: true }).catch(() => passthroughRun())
    return flow
  }
  return { flowOf, done: () => void flow?.then((r) => r.done()) }
}

async function generate(req: Record<string, unknown>, ctx: SkillToolContext, collect: { jobIds: ID[]; assets: ID[] }, flowOf: FlowOf): Promise<unknown> {
  const { recipes, submit } = useGen.getState()
  const prompt = str(req.prompt).trim()
  const kind = (['image', 'video', 'audio'].includes(str(req.kind)) ? str(req.kind) : 'image') as GenKind
  const origin = ctx.chatId ? { type: 'chat' as const, id: ctx.chatId } : undefined
  const extra = req.params && typeof req.params === 'object' ? (req.params as Record<string, unknown>) : {}
  let gen: GenRequest
  if (req.recipe) {
    const r = recipes.find((x) => x.id === str(req.recipe))
    if (!r) throw new Error(`No model "${str(req.recipe)}" in Generate`)
    if (!r.available) throw new Error(`${r.name} isn't installed (missing: ${(r.missing ?? []).join(', ')})`)
    gen = { recipeId: r.id, params: { prompt, ...extra }, origin, projectId: ctx.projectId }
  } else if (kind === 'video') {
    gen = { recipeId: 'h3-fast', params: { prompt, duration: clamp(req.duration, 2, 15, 5), aspect: str(req.aspect) || '16:9', sizeFrom: 'aspect', ...extra }, origin, projectId: ctx.projectId }
  } else if (kind === 'audio') {
    gen = { recipeId: 'ace-step-music', params: { prompt, duration: clamp(req.duration, 5, 240, 60), ...extra }, origin, projectId: ctx.projectId }
  } else {
    gen = sceneImageRequest({ prompt, characters: characterByName(req.characters), aspect: str(req.aspect) || '1:1', origin, projectId: ctx.projectId })
  }
  if (!prompt && !Object.keys(extra).length) throw new Error('stitch.generate needs a prompt')
  const recipe = recipes.find((r) => r.id === gen.recipeId)
  if (recipe && !recipe.available) throw new Error(`${recipe.name} isn't installed (missing: ${(recipe.missing ?? []).join(', ')})`)
  // On the ComfyUI the tool run's plan picked for this kind of work; the wait is its image / video step.
  const run = await flowOf()
  const jobs = await submit(run.pin({ ...gen, batch: clamp(req.count, 1, 4, 1), label: str(req.label) || 'Skill' }))
  collect.jobIds.push(...jobs.map((j) => j.id))
  ctx.onJobs?.([...collect.jobIds])
  if (req.wait === false) return { ok: true, jobs: jobs.map((j) => j.id) }
  const done = await run.step(recipe?.kind === 'video' ? 'video' : 'images', () => Promise.all(jobs.map((j) => waitForJob(j.id))))
  const assets = done.flatMap((d) => d.outputs)
  collect.assets.push(...assets)
  return {
    ok: assets.length > 0,
    jobs: jobs.map((j) => j.id),
    assets: assets.map((id) => {
      const a = db.get('assets', id)
      return { id, kind: a?.kind, width: a?.width, height: a?.height, duration: a?.duration }
    }),
    errors: done.filter((d) => d.status === 'error').map((d) => d.error ?? 'failed')
  }
}

/** The `stitch.*` calls, each checked against the skill's approved permissions. */
function dispatcher(skill: SkillRef, ctx: SkillToolContext, collect: { jobIds: ID[]; assets: ID[] }, flowOf: FlowOf) {
  const grants = skill.grants
  return async (method: string, p: unknown[]): Promise<unknown> => {
    switch (method) {
      case 'llm': {
        need(grants, 'llm')
        // The model the tool run's plan placed (the chat's own, or where the default fits).
        const run = await flowOf()
        const llm = run.llm ?? ctx.llm ?? defaultLlm()
        if (!llm) throw new Error('No text model — add one under Connectors')
        const req = (p[0] && typeof p[0] === 'object' ? p[0] : { prompt: str(p[0]) }) as Record<string, unknown>
        const messages = Array.isArray(req.messages)
          ? (req.messages as Record<string, unknown>[]).map((m) => ({ role: (m.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant', content: str(m.content) }))
          : [{ role: 'user' as const, content: str(req.prompt) }]
        const r = await run.step('text', () => invoke('llm:complete', {
          connectorId: llm.connectorId,
          model: llm.model,
          system: req.system ? str(req.system) : undefined,
          messages,
          maxTokens: clamp(req.maxTokens, 16, 4096, 800),
          temperature: clamp(req.temperature, 0, 2, 0.7),
          json: req.json === true || undefined
        }))
        return r.text
      }
      case 'web.search': {
        need(grants, 'web')
        if (!webEnabled()) throw new Error('Web search is switched off (Skills → Web search)')
        const opts = (p[1] && typeof p[1] === 'object' ? p[1] : {}) as Record<string, unknown>
        const r = await invoke('web:search', {
          query: str(p[0]).slice(0, 300),
          category: typeof opts.category === 'string' ? (opts.category as 'general') : undefined,
          timeRange: typeof opts.timeRange === 'string' ? (opts.timeRange as 'day') : undefined,
          limit: clamp(opts.limit, 1, 20, 8)
        })
        return { query: r.query, answers: r.answers, results: r.results.map((x) => ({ title: x.title, url: x.url, snippet: x.snippet, published: x.published })) }
      }
      case 'web.open': {
        need(grants, 'web')
        if (!webEnabled()) throw new Error('Web search is switched off (Skills → Web search)')
        const url = str(p[0])
        if (!/^https?:\/\//i.test(url)) throw new Error('stitch.web.open needs a full http(s) URL')
        const r = await invoke('web:page', url, 12000)
        return { url: r.url, title: r.title, text: r.text, truncated: r.truncated || undefined }
      }
      case 'generate':
        need(grants, 'generate')
        return generate((p[0] && typeof p[0] === 'object' ? p[0] : { prompt: str(p[0]) }) as Record<string, unknown>, ctx, collect, flowOf)
      case 'db.list':
      case 'db.get': {
        const c = collection(p[0], false)
        need(grants, `db:read:${c}`)
        await loadCollection(c)
        if (method === 'db.get') return db.get(c, str(p[1])) ?? null
        return c === 'assets' ? db.all(c).filter((a) => !a.hidden) : db.all(c)
      }
      case 'db.put': {
        const c = collection(p[0], true)
        need(grants, `db:write:${c}`)
        const doc = p[1] as { id?: unknown }
        if (!doc || typeof doc !== 'object' || typeof doc.id !== 'string' || !doc.id) throw new Error('stitch.db.put needs a document with a string id')
        await loadCollection(c)
        await db.put(c, doc as never)
        return { ok: true, id: doc.id }
      }
      case 'db.patch': {
        const c = collection(p[0], true)
        need(grants, `db:write:${c}`)
        const id = str(p[1])
        await loadCollection(c)
        if (!db.get(c, id)) throw new Error(`No ${c} document ${id}`)
        const patch = (p[2] && typeof p[2] === 'object' ? p[2] : {}) as Record<string, unknown>
        delete patch.id
        await db.patch(c, id, patch as never)
        return { ok: true, id }
      }
      case 'db.remove': {
        const c = collection(p[0], true)
        need(grants, `db:write:${c}`)
        await db.remove(c, str(p[1]))
        return { ok: true }
      }
      case 'fetch': {
        let u: URL
        try {
          u = new URL(str(p[0]))
        } catch {
          throw new Error('stitch.fetch needs a full http(s) URL')
        }
        need(grants, `fetch:${u.hostname}${u.port ? `:${u.port}` : ''}`)
        const init = (p[1] && typeof p[1] === 'object' ? p[1] : {}) as Record<string, unknown>
        const headers = init.headers && typeof init.headers === 'object' ? Object.fromEntries(Object.entries(init.headers as Record<string, unknown>).map(([k, v]) => [k, str(v)])) : undefined
        const body = init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
        return invoke('skills:fetch', { url: u.toString(), method: init.method ? str(init.method) : undefined, headers, body, allow: fetchPatterns(grants), skill: skill.id || undefined })
      }
      case 'readFile':
        if (!skill.id) throw new Error('Save the skill first — its files are read from its folder')
        return invoke('skills:readFile', skill.id, str(p[0]))
      default:
        throw new Error(`stitch.${method} does not exist`)
    }
  }
}

/** Run one tool of a skill. Never throws: failures come back in the result. */
export async function runSkillTool(
  skill: SkillRef,
  tool: Pick<SkillToolDoc, 'name' | 'code' | 'timeout'>,
  args: unknown,
  ctx: SkillToolContext,
  opts: { onLog?: (l: SandboxLog) => void; signal?: AbortSignal } = {}
): Promise<SkillToolRun> {
  const collect = { jobIds: [] as ID[], assets: [] as ID[] }
  const context = {
    area: ctx.area,
    chatId: ctx.chatId,
    projectId: ctx.projectId,
    adventureId: ctx.adventureId,
    skill: { id: skill.id, name: skill.name, slug: skill.slug, version: skill.version },
    tool: tool.name,
    permissions: [...skill.grants]
  }
  const flow = lazyFlow(skill, ctx)
  try {
    const res = await runInSandbox(tool.code, args ?? {}, context, dispatcher(skill, ctx, collect, flow.flowOf), {
      wallMs: Math.min(1800, tool.timeout ?? 300) * 1000,
      cpuMs: 4000,
      onLog: opts.onLog,
      signal: opts.signal
    })
    return { ...res, ...collect }
  } finally {
    flow.done()
  }
}

/** What the model gets back from a tool run. */
export function toolResultText(res: SandboxResult): string {
  if (!res.ok) return JSON.stringify({ ok: false, error: res.error })
  const v = res.value
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null)
  return s.length > 16_000 ? `${s.slice(0, 16_000)}…` : s
}

// ─── Chat ────────────────────────────────────────────────────────────────────

export interface ExposedTool {
  name: string
  skill: SkillDoc
  tool: SkillToolDoc
}

/** Every active chat skill's tools under unique names (a clash with a built-in tool or another skill gets the skill's prefix). */
export function chatToolIndex(reserved: ReadonlySet<string>, chat?: Chat): Map<string, ExposedTool> {
  const out = new Map<string, ExposedTool>()
  for (const s of chatSkills(chat)) {
    for (const t of s.tools) {
      let name = t.name
      if (reserved.has(name) || out.has(name) || name === LOAD_SKILL || name === READ_SKILL_FILE) name = `${s.slug.replace(/-/g, '_')}__${t.name}`.slice(0, 64)
      if (!out.has(name)) out.set(name, { name, skill: s, tool: t })
    }
  }
  return out
}

function metaTools(chat?: Chat): LlmTool[] {
  const skills = chatSkills(chat)
  if (!skills.length) return []
  const tools: LlmTool[] = [
    {
      name: LOAD_SKILL,
      description: 'Load a skill: returns its full instructions and makes its tools available. Call it before doing a task one of the listed skills covers.',
      parameters: { type: 'object', properties: { name: { type: 'string', enum: skills.map((s) => s.slug), description: 'The skill to load.' } }, required: ['name'] }
    }
  ]
  if (skills.some((s) => s.files.length)) {
    tools.push({
      name: READ_SKILL_FILE,
      description: "Read a file that ships with a loaded skill (references, templates, examples) — paths are listed by load_skill.",
      parameters: { type: 'object', properties: { name: { type: 'string', description: 'The skill.' }, path: { type: 'string', description: 'File path inside the skill.' } }, required: ['name', 'path'] }
    })
  }
  return tools
}

/** Up to this many skill tools are offered from the first step (small local models rarely manage load-then-call). */
export const DIRECT_TOOL_LIMIT = 12

/**
 * LLM tools for this chat: load_skill (+ read_skill_file) and skill tools — all of them while there are few,
 * otherwise only those of the skills this chat has loaded (progressive disclosure keeps the prompt small).
 */
export function chatSkillLlmTools(chat: Chat | undefined, reserved: ReadonlySet<string>): LlmTool[] {
  const all = [...chatToolIndex(reserved, chat).values()]
  const loaded = all.length > DIRECT_TOOL_LIMIT ? loadedSkillIds(chat) : null
  const tools = all
    .filter((e) => !loaded || loaded.has(e.skill.id))
    .map((e) => ({ name: e.name, description: `${e.tool.description} (skill: ${e.skill.name})`.trim(), parameters: e.tool.parameters }))
  return [...metaTools(chat), ...tools]
}

/** Names the chat accepts from models that write tool calls as text (every active skill tool, loaded or not). */
export function chatSkillToolNames(reserved: ReadonlySet<string>): string[] {
  const skills = chatSkills()
  if (!skills.length) return []
  // A skill's own name counts as loading it (small models write {"name": "chat-summary"}).
  const aliases = skills.flatMap((s) => [s.slug, s.slug.replace(/-/g, '_')])
  return [LOAD_SKILL, READ_SKILL_FILE, ...chatToolIndex(reserved).keys(), ...aliases]
}

/** Skill tools that can queue generations ask first when the chat asks before generating. */
export function skillCallNeedsApproval(name: string, reserved: ReadonlySet<string>): boolean {
  const e = chatToolIndex(reserved).get(name)
  return !!e && e.skill.grants.includes('generate')
}

/** How the chat's tool card names a skill call ("Using tidy_tags" · Danbooru prompt helper), or null. */
export function skillCallMeta(name: string, args: Record<string, unknown>): { label: string; detail: string } | null {
  if (name === LOAD_SKILL) return { label: 'Reading skill', detail: findChatSkill(str(args.name))?.name ?? str(args.name) }
  if (name === READ_SKILL_FILE) return { label: 'Reading a skill file', detail: str(args.path) }
  const e = chatToolIndex(new Set()).get(name) ?? [...chatToolIndex(new Set()).values()].find((x) => x.tool.name === name)
  if (e) return { label: `Using ${e.tool.name}`, detail: e.skill.name }
  const s = findChatSkill(name)
  return s ? { label: 'Reading skill', detail: s.name } : null
}

/** Run a skill tool call from the chat agent, or return null when `call` isn't one. */
export async function executeSkillCall(
  call: ChatToolCall,
  ctx: { chatId: ID; projectId?: ID; llm?: LlmChoice; reserved: ReadonlySet<string>; onJobs: (ids: ID[]) => void }
): Promise<{ result: string; jobIds?: ID[]; assets?: ID[] } | null> {
  await ensureSkills()
  const a = call.args as Record<string, unknown>
  const chat = db.get('chats', ctx.chatId)
  const named = call.name !== LOAD_SKILL && call.name !== READ_SKILL_FILE && !chatToolIndex(ctx.reserved, chat).has(call.name) ? findChatSkill(call.name, chat) : undefined
  if (call.name === LOAD_SKILL || call.name === READ_SKILL_FILE || named) {
    const s = named ?? findChatSkill(str(a.name), chat)
    if (!s) return { result: JSON.stringify({ ok: false, error: `No skill "${str(a.name)}". Skills: ${chatSkills(chat).map((x) => x.slug).join(', ') || 'none'}` }) }
    if (call.name === READ_SKILL_FILE) {
      // Models often drop the folder ("desert-rose.md" for "themes/desert-rose.md"): match a unique file name.
      const want = str(a.path).replace(/\\/g, '/').replace(/^\.?\//, '')
      const lower = want.toLowerCase()
      const byName = s.files.filter((f) => f.path.toLowerCase() === lower || f.path.toLowerCase().endsWith(`/${lower}`))
      const path = byName.length === 1 ? byName[0].path : want
      try {
        const text = await invoke('skills:readFile', s.id, path)
        return { result: JSON.stringify({ ok: true, skill: s.slug, path, text: text.slice(0, 20_000) }) }
      } catch (err) {
        const error = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err)
        return { result: JSON.stringify({ ok: false, error, files: s.files.map((f) => f.path).slice(0, 60) }) }
      }
    }
    const exposed = [...chatToolIndex(ctx.reserved, chat).values()].filter((e) => e.skill.id === s.id)
    return {
      result: JSON.stringify({
        ok: true,
        skill: s.slug,
        name: s.name,
        instructions: s.instructions.slice(0, 16_000),
        tools: exposed.length ? exposed.map((e) => ({ name: e.name, description: e.tool.description })) : undefined,
        files: s.files.length ? s.files.map((f) => f.path).slice(0, 60) : undefined,
        note: exposed.length
          ? `Its tools are available now: ${exposed.map((e) => e.name).join(', ')}. When the instructions say to use one, call it next (as a tool call) instead of doing the work yourself.`
          : 'Follow these instructions for the rest of this task.'
      })
    }
  }
  const e = chatToolIndex(ctx.reserved, chat).get(call.name)
  if (!e) return null
  const res = await runSkillTool(e.skill, e.tool, a, { area: 'chat', chatId: ctx.chatId, projectId: ctx.projectId, llm: ctx.llm, onJobs: ctx.onJobs })
  if (!res.ok && res.calls.some((c) => c.denied)) console.warn(`[skills] ${e.skill.slug}.${e.tool.name} was refused a permission`, res.calls.filter((c) => c.denied))
  return { result: toolResultText(res), jobIds: res.jobIds.length ? res.jobIds : undefined, assets: res.assets.length ? res.assets : undefined }
}
