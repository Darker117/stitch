// App tools for the Infinite Canvas (`@shared/canvas`, `features/canvas/`): canvases (list, create, open, read, rename,
// delete), editing one with the Canvas Agent's operations (add / update / remove nodes, connect them, group), running
// nodes (renders through the queue; text with a language model; speech in a voice), and the models each kind of node
// can use. Chat, voice chat and harnesses reach the canvas through these; the Canvas Agent lives on them.
import { Bot, LayoutGrid, Play, Shapes } from 'lucide-react'
import { nanoid } from 'nanoid'
import { applyOperations, describeCanvas, modeFor, VIDEO_MODE_LABEL, videoModes, type CanvasDoc, type CanvasOperation } from '@shared/canvas'
import type { AppToolResult } from '@shared/agents'
import type { GenJob, ID } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, failed, list, lookup, ok, shouldWait, str, WAIT_PARAM, followJobs, renderResult } from '../helpers'
import type { AppTool, AppToolContext } from '../types'

const canvasStore = (): Promise<typeof import('@/features/canvas/store')> => import('@/features/canvas/store')

/** The canvas a call means: the one named, else its conversation's, else the open one. */
async function target(args: Record<string, unknown>, ctx: AppToolContext): Promise<CanvasDoc | undefined> {
  await loadCollection('canvases')
  const all = db.all('canvases')
  const ref = str(args.canvas)
  if (ref) return lookup(all, ref, (c) => c.title)
  const { canvasOfChat } = await import('@/features/canvas/agent/context')
  const mine = ctx.chatId ? canvasOfChat(ctx.chatId) : undefined
  if (mine) return mine
  const { useCanvas, docNow } = await canvasStore()
  return useCanvas.getState().id ? docNow() : undefined
}

const NO_CANVAS = 'No canvas — name one (canvas: its id or title), or create one with canvas action create.'

const canvasTool: AppTool = {
  spec: {
    name: 'canvas',
    group: 'canvas',
    core: true,
    description: [
      'Infinite Canvas projects (the creation page that replaced Generate’s pictures and video: nodes that make text, pictures, clips and sound, connected).',
      'list = every canvas. create = a new one ({ title }, opened unless open: false). open = show it ({ canvas }). read = its nodes, what each holds, its connections ({ canvas }; default: this conversation’s canvas, else the open one). rename ({ canvas, title }). delete ({ canvas }) moves it to the Trash — ask the user first and call again with confirm: true.'
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'open', 'read', 'rename', 'delete'], description: 'Default read.' },
        canvas: { type: 'string', description: 'A canvas id or title.' },
        title: { type: 'string', description: 'create / rename.' },
        open: { type: 'boolean', description: 'create: open it (default yes).' },
        confirm: { type: 'boolean', description: 'delete: true only after the user said yes.' }
      }
    }
  },
  ui: { running: 'Working on the canvas', done: 'Worked on the canvas', icon: LayoutGrid, detail: 'action' },
  run: async (args, ctx) => {
    try {
      const action = str(args.action) || 'read'
      await loadCollection('canvases')
      if (action === 'list') {
        const all = db.all('canvases').sort((a, b) => b.updatedAt - a.updatedAt)
        return ok({ canvases: all.map((c) => ({ id: c.id, title: c.title, nodes: c.nodes.length, updated: new Date(c.updatedAt).toISOString() })) })
      }
      if (action === 'create') {
        const store = await canvasStore()
        const id = await store.createCanvas(str(args.title) || 'Untitled Canvas')
        // the conversation that made it works on it
        if (ctx.chatId) await db.update('canvases', id, (c) => ({ ...c, agentChats: [ctx.chatId!], agentChat: ctx.chatId }))
        if (bool(args.open, true)) navigateApp(`/canvas/${id}`)
        return ok({ canvas: id, opened: bool(args.open, true) })
      }
      const doc = await target(args, ctx)
      if (!doc) return fail(NO_CANVAS)
      if (action === 'open') {
        navigateApp(`/canvas/${doc.id}`)
        return ok({ opened: doc.id, title: doc.title })
      }
      if (action === 'rename') {
        const title = str(args.title).trim()
        if (!title) return fail('title: the new name.')
        const store = await canvasStore()
        if (store.useCanvas.getState().id === doc.id) store.setTitle(title)
        else await db.update('canvases', doc.id, (c) => ({ ...c, title: title.slice(0, 120), updatedAt: Date.now() }))
        return ok({ renamed: doc.id, title })
      }
      if (action === 'delete') {
        if (!confirmed(args, ctx, 'caution')) return fail(`Ask the user before deleting “${doc.title}” (${doc.nodes.length} nodes; it goes to the Trash), then call again with confirm: true.`)
        await (await canvasStore()).deleteCanvas(doc.id)
        return ok({ deleted: doc.id, note: 'It’s in the Trash.' })
      }
      const store = await canvasStore()
      const selected = store.useCanvas.getState().id === doc.id ? store.selectedIds() : []
      return ok({ canvas: doc.id, title: doc.title, description: describeCanvas(doc, selected) })
    } catch (err) {
      return failed(err)
    }
  }
}

