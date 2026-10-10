// Which app tool calls change the user's things — so a restore point is made before an agent's first such call in a
// turn (`ensureRestorePoint`, from `registry.ts runAppTool`; main `services/backups.ts`). Reading, looking and moving
// around never make one; anything not known to be read-only does (the safe direction).
import type { ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { db } from '@/stores/db'
import type { AppToolContext } from './types'

/** Tools that only read or look. */
const READ_TOOLS = new Set([
  'app_state', 'find', 'look_at_screen', 'ui_snapshot', 'app_guide', 'find_control', 'get_settings', 'view_asset', 'recipe_params', 'video_models', 'system_status',
  'wait_for_jobs', 'ask_user', 'find_models', 'search_civitai', 'chub_search', 'web_search', 'open_page', 'load_tools', 'stitch_tools', 'list_image_models', 'list_text_models',
  'get_story', 'get_character', 'list_stories', 'list_characters', 'list_assets', 'list_songs', 'list_voices', 'list_jobs', 'list_agents', 'manage_subagents'
])
/** Tools that only move around or show things. */
const VIEW_TOOLS = new Set(['navigate', 'dock', 'notify', 'open_director', 'open_system_director', 'open_story', 'player', 'play_song'])
/** Actions of multi-action tools that only read. */
const READ_ACTION = /^(list|status|get|check|usage|state|search|info|logs|sessions|files|wait|diff|preview|show|find|read|limits|changes)$/

/** Does this call (maybe) change something the user has? */
export function changesState(name: string, args: Record<string, unknown>): boolean {
  if (READ_TOOLS.has(name) || VIEW_TOOLS.has(name) || /^(list|get|search|find|view)_/.test(name)) return false
  // Restore points are their own undo.
  if (name === 'restore_points') return false
  const action = typeof args.action === 'string' ? args.action : ''
  if (action && READ_ACTION.test(action)) return false
  // A first call that only asks the user (destructive tools without confirm) changes nothing yet.
  if (args.confirm !== true && /^(delete|remove|trash)_/.test(name)) return false
  return true
}

/** The turn a call belongs to: the harness turn in progress, else the chat's latest message from the user, else ten minutes. */
function turnOf(ctx: AppToolContext): string {
  const chat = ctx.chatId ? db.get('chats', ctx.chatId) : undefined
  const run = chat?.agent?.run?.turn
  if (run) return run
  const lastUser = chat ? [...chat.messages].reverse().find((m) => m.role === 'user') : undefined
  if (lastUser) return lastUser.id
  return `t${Math.floor(Date.now() / 600_000)}`
}

const pending = new Map<string, Promise<unknown>>()

/**
 * A restore point before this turn's first change (main makes one per turn; it's quick — the state is read at once).
 * Never holds a call up for long or fails it: a phone offline, an older PC… the call goes on.
 */
export async function ensureRestorePoint(name: string, args: Record<string, unknown>, ctx: AppToolContext): Promise<void> {
  if (!changesState(name, args)) return
  const turn = turnOf(ctx)
  const key = `${ctx.chatId ?? '-'}|${turn}`
  let p = pending.get(key)
  if (!p) {
    p = invoke('backup:auto', { chatId: ctx.chatId as ID | undefined, turn, tool: name }).catch(() => undefined)
    pending.set(key, p)
    if (pending.size > 200) pending.delete(pending.keys().next().value!)
  }
  await Promise.race([p, new Promise((r) => setTimeout(r, 4000))])
}

/** The turn is over: the point after it, so it can be undone on its own. */
export function endTurnPoint(chatId: ID | undefined, turn: string | undefined): void {
  if (!chatId || !turn || !pending.has(`${chatId}|${turn}`)) return
  void invoke('backup:turnEnd', { chatId, turn }).catch(() => {})
}
