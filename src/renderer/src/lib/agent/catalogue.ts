// The app tools themselves (`tools/*`), loaded on first use (`registry.ts loadCatalogue`): they're most of the app's
// code, and a phone opening a story never needs them.
import type { AppToolGroup } from '@shared/agents'
import type { AppTool } from './types'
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
import * as promptsMod from './tools/prompts'
import * as backupsMod from './tools/backups'
import * as trashMod from './tools/trash'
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
import * as craftMod from './tools/craft'
import * as inspectMod from './tools/inspect'
import * as directorMod from './tools/director'
import * as systemMod from './tools/system'
import * as uiMod from './tools/ui'
import * as videoMod from './tools/video'
import * as voicesMod from './tools/voices'
import * as threeMod from './tools/three-d'
import * as studioAppsMod from './tools/studio-apps'
import * as canvasMod from './tools/canvas'

/** A tools module: its tools, and optionally system-prompt lines on using them well (`guide`). */
export interface ToolModule {
  tools: AppTool[]
  guide?: (ctx: { groups: 'all' | AppToolGroup[]; vision: boolean; voice: boolean }) => string
}

export const MODULES: ToolModule[] = [
  appMod,
  guideMod,
  uiMod,
  chatsMod,
  settingsMod,
  systemMod,
  libraryMod,
  inspectMod,
  jobsMod,
  canvasMod,
  imagesMod,
  modelsMod,
  stylesMod,
  promptsMod,
  backupsMod,
  trashMod,
  comfyMod,
  recipesMod,
  videoMod,
  studioMod,
  threeMod,
  studioAppsMod,
  craftMod,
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
export const ALL: AppTool[] = MODULES.flatMap((m) => m.tools)
guideMod.setGuideCatalogue(() => ALL.map((t) => t.spec))
