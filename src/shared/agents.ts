// Agents — Stitch's agentic layer.
//
// Two halves share one tool catalogue:
// - **App tools** (`AppToolSpec`): everything a person can do in Stitch — render pictures and clips, start and play
//   stories, make characters, compose music, make and manage voices, change settings, move around the app, look at
//   the screen / an asset (vision models). The renderer runs them (`lib/agent/tools/*`) for the chat's own agent
//   loop and voice chat, and main offers them to agent harnesses over MCP (`services/agents/mcp.ts`), relaying each
//   call to the desktop window (`agent:toolCall` → `agent:toolResult`).
// - **Harnesses**: DeepSeek Harness (`dsh`, bundled with Stitch — the default engine for agents, coding and
//   workspaces) and Hermes Agent (optional, when the user has it installed), both driven over ACP (Agent Client
//   Protocol) by `services/agents/`. They bring their own coding tools (shell, files, web, subagents) and the user's
//   own harness settings (providers, credentials, skills), plus Stitch's app tools.
import type { ID } from './types'

// ─── App tools ───────────────────────────────────────────────────────────────

export type AppToolGroup = 'app' | 'settings' | 'library' | 'jobs' | 'images' | 'video' | 'stories' | 'characters' | 'music' | 'voices' | 'agents' | 'studio' | 'director' | 'system' | 'workflows' | 'canvas'

export const APP_TOOL_GROUPS: { id: AppToolGroup; label: string; description: string }[] = [
  { id: 'app', label: 'App', description: 'See what’s open, move around Stitch, read its manual, operate anything on screen' },
  { id: 'settings', label: 'Settings', description: 'Read and change any setting' },
  { id: 'library', label: 'Library', description: 'Find, view and tidy pictures, clips and sounds' },
  { id: 'jobs', label: 'Jobs', description: 'Follow and cancel renders' },
  { id: 'images', label: 'Images', description: 'Create and edit pictures' },
  { id: 'video', label: 'Video', description: 'Make and animate clips' },
  { id: 'stories', label: 'Stories', description: 'Write scenarios, start and play stories' },
  { id: 'characters', label: 'Characters', description: 'Design characters, sheets and their voices' },
  { id: 'music', label: 'Music', description: 'Compose, change and play songs' },
  { id: 'voices', label: 'Voices', description: 'Speak lines, design, clone and manage voices' },
  { id: 'agents', label: 'Agents', description: 'Hand coding and long tasks to other agents' },
  { id: 'studio', label: 'Studio', description: 'Edit video timelines and projects, export videos' },
  { id: 'director', label: 'Director', description: 'Plan and shoot music videos, films, episodes, anime and adverts: reference sheets, scenes, shot lists, rendering' },
  { id: 'system', label: 'System', description: 'Engines, GPUs, ComfyUI, models, wallpapers and updates' },
  { id: 'workflows', label: 'ComfyUI workflows', description: 'Build, check, run and save ComfyUI workflows on the ComfyUI page; its nodes and extensions' },
  { id: 'canvas', label: 'Canvas', description: 'Build and run Infinite Canvas projects: text, picture, clip and sound nodes, their connections and renders' }
]

export interface AppToolSpec {
  /** snake_case, unique across the catalogue. */
  name: string
  group: AppToolGroup
  description: string
  /** JSON schema of the arguments object. */
  parameters: Record<string, unknown>
  /** Starts renders (pictures, clips, music, voice) — asked first in chats with "Ask before generating". */
  generative?: boolean
  /**
   * Removes or overwrites the user's things. The model must ask the user first and call again with
   * `confirm: true` (the registry adds the parameter and answers the first call with what to ask).
   */
  destructive?: boolean
  /** How risky a destructive tool is (`@shared/approvals`; default unsafe): "Approve for me" lets `caution` through. */
  risk?: import('./approvals').ActionRisk
  /** Returns pictures for the model to look at — offered only to models that can see. */
  vision?: boolean
  /** Always offered to the chat's own loop; the rest are offered by group through `load_tools` for small models. */
  core?: boolean
}

export interface AppToolImage {
  /** base64 */
  data: string
  mimeType: string
  /** The same picture on disk (the chat loop sends paths to local models). */
  path?: string
}

export interface AppToolResult {
  /** What the model reads (usually a small JSON object). */
  text: string
  /** Pictures for vision models (screen, assets, video frames). */
  images?: AppToolImage[]
  isError?: boolean
  /** Library items the call made or means (shown under the tool card). */
  assets?: ID[]
  /** Renders it started (the tool card follows their progress). */
  jobIds?: ID[]
  /** `spawn_subagents`: the subagents as they ended, with their conversations (kept on the tool card). */
  subagents?: import('./subagents').SubagentRun[]
  /** `workflow` run: the run as it ended (kept on the tool card). */
  workflow?: import('./workflows').WorkflowRunView
}

/** Who is calling: the chat's own loop, voice chat, or a harness session (through MCP). */
export type AppToolSource = 'chat' | 'voice' | 'harness'