const OP_SCHEMA = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['add_node', 'add_connection', 'update_node', 'remove_node', 'remove_connection', 'group'] },
    node_type: { type: 'string', enum: ['text', 'image', 'video', 'audio', 'script'], description: 'add_node.' },
    client_id: { type: 'string', description: 'add_node: your name for it, to connect it in the same batch (e.g. "hero").' },
    node_id: { type: 'string', description: 'update_node / remove_node: the node (id, client_id or label).' },
    label: { type: 'string' },
    content: { type: 'string', description: 'Text nodes: their writing.' },
    prompt: { type: 'string', description: 'Media nodes: what to make. Point at connected pictures as @image1, @image2… in connection order.' },
    recipe_id: { type: 'string', description: 'The model (canvas_models); default = the first installed one of its kind.' },
    params: { type: 'object', description: 'The model’s settings, e.g. { aspect: "16:9" }, { duration: 6 }, { videoQuality: "best" }.' },
    mode: { type: 'string', enum: ['text', 'frames', 'reference', 'refvideo', 'extend', 'edit'], description: 'Video nodes: Text to Video, Frames to Video (First / Last Frame wired in), Reference to Video, Reference Video to Video, Video Extend (a clip wired in), Video Edit (a clip wired in, recipe_id "ditto-edit", the prompt says what to change — "Make it snowy").' },
    audio_mode: { type: 'string', enum: ['music', 'sound', 'voice'], description: 'Audio nodes.' },
    count: { type: 'number', description: 'Image nodes: pictures per run (1–10).' },
    asset_id: { type: 'string', description: 'add_node: put an existing library picture / clip / sound in it.' },
    source: { type: 'string', description: 'add_connection / remove_connection: from this node (id, client_id or label).' },
    target: { type: 'string', description: 'add_connection / remove_connection: into this node.' },
    role: { type: 'string', enum: ['first', 'last', 'reference'], description: 'add_connection of a picture into a video: its First Frame, Last Frame or a Reference.' },
    order: { type: 'number', description: 'add_connection: its place among the node’s pictures / prompts (1 = @image1).' },
    node_ids: { type: 'array', items: { type: 'string' }, description: 'group: the nodes to put in a group.' }
  },
  required: ['op']
}

const canvasEdit: AppTool = {
  spec: {
    name: 'canvas_edit',
    group: 'canvas',
    core: true,
    description: [
      'Change a canvas in one batch of operations, applied in order: add_node (text / image / video / audio / script; with its content or prompt, model, settings — new nodes are laid out below what is there, left to right), add_connection (source → target: writing becomes part of the prompt, pictures become references @image1… in order, a picture into a video can be its First / Last Frame), update_node, remove_node, remove_connection, group.',
      'Give new nodes a client_id to connect them in the same batch. Nodes are referred to by id, client_id or label. It doesn’t render anything — run nodes with canvas_run. Removing the user’s nodes needs their yes (confirm: true).'
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        canvas: { type: 'string', description: 'A canvas id or title (default: this conversation’s, else the open one).' },
        operations: { type: 'array', items: OP_SCHEMA },
        confirm: { type: 'boolean', description: 'true only after the user agreed to remove their nodes.' }
      },
      required: ['operations']
    }
  },
  ui: { running: 'Building on the canvas', done: 'Built on the canvas', icon: Shapes },
  run: async (args, ctx) => {
    try {
      const doc = await target(args, ctx)
      if (!doc) return fail(NO_CANVAS)
      const ops = (Array.isArray(args.operations) ? args.operations : []) as CanvasOperation[]
      if (!ops.length) return fail('operations: what to add, connect, change or remove.')
      const removes = ops.filter((o) => o.op === 'remove_node')
      const theirs = removes.filter((o) => !doc.nodes.find((n) => n.id === o.node_id || n.data.label === o.node_id)?.data.agentPlaced)
      if (theirs.length && !confirmed(args, ctx, 'caution')) return fail(`Removing ${theirs.length} of the user’s nodes needs their yes — ask, then call again with confirm: true.`)
      const key = `agent:${ctx.chatId ?? 'tool'}:${nanoid(8)}`
      const store = await canvasStore()
      let added: ID[]
      let problems: string[]
      let ids: Record<string, ID>
      if (store.useCanvas.getState().id === doc.id) {
        const r = store.applyOps(ops, key)
        ;({ added, problems, ids } = r)
        // the view goes to what was made (Loova)
        if (added.length) window.dispatchEvent(new CustomEvent('stitch:canvas-locate', { detail: added[added.length - 1] }))
      } else {
        const r = applyOperations(doc, ops, key)
        await db.put('canvases', { ...r.doc, updatedAt: Date.now() })
        ;({ added, problems, ids } = r)
      }
      const now = store.useCanvas.getState().id === doc.id ? store.docNow() : db.get('canvases', doc.id)!
      const lines = describeCanvas(now).split('\n').filter((l) => !l.includes(' → ') && added.some((id) => l.startsWith(`- ${id} `)))
      return ok({ canvas: doc.id, added: lines, ids, ...(problems.length ? { problems } : {}), next: added.length ? 'Run the nodes that should render with canvas_run (upstream first).' : undefined })
    } catch (err) {
      return failed(err)
    }
  }
}

