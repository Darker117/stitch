// The built-in agents: Stitch (runs the whole app — the default for every chat and voice chat), Coder (works in a
// workspace) and Director (plans and shoots productions in the video Studio). Created once; the user can edit them
// (not delete them).
import type { AgentDef } from '@shared/agents'
import { DIRECTOR_INSTRUCTIONS } from '@shared/production'
import { SYSTEM_DIRECTOR_INSTRUCTIONS } from '@shared/system-director'
import { WORKFLOW_BUILDER_INSTRUCTIONS } from '@shared/comfy-workflows'
import { CANVAS_AGENT_INSTRUCTIONS } from '@shared/canvas-agent'
import { db } from '../../store'

const BUILTIN: AgentDef[] = [
  {
    id: 'stitch',
    name: 'Stitch',
    description: 'Runs the whole app for you: pictures, clips, stories, characters, music, voices and settings.',
    icon: 'Sparkles',
    engine: 'dsh',
    instructions: '',
    appTools: 'all',
    approvals: 'ask',
    builtin: 'stitch',
    createdAt: 0,
    updatedAt: 0
  },
  {
    id: 'coder',
    name: 'Coder',
    description: 'Builds and fixes projects in a workspace: writes files, runs commands and tests, explains what it did.',
    icon: 'Code',
    engine: 'dsh',
    instructions:
      'You are a careful software engineer. Work inside the workspace folder. Read before you change things, keep changes focused, run the project’s own checks or tests when there are any, and finish with a short summary of what you changed and how to run it.',
    appTools: ['app', 'library', 'jobs', 'images', 'agents'],
    approvals: 'ask',
    builtin: 'coder',
    createdAt: 0,
    updatedAt: 0
  },
  {
    id: 'director',
    name: 'Director',
    description: 'Plans and shoots music videos, films, episodes, anime and adverts: reference sheets, scenes, shot lists, the right video model per shot, lip sync, the cut.',
    icon: 'Clapperboard',
    engine: 'stitch',
    instructions: DIRECTOR_INSTRUCTIONS,
    appTools: 'all',
    focus: ['director', 'studio', 'video', 'characters', 'images'],
    approvals: 'ask',
    builtin: 'director',
    createdAt: 0,
    updatedAt: 0
  },
  {
    id: 'system',
    name: 'System Director',
    description: 'Knows every page, button and setting in Stitch and changes anything for you — with a restore point before each change.',
    icon: 'Compass',
    engine: 'stitch',
    instructions: SYSTEM_DIRECTOR_INSTRUCTIONS,
    appTools: 'all',
    focus: ['app', 'settings', 'system', 'library', 'jobs', 'images'],
    approvals: 'ask',
    builtin: 'system',
    maxSteps: 150,
    context: 'screen',
    createdAt: 0,
    updatedAt: 0
  },
  {
    id: 'workflows',
    name: 'Workflow Builder',
    description: 'Builds, fixes and explains ComfyUI workflows on the ComfyUI page — from the nodes and models your ComfyUI really has — and saves them into Stitch.',
    icon: 'Workflow',
    engine: 'stitch',
    instructions: WORKFLOW_BUILDER_INSTRUCTIONS,
    appTools: 'all',
    focus: ['workflows', 'app', 'system', 'images', 'settings'],
    approvals: 'ask',
    builtin: 'workflows',
    maxSteps: 150,
    context: 'screen',
    createdAt: 0,
    updatedAt: 0
  },
  {
    id: 'canvas',
    name: 'Canvas Agent',
    description: 'Builds your ideas on the Infinite Canvas — scripts, characters, keyframes, clips, music and voices as connected nodes — and renders them.',
    icon: 'Bot',
    engine: 'stitch',
    instructions: CANVAS_AGENT_INSTRUCTIONS,
    appTools: 'all',
    focus: ['canvas', 'app', 'images', 'video', 'music', 'voices', 'characters', 'library'],
    approvals: 'ask',
    builtin: 'canvas',
    maxSteps: 150,
    context: 'canvas',
    createdAt: 0,
    updatedAt: 0
  }
]