/** A call relayed from main to the desktop window (harness → MCP → main → renderer). */
export interface AppToolCallRequest {
  callId: string
  name: string
  args: Record<string, unknown>
  ctx: {
    source: AppToolSource
    chatId?: ID
    agentId?: ID
    projectId?: ID
    sessionId?: string
    /** The conversation is spoken (voice chat): results should be brief, renders shouldn't be waited on. */
    voice?: boolean
    /** A harness's own helper agent made the call for this chat (DeepSeek Harness `subagent` / `workflow`): its id. */
    helper?: string
    /** The harness's own id for this call (its card in the chat), when main matched it — workflow runs follow it. */
    callId?: string
  }
}

// ─── Harnesses ───────────────────────────────────────────────────────────────

/** dsh = DeepSeek Harness (bundled); hermes = Hermes Agent; codex = OpenAI Codex (the user's ChatGPT plan); gemini = Gemini CLI (their Google account). */
export type HarnessId = 'dsh' | 'hermes' | 'codex' | 'gemini'
/** `stitch` = Stitch's own agent loop with a Stitch text model; the others run in a harness over ACP. */
export type AgentEngine = 'stitch' | HarnessId

export const HARNESS_NAME: Record<HarnessId, string> = { dsh: 'DeepSeek Harness', hermes: 'Hermes Agent', codex: 'Codex', gemini: 'Gemini CLI' }

/** Engines that run the user's own subscription (their sign-in, their plan's limits). */
export const SUBSCRIPTION_HARNESSES: HarnessId[] = ['codex', 'gemini']

export interface HarnessModel {
  /** ACP config option value (opaque). */
  value: string
  label: string
  /** Provider / group label. */
  group?: string
  description?: string
}

export interface HarnessStatus {
  id: HarnessId
  name: string
  /** Installed / bundled, switched on and startable. */
  available: boolean
  /** Switched off in Settings → Agents (agents use Stitch's own engine). */
  disabled?: boolean
  /** Starts with Stitch (DeepSeek Harness). */
  autoStart?: boolean
  /** Shipped inside Stitch (dsh). */
  bundled?: boolean
  version?: string
  /** Launcher path. */
  path?: string
  /** The harness's home as Stitch runs it (sessions…): Stitch's own dsh home; Hermes' home. */
  home?: string
  /** The user's own harness setup it uses (DeepSeek Harness: providers, keys, default model and skills from `~/.dsh`). */
  imported?: string
  /** The ACP process is up. */
  running: boolean
  error?: string
  /** Models the harness offers (from its settings), known once it has started. */
  models?: HarnessModel[]
  /** The harness's own default (its settings). */
  defaultModel?: string
  /** Reasoning-effort choices for the default model, when it has them. */
  reasoning?: { value: string; label: string }[]
  /** It must be signed in first (its own sign-in: ChatGPT, Google…): the ways it offers. Only the user signs in. */
  signIn?: { methods: { id: string; name: string; description?: string }[]; error?: string; busy?: boolean }
  /** What's missing before it can run (a program to install, or a part Stitch can install). */
  needs?: { what: string; url?: string; installable?: boolean; size?: string }
  /** Stitch installing what it was missing. */
  install?: { busy: boolean; progress?: number; phase?: string; error?: string }
}

export interface AgentsStatus {
  harnesses: HarnessStatus[]
  /** The MCP endpoint harness sessions reach Stitch's app tools through (loopback). */
  mcp?: { url: string; tools: number }
  /** Stitch's tools for other apps on this PC (`settings.agents.external`). */
  external?: McpExternalStatus
}

/** The port other apps reach Stitch's MCP server on, unless Settings says otherwise. */
export const MCP_EXTERNAL_PORT = 47851

/** Stitch's MCP server for other apps on this PC (Claude Code, Cursor…): a fixed loopback address and a token of its own. */
export interface McpExternalStatus {
  on: boolean
  port: number
  url: string
  running: boolean
  /** Why it isn't running (the port is taken…). */
  error?: string
}

/** Which model an agent runs on. Unset = the chat's model (Stitch engine) or the harness's default. */
export type AgentModel = { kind: 'stitch'; connectorId: ID; model: string } | { kind: 'harness'; value: string; label?: string }

export interface AgentDef {
  id: ID
  name: string
  description: string
  /** lucide icon name (its badge takes the theme's colours) */
  icon?: string
  engine: AgentEngine
  model?: AgentModel
  /** Harness reasoning effort (ACP `reasoning_effort` value). */
  reasoning?: string
  /** Standing instructions (who it is, how it works). */
  instructions: string
  /** App tool groups it may use. */
  appTools: 'all' | 'none' | AppToolGroup[]
  /** Groups offered straight away even to local models (which otherwise load groups as they need them). */
  focus?: AppToolGroup[]
  /**
   * How its actions are approved (`@shared/approvals`): ask = the user approves edits outside the workspace, the
   * internet and changes to their things; auto = only what looks unsafe is asked; full = nothing is asked. Chats can
   * override it (`Chat.approvals`).
   */
  approvals: import('./approvals').ApprovalMode
  /** Where it works (coding agents): a workspace; unset = Stitch's own scratch folder. */
  workspaceId?: ID
  /** Shipped with Stitch (can be edited, not deleted). */
  builtin?: 'stitch' | 'coder' | 'director' | 'system' | 'workflows' | 'canvas'
  /** Steps a turn may take on Stitch's loop (default 60; the Director 150). */
  maxSteps?: number
  /**
   * 'screen': each step it's told where the user is right now (page, open dialogs, focus, selection) — the System
   * Director. 'canvas': the canvas its conversation belongs to, and the nodes selected on it — the Canvas Agent.
   */
  context?: 'screen' | 'canvas'
  createdAt: number
  updatedAt: number
}

