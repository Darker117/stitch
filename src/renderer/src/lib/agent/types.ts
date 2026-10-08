// App tools in the renderer: each tool is its spec (`@shared/agents AppToolSpec`) plus `run`.
import type { LucideIcon } from 'lucide-react'
import type { AppToolResult, AppToolSource, AppToolSpec } from '@shared/agents'
import type { Asset, ID } from '@shared/types'
import type { LlmChoice } from '@/lib/llm'

export interface AppToolContext {
  source: AppToolSource
  /** The conversation the call belongs to (renders attach to it). */
  chatId?: ID
  /** The tool call's id in that conversation (its card can follow the call's own progress, e.g. subagents). */
  callId?: string
  projectId?: ID
  agentId?: ID
  /** The conversation's text model — for helpers that write (story openings, lyrics, prompts) and for flow planning. */
  llm?: LlmChoice
  /** Spoken conversation: keep results brief; don't wait on renders unless asked (`wait: true`). */
  voice?: boolean
  /** The model can look at pictures (vision tools return images). */
  vision?: boolean
  /** Where renders attach (defaults to the chat). */
  origin?: Asset['origin']
  /** How this chat approves the agent's actions (`@shared/approvals`): auto / full let yes-first tools go ahead per risk. */
  approvals?: import('@shared/approvals').ApprovalMode
  /** Live progress: renders started so far (the tool card follows them). */
  onJobs?: (ids: ID[]) => void
  signal?: AbortSignal
}

export interface AppTool {
  spec: AppToolSpec
  /**
   * For a `generative` tool with actions that don't render (status, stop, list, check…): whether this call does — only
   * those ask first in chats that ask before generating. Unset = every call does.
   */
  generativeCall?: (args: Record<string, unknown>) => boolean
  /** How the chat's tool card names the call: while running ("Composing a song") and once done ("Composed a song"). */
  ui: { running: string; done: string; icon: LucideIcon; /** The argument the card shows under the label. */ detail?: string }
  run: (args: Record<string, unknown>, ctx: AppToolContext) => Promise<AppToolResult>
}