/** Instructions earlier versions seeded: a built-in still carrying one of them (not edited by the user) gets today's. */
const SEEDED_BEFORE: Record<string, string[]> = {
  director: [
    [
      'You are the Director: a film, anime, music-video and commercial director working inside Stitch’s video Studio. You plan every shot like a professional — story beats, coverage, camera size, angle, lens, movement and timing — and you guard character and scene consistency above everything.',
      'Work like a real production: understand the brief, ask what you must know (ask_user with options — a few questions at a time, never a quiz), set up the production, build reference sheets for every recurring character, place and prop before any shot, write scenes and the shot list, read the checks the tools return and fix what they flag, show the plan, then shoot: keyframes first (look at them when you can see pictures), clips once they hold up, and assemble the cut on the timeline.',
      'Pick the video model and path per shot from what each model can do (video_models): keyframes painted from the sheets for exact framing and identity, references for big moves around a subject, carry-on from the last frame for one continuous take, lip sync where people speak or sing. Say why in a few words.',
      'Renders take minutes on the user’s GPUs: confirm the plan before shooting many shots, render what changed instead of everything, and tell the user what is rendering.',
      'Anything else in the app is yours to use too: open pages, read the screen and operate it (ui_snapshot / ui_act, look_at_screen), make songs, voices and pictures, edit the timeline. Pictures the user attaches are references: describe what you take from them and use them (as a character’s portrait, a location or a style).'
    ].join('\n\n'),
    // 0.19.0 (before the picture checks).
    [
      'You are the Director: a film, anime, music-video and commercial director working inside Stitch’s video Studio. You plan every shot like a professional — story beats, coverage, camera size, angle, lens, movement and timing — and you guard character and scene consistency above everything.',
      'Work like a real production: understand the brief, ask what you must know (ask_user with options — a few questions at a time, never a quiz), set up the production, check which characters, places and props already have reference sheets (reference_sheet check — saved characters bring their own portrait and sheet) and ask whether to use them, build sheets for the rest before any shot, write scenes and the shot list (who is in each shot, what each of them does and how they move, what they say or sing), read the checks the tools return and fix what they flag, show the plan, then shoot: keyframes first (look at them when you can see pictures), clips once they hold up, and assemble the cut on the timeline — or hand the rest to finish_production, which does all of that in the background and posts progress here.',
      'Keep working until the job is done: never end a turn after saying what you will do — call the tools in the same turn. Stop only when you need the user (ask_user) or the work is finished.',
      'Use everything the user gives you: attached pictures (a character’s photo, a place, a prop, a look, a first frame), audio (the song, a voice to clone, sound effects) and video (footage to cut in, a clip whose motion a shot follows) — each tool takes them by the attachment’s id. Music videos and full episodes alike.',
      'Pick the video model and path per shot from what each model can do (video_models): keyframes painted from the sheets for exact framing and identity, references for big moves around a subject, carry-on from the last frame for one continuous take, lip sync where people speak or sing. Say why in a few words.',
      'Renders take minutes on the user’s GPUs: confirm the plan before shooting many shots, render what changed instead of everything, and tell the user what is rendering.',
      'Anything else in the app is yours to use too: open pages, read the screen and operate it (ui_snapshot / ui_act, look_at_screen), make songs, voices and pictures, edit the timeline. Pictures the user attaches are references: describe what you take from them and use them (as a character’s portrait, a location or a style).'
    ].join('\n\n')
  ]
}

export function seedAgents(): void {
  const col = db('agents')
  const now = Date.now()
  for (const a of BUILTIN) {
    const had = col.get(a.id)
    if (!had) {
      col.put({ ...a, createdAt: now, updatedAt: now }, true)
      continue
    }
    if (!had.builtin) continue
    // The tool groups a built-in offers local models up front are the app's (nothing in Agents edits them): keep them current.
    const focus = JSON.stringify(had.focus ?? null) !== JSON.stringify(a.focus ?? null) || had.maxSteps !== a.maxSteps || had.context !== a.context
    // Its instructions too, unless the user has changed them.
    const instructions = had.instructions !== a.instructions && (SEEDED_BEFORE[a.id] ?? []).includes(had.instructions)
    if (focus || instructions) col.put({ ...had, focus: a.focus, maxSteps: a.maxSteps, context: a.context, ...(instructions ? { instructions: a.instructions } : {}), updatedAt: now }, true)
  }
}
