// Skills in the renderer: which skills are active where, and the text they add to each area's AI.
// Kept light (store + settings only) because the story context builder and prompt-format import it.
// Running skill tools lives in `skills-tools.ts`; the sandbox in `skills-sandbox.ts`.
//
//   chat        — descriptions in the system prompt; the model calls load_skill for the full instructions and
//                 read_skill_file for its resources (progressive disclosure). Skill tools are offered directly
//                 while there are few (≤ DIRECT_TOOL_LIMIT), else once their skill is loaded. `prompts.chat` is always in.
//   stories     — `prompts.stories` (else the instructions) joins the narrator's instructions; per-story
//                 on/off in `AdventureSettings.skills`.
//   composer    — `prompts.composer` (else the instructions) joins every Scenario Composer prompt.
//   characters  — `prompts.characters` (else the instructions) joins character-idea prompts.
//   generate    — `prompts.generate` joins the prompt-writing guide of the formats in `formats`.
import type { Chat, ID, SkillArea, SkillDoc } from '@shared/types'
import { db, loadCollection } from '@/stores/db'

let loaded = false
let loading: Promise<void> | null = null

/** Load the skills collection once (retried after a failure, e.g. the phone before its link is up). */
export function ensureSkills(): Promise<void> {
  if (loaded) return Promise.resolve()
  loading ??= loadCollection('skills', true).then(
    () => {
      loaded = true
    },
    () => {
      loading = null
    }
  )
  return loading ?? Promise.resolve()
}
void ensureSkills()

export function allSkills(): SkillDoc[] {
  if (!loaded) void ensureSkills()
  // (A PC on an older Stitch still stores workflow-only skills: they have no areas.)
  return db.all('skills').filter((s) => Array.isArray(s.areas))
}

export function appliesTo(s: Pick<SkillDoc, 'areas'>, area: SkillArea): boolean {
  return s.areas.includes('any') || s.areas.includes(area)
}

const byName = (a: SkillDoc, b: SkillDoc): number => a.name.localeCompare(b.name)

/** Skills switched on for an area (native built-ins such as web search have their own wiring). */
export function activeSkills(area: SkillArea): SkillDoc[] {
  return allSkills()
    .filter((s) => s.enabled && !s.native && appliesTo(s, area) && !s.areaOff?.includes(area))
    .sort(byName)
}

const MAX_ONE = 2400
const MAX_ALL = 7000

/** What a skill adds to an area's prompt: its `prompts.<area>`, else its instructions (not for chat / generate / studio). */
export function areaText(s: SkillDoc, area: SkillArea): string {
  const own = s.prompts?.[area]?.trim()
  const text = own || (area === 'stories' || area === 'composer' || area === 'characters' ? s.instructions.trim() : '')
  return text.length > MAX_ONE ? `${text.slice(0, MAX_ONE)}…` : text
}

function joinBlocks(parts: { s: SkillDoc; text: string }[], heading: boolean): string {
  let out = ''
  for (const p of parts) {
    const block = heading ? `### ${p.s.name}\n${p.text}` : p.text
    if (out.length + block.length > MAX_ALL) break
    out += (out ? '\n\n' : '') + block
  }
  return out
}

/** `system` plus the active skills' guidance for the composer or character creation. */
export function withSkillPrompts(system: string, area: 'composer' | 'characters'): string {
  const parts = activeSkills(area)
    .map((s) => ({ s, text: areaText(s, area) }))
    .filter((p) => p.text)
  if (!parts.length) return system
  return `${system}\n\n## Skills the user turned on\nFollow these while you write. They shape the content, never the reply format asked for above.\n\n${joinBlocks(parts, true)}`
}

// ─── Stories ─────────────────────────────────────────────────────────────────

/** Skills that work in stories, on or off (for per-story switches). */
export function storySkills(): SkillDoc[] {
  return allSkills()
    .filter((s) => !s.native && appliesTo(s, 'stories'))
    .sort(byName)
}