const canvasRun: AppTool = {
  spec: {
    name: 'canvas_run',
    group: 'canvas',
    core: true,
    generative: true,
    description:
      'Run canvas nodes: pictures, clips and music / sounds render on the user’s GPUs (they land on their node), Text nodes write with a language model, voice nodes speak. Run upstream nodes first — a clip needs its keyframe made — and wait for them when later nodes use their results. A group id runs every node in it, upstream first.',
    parameters: {
      type: 'object',
      properties: {
        canvas: { type: 'string', description: 'A canvas id or title (default: this conversation’s, else the open one).' },
        nodes: { type: 'array', items: { type: 'string' }, description: 'Node ids, client ids or labels (or a group id).' },
        ...WAIT_PARAM
      },
      required: ['nodes']
    }
  },
  ui: { running: 'Rendering canvas nodes', done: 'Rendered canvas nodes', icon: Play },
  run: async (args, ctx): Promise<AppToolResult> => {
    try {
      const doc = await target(args, ctx)
      if (!doc) return fail(NO_CANVAS)
      const store = await canvasStore()
      const open = store.useCanvas.getState().id
      if (open && open !== doc.id) return fail(`Another canvas is open (${store.useCanvas.getState().title}). Open “${doc.title}” first (canvas action open), then run.`)
      if (!open) await store.openCanvas(doc.id)
      const { runNode, runGroup, canRun } = await import('@/features/canvas/run')
      const cur = store.docNow()
      const wanted = list(args.nodes)
        .map((ref) => cur.nodes.find((n) => n.id === ref) ?? cur.nodes.find((n) => n.data.label.toLowerCase() === ref.toLowerCase()))
        .filter((n): n is NonNullable<typeof n> => !!n)
      if (!wanted.length) return fail('nodes: none of those are on the canvas (use ids from canvas action read).')
      const started: ID[] = []
      const skipped: string[] = []
      for (const n of wanted) {
        if (n.type === 'group') {
          await runGroup(n.id)
          continue
        }
        const why = canRun(n)
        if (why) {
          skipped.push(`${n.data.label}: ${why}`)
          continue
        }
        await runNode(n.id)
        started.push(...(store.nodeData(n.id)?.run?.jobIds ?? []))
      }
      const jobs = started.map((id) => useGen.getState().jobs[id]).filter((j): j is GenJob => !!j)
      const r = await followJobs(jobs, ctx, { wait: shouldWait(args, ctx) })
      return renderResult(r, { ran: wanted.map((n) => n.id), ...(skipped.length ? { skipped } : {}) })
    } catch (err) {
      return failed(err)
    }
  }
}

const canvasModels: AppTool = {
  spec: {
    name: 'canvas_models',
    group: 'canvas',
    description: 'The models canvas nodes can use, by kind (image / video / audio): installed or not, what each takes (references, first / last frame, a reference clip, a voice guide), video modes, and its main settings (aspect ratios, durations, quality).',
    parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['image', 'video', 'audio'] } } }
  },
  ui: { running: 'Looking at models', done: 'Looked at models', icon: Bot },
  run: async (args) => {
    const kind = str(args.kind)
    const recipes = useGen.getState().recipes.filter((r) => (kind ? r.kind === kind : ['image', 'video', 'audio'].includes(r.kind)))
    return ok({
      models: recipes.map((r) => {
        const p = (k: string) => r.params.find((x) => x.key === k)
        const takes = [
          r.params.some((x) => x.type === 'images') && `up to ${r.params.find((x) => x.type === 'images')?.maxItems ?? 8} reference pictures`,
          p('firstFrame') && 'a first frame',
          p('lastFrame') && 'a last frame',
          p('refVideo') && 'a reference clip',
          p('voiceGuide') && 'a voice guide',
          r.params.some((x) => x.type === 'audio') && r.kind === 'audio' && 'a source sound'
        ].filter(Boolean)
        return {
          id: r.id,
          name: r.name,
          kind: r.kind,
          installed: !!r.available,
          ...(takes.length ? { takes } : {}),
          ...(r.kind === 'video' ? { modes: videoModes(r).map((m) => VIDEO_MODE_LABEL[m]), default_mode: VIDEO_MODE_LABEL[modeFor(r, undefined)] } : {}),
          ...(p('aspect')?.options ? { aspects: p('aspect')!.options!.map((o) => o.value) } : {}),
          ...(p('duration') ? { duration: { min: p('duration')!.min, max: p('duration')!.max, default: p('duration')!.default } } : {})
        }
      })
    })
  }
}

export const tools: AppTool[] = [canvasTool, canvasEdit, canvasRun, canvasModels]

export const guide = (): string =>
  'Pictures and clips made by hand live on the Infinite Canvas (/canvas): build them there with canvas_edit (nodes + connections) and render with canvas_run — or use generate_image / generate_video for a quick one-off in chat.'

