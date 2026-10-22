// The short map of Stitch every agent prompt carries (Stitch's loop, DeepSeek Harness's AGENTS.md, the MCP server's
// instructions). Apart from `@shared/manual` so the chat page doesn't load the whole manual with it.

/**
 * The short map every agent prompt carries: the areas, what runs underneath and how to learn more. `voice` is the
 * spoken version (shorter); `prefix` names the tools as the agent sees them (harnesses: mcp__stitch__).
 */
export function appMap(
  opts: {
    voice?: boolean
    prefix?: string
    /** The agent has the app group (app_guide, ui_*); default yes. */
    tools?: boolean
    /** Leave out the "learn more / operate the screen" line (the caller says it already). */
    pointer?: boolean
  } = {}
): string {
  const p = opts.prefix ?? ''
  const tools = opts.tools !== false
  if (opts.voice) {
    return `Stitch's areas: Chat, Stories, Characters, Generate, Studio (video + music + DAW), Assets, Projects, Agents, Models, Skills, Connectors, Settings.${tools ? ` ${p}app_guide explains any part; dedicated tools first, else ${p}ui_snapshot + ${p}ui_act operate whatever is on screen.` : ''}`
  }
  if (!tools) return 'Stitch’s pages: Chat, Stories, Characters, Generate, Studio (video editor, music studio, DAW), Assets, Projects, Agents, Models, Skills, Connectors, Settings.'
  return [
    'Stitch map — pages: Chat (/), Stories (scenarios, playing /play/<id>, Composer, Chub.ai), Characters (+ the ComfyUI tab), ComfyUI (/comfyui: the canvas, the Workflow Builder, saved workflows), Generate (image / video / audio / Voice studio), Studio (video editor) and Music studio (Create, library, player, DAW), Assets (library), Projects, Agents (agents, workspaces), Models (installed, Civitai, GGUF text models), Skills, Connectors, Settings (General, Appearance, Sound, Images, GPUs, Computers, Text engine, Agents, Automations, Models & storage, Chub.ai, Phone, Updates).',
    'Underneath: ComfyUI renders everything visual and musical through recipes and a job queue (Stitch-managed instances per GPU, linked PCs); a local voice engine (Qwen3-TTS, Kokoro, Pocket TTS); text connectors (LM Studio, Ollama, the llama.cpp engine, cloud APIs); an automation planner that places models on GPUs for multi-model actions.',
    opts.pointer === false
      ? ''
      : `Learn more with ${p}app_guide (a topic, or search: "how do panels work", "where is the GPU layout"). Use dedicated tools first; for anything else ${p}ui_snapshot lists the controls on screen and ${p}ui_act clicks / types / chooses / toggles them by ref.`
  ]
    .filter(Boolean)
    .join('\n')
}