/** Is a story skill on for a story? The story's own switch wins over the skill's. */
export function storySkillOn(s: SkillDoc, overrides: Record<ID, boolean> | undefined): boolean {
  return overrides?.[s.id] ?? (s.enabled && !s.areaOff?.includes('stories'))
}

/** Hook for the story context builder: the story skills' rules, appended to the narrator's instructions. */
export function storySkillInstructions(settings: object): string {
  const overrides = (settings as { skills?: Record<ID, boolean> }).skills
  const parts = storySkills()
    .filter((s) => storySkillOn(s, overrides))
    .map((s) => ({ s, text: areaText(s, 'stories') }))
    .filter((p) => p.text)
  return parts.length ? `\n\n## Style skills\n${joinBlocks(parts, false)}` : ''
}

// ─── Generate ────────────────────────────────────────────────────────────────

/** Extra prompt-writing guidance for a model format (danbooru, pony, anima, natural, edit, h3). */
export function skillFormatGuide(format: string): string {
  return activeSkills('generate')
    .filter((s) => !s.formats?.length || s.formats.includes(format))
    .map((s) => s.prompts?.generate?.trim())
    .filter((t): t is string => !!t)
    .join(' ')
    .slice(0, MAX_ALL)
}

// ─── Chat ────────────────────────────────────────────────────────────────────

export const LOAD_SKILL = 'load_skill'
export const READ_SKILL_FILE = 'read_skill_file'

/**
 * Skills the chat assistant can load: the ones on for chat, with this chat's own switches (`Chat.skills`, the
 * composer's Plugins menu) on top — a skill can be on for one chat only, or off in it.
 */
export function chatSkills(chat?: { skills?: Record<ID, boolean> }): SkillDoc[] {
  const base = activeSkills('chat')
  const own = chat?.skills
  if (!own || !Object.keys(own).length) return base
  return allSkills().filter((s) => !s.native && appliesTo(s, 'chat') && (own[s.id] ?? base.includes(s)))
}

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

/** The chat skill a name refers to (id, "chat_summary", "Summarise the chat"…). */
export function findChatSkill(name: string, chat?: { skills?: Record<ID, boolean> }): SkillDoc | undefined {
  const want = norm(name)
  if (!want) return undefined
  return chatSkills(chat).find((s) => s.slug === want || norm(s.name) === want)
}

/** Skills this chat has loaded — a finished load_skill call, or a call named after the skill (small models do that). */
export function loadedSkillIds(chat: Chat | undefined): Set<ID> {
  const out = new Set<ID>()
  if (!chat) return out
  for (const m of chat.messages) {
    for (const t of m.toolCalls ?? []) {
      if (t.status !== 'done') continue
      const s = findChatSkill(t.name === LOAD_SKILL ? String(t.args.name ?? '') : t.name, chat)
      if (s && (t.name === LOAD_SKILL || norm(t.name) === s.slug)) out.add(s.id)
    }
  }
  return out
}

/** System-prompt section: what each skill is for, and how to load it. */
export function chatSkillsGuide(chat?: { skills?: Record<ID, boolean> }): string {
  const skills = chatSkills(chat)
  if (!skills.length) return ''
  const lines = skills.map((s) => `- ${s.slug}: ${s.description.slice(0, 300)}${s.tools.length ? ` (tools: ${s.tools.map((t) => t.name).join(', ')})` : ''}`)
  const always = skills
    .map((s) => ({ s, text: s.prompts?.chat?.trim() ?? '' }))
    .filter((p) => p.text)
  return `- Skills the user installed. When a request matches one, call ${LOAD_SKILL} with its name first to read its full instructions (and unlock its tools if they aren't offered yet), then follow them and use its tools.\n${lines.map((l) => `  ${l}`).join('\n')}${
    always.length ? `\n${joinBlocks(always, true)}` : ''
  }`
}