/** A project folder agents work in (code, documents, anything). */
export interface Workspace {
  id: ID
  name: string
  /** Absolute folder path. */
  path: string
  description?: string
  /** Agent new sessions in it start with. */
  agentId?: ID
  createdAt: number
  updatedAt: number
  openedAt?: number
}

/** A chat run by an agent (`Chat.agent`). */
export interface ChatAgent {
  agentId: ID
  workspaceId?: ID
  /** The harness session (ACP) behind this chat, once started. */
  sessionId?: string
  /** Harness that owns `sessionId`. */
  harness?: HarnessId
  /**
   * A harness turn in progress, kept on the chat: progress (steps, elapsed) shows anywhere, and a turn that Stitch
   * closing or a crash cut off carries on after the next start (`resumed` counts how often).
   */
  run?: { turn: string; startedAt: number; steps: number; resumed?: number }
}

// ─── Harness runs (main → renderer) ──────────────────────────────────────────

export type AgentToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other'

/** A harness tool call as the chat shows it (`ChatToolCall.harness`). */
export interface HarnessToolInfo {
  title: string
  /** The harness's own name for the tool (`read`, `pwsh`, `subagent`…). */
  tool?: string
  kind: AgentToolKind
  /** Output text (shell output, file contents, results), trimmed. */
  output?: string
  diffs?: { path: string; oldText?: string; newText: string }[]
  locations?: { path: string; line?: number }[]
}

export interface AgentPlanEntry {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  priority?: 'high' | 'medium' | 'low'
}

export interface AgentPermissionOption {
  optionId: string
  name: string
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}

export interface AgentPermissionRequest {
  requestId: string
  chatId: ID
  toolCallId?: string
  title: string
  kind?: AgentToolKind
  /** What it wants to run / change (command, path, diff summary). */
  detail?: string
  /** "Approve for me" asked anyway: why it looked unsafe. */
  reason?: string
  options: AgentPermissionOption[]
}

/**
 * Live progress of a harness turn (`agents:live`); the chat doc holds everything once each step is committed.
 * `turn` names the `agents:send` it belongs to (a cancelled turn's last events can arrive after the next one began).
 */
export type AgentLiveEvent = { chatId: ID; turn: string } & (
  | { type: 'start'; messageId: ID }
  /** `text`: the message's whole reply so far (not a delta). */
  | { type: 'text'; messageId: ID; text: string }
  /** `text`: the message's whole thinking so far. */
  | { type: 'thought'; messageId: ID; text: string }
  | { type: 'plan'; entries: AgentPlanEntry[] }
  | { type: 'usage'; used?: number; size?: number }
  | { type: 'permission'; request: AgentPermissionRequest }
  | { type: 'permission-done'; requestId: string }
  | { type: 'done'; stopReason: string }
  | { type: 'error'; message: string }
)

export interface AgentSendRequest {
  chatId: ID
  /** The user's message: already in the chat (typed chats add it themselves), or — with `text` — the id main gives it. */
  messageId?: ID
  /** The user's words for main to add as their message (voice chat: during harness turns main owns the chat's writes). */
  text?: string
  /**
   * What to ask, when it isn't the message's own words: micro-turn voice chat writes the user's words into the chat
   * as they talk (`messageId` = the latest of them) and hands the agent the request they add up to.
   */
  prompt?: string
  attachments?: ID[]
  /** Replace this earlier user message instead of adding one (voice: they carried on after a pause — one turn). */
  replaces?: ID
  /** Spoken conversation: short, speakable replies. */
  voice?: boolean
  /** What the user is looking at in the app right now (the renderer knows; the harness reads it with the turn). */
  context?: string
  /**
   * A turn of Stitch's own (its mind chose to act on a moment of quiet — `@shared/mind/silence`): no user message;
   * this inner note goes as the prompt, its reply is marked `unprompted`, and a reply of only `<quiet>` is removed.
   */
  urge?: string
}

/** A file or folder in a workspace (`agents:files`). */
export interface WorkspaceEntry {
  /** Path relative to the workspace root, with forward slashes. */
  path: string
  name: string
  dir: boolean
  size?: number
  mtime?: number
}

/** A file's text for the workspace viewer (`agents:readFile`). */
export interface WorkspaceFile {
  path: string
  text: string
  /** Only the first part is shown (big files). */
  truncated: boolean
  /** Not text (images, binaries): `text` is empty. */
  binary: boolean
  size: number
}
