// App tools: the rest of the music studio — the player's controls, playlists, music workspaces, song details
// (style, lyrics, pin, dislike, public, workspace), restoring from the trash, saved lyrics and styles, exporting a
// song to a file, and the DAW (`daw`: its Studio Agent's own tools on a project, which it opens first).
import { nanoid } from 'nanoid'
import { AudioLines, Disc3, FileAudio, ListMusic, NotebookPen, SlidersVertical, Undo2 } from 'lucide-react'
import type { MusicSaved, Playlist, Song } from '@shared/music'
import type { ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { db } from '@/stores/db'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, list, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { need } from './media-util'

const ask = (error: string): ReturnType<typeof ok> => ({ text: JSON.stringify({ ok: false, needsConfirmation: true, error }) })

function byName<T extends { id: ID }>(all: T[], ref: unknown, name: (x: T) => string): T | undefined {
  const r = str(ref).trim()
  if (!r) return undefined
  const n = r.toLowerCase()
  return all.find((x) => x.id === r) ?? all.find((x) => name(x).toLowerCase() === n) ?? all.find((x) => name(x).toLowerCase().includes(n))
}

const findSong = (ref: unknown): Song | undefined => byName(db.all('songs'), ref, (s) => s.title)
const findSongs = (refs: unknown): { songs: Song[]; unknown: string[] } => {
  const songs: Song[] = []
  const unknown: string[] = []
  for (const r of list(refs)) {
    const s = findSong(r)
    if (s && !songs.includes(s)) songs.push(s)
    else if (!s) unknown.push(r)
  }
  return { songs, unknown }
}

const player = async (): Promise<typeof import('@/features/music/player/store')> => import('@/features/music/player/store')

export const tools: AppTool[] = [
  {
    spec: {
      name: 'player',
      group: 'music',
      description:
        'The music player: status (what’s playing, position, queue), next, previous, pause, resume, seek (seconds), volume (0–100), mute / unmute, shuffle (on / off), repeat (off / all / one), queue (songs next or at the end), remove (a queue position), clear_upcoming. play_song starts songs; pause_music pauses.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'next', 'previous', 'pause', 'resume', 'seek', 'volume', 'mute', 'unmute', 'shuffle', 'repeat', 'queue', 'remove', 'clear_upcoming'] },
          seconds: { type: 'number' },
          volume: { type: 'number', description: '0–100.' },
          on: { type: 'boolean', description: 'shuffle.' },
          repeat: { type: 'string', enum: ['off', 'all', 'one'] },
          songs: { type: 'array', items: { type: 'string' }, description: 'queue: song ids or titles.' },
          where: { type: 'string', enum: ['next', 'end'], description: 'queue: default end.' },
          position: { type: 'number', description: 'remove: 1-based queue position.' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Working the player', done: 'Worked the player', icon: Disc3, detail: 'action' },
    async run(args) {
      await need('songs')
      const { usePlayer, currentTime } = await player()
      const p = usePlayer.getState()
      const action = str(args.action)
      const status = (): Record<string, unknown> => {
        const s = usePlayer.getState()
        const cur = s.queue[s.index] ? db.get('songs', s.queue[s.index]) : undefined
        return {
          now: cur ? { title: cur.title, id: cur.id } : 'nothing',
          state: s.playing ? 'playing' : 'paused',
          at: `${Math.round(currentTime())} s`,
          volume: Math.round(s.volume * 100),
          ...(s.muted ? { muted: true } : {}),
          shuffle: s.shuffle,
          repeat: s.repeat,
          ...(s.radio ? { radio: s.radio.title } : {}),
          up_next: s.queue.slice(s.index + 1, s.index + 8).map((id) => db.get('songs', id)?.title ?? id),
          queue_length: s.queue.length
        }
      }
      switch (action) {
        case 'status':
          return ok(status())
        case 'next':
          p.next()
          break
        case 'previous':
          p.prev()
          break
        case 'pause':
          p.pause()
          break
        case 'resume':
          p.resume()
          break
        case 'seek':
          p.seek(num(args.seconds, 0, 86400, 0))
          break
        case 'volume':
          p.setVolume(num(args.volume, 0, 100, 80) / 100)
          break
        case 'mute':
        case 'unmute':
          if (p.muted !== (action === 'mute')) p.toggleMute()
          break
        case 'shuffle':
          if (p.shuffle !== bool(args.on, !p.shuffle)) p.toggleShuffle()
          break
        case 'repeat': {
          const want = ['off', 'all', 'one'].includes(str(args.repeat)) ? str(args.repeat) : undefined
          for (let i = 0; i < 3 && want && usePlayer.getState().repeat !== want; i++) usePlayer.getState().cycleRepeat()
          break
        }
        case 'queue': {
          const { songs, unknown } = findSongs(args.songs)
          if (!songs.length) return fail('queue needs songs (ids or titles).')
          p.enqueue(
            songs.map((s) => s.id),
            str(args.where) === 'next' ? 'next' : 'end'
          )
          return ok({ queued: songs.map((s) => s.title), ...(unknown.length ? { not_found: unknown } : {}), ...status() })
        }
        case 'remove': {
          const i = Math.round(num(args.position, 1, p.queue.length || 1, 0)) - 1
          if (i < 0 || i >= p.queue.length) return fail('position is a 1-based place in the queue.')
          p.removeAt(i)
          break
        }
        case 'clear_upcoming':
          p.clearUpcoming()
          break
        default:
          return fail('Unknown action.')
      }
      return ok(status())
    }
  },
  {
    spec: {
      name: 'playlist',
      group: 'music',
      description: 'Playlists: list, get (its songs), create (with songs), rename, add (songs), remove (songs), reorder (the full new order), play (from the top), or delete (asks first; the songs stay). add_to_playlist does add too.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'rename', 'add', 'remove', 'reorder', 'play', 'delete'] },
          playlist: { type: 'string', description: 'Name or id ("Liked songs" plays your liked songs).' },
          name: { type: 'string', description: 'create / rename.' },
          songs: { type: 'array', items: { type: 'string' }, description: 'Song ids or titles.' },
          confirm: { type: 'boolean' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on a playlist', done: 'Worked on a playlist', icon: ListMusic, detail: 'action' },
    async run(args, ctx) {
      await need('songs', 'playlists')
      const action = str(args.action)
      const all = db.all('playlists')
      const brief = (p: Playlist): Record<string, unknown> => ({ id: p.id, name: p.name, songs: p.songIds.length })
      if (action === 'list') return ok({ playlists: all.map(brief), liked: db.all('songs').filter((s) => s.liked && !s.trashedAt).length })
      if (action === 'create') {
        const { songs, unknown } = findSongs(args.songs)
        const now = Date.now()
        const p = await db.put('playlists', { id: nanoid(10), name: str(args.name).trim() || 'New playlist', songIds: songs.map((s) => s.id), createdAt: now, updatedAt: now })
        return ok({ created: brief(p), ...(unknown.length ? { not_found: unknown } : {}) })
      }
      if (action === 'play' && /^liked( songs)?$/i.test(str(args.playlist).trim())) {
        const liked = db.all('songs').filter((s) => s.liked && !s.trashedAt && s.status === 'done')
        if (!liked.length) return fail('No liked songs yet.')
        ;(await player()).usePlayer.getState().play(liked.map((s) => s.id), 0)
        return ok({ playing: 'Liked songs', songs: liked.length })
      }
      const p = byName(all, args.playlist, (x) => x.name)
      if (!p) return fail(`No playlist "${str(args.playlist)}".`, { playlists: all.map((x) => x.name) })
      const titles = (ids: ID[]): string[] => ids.map((id) => db.get('songs', id)?.title ?? id)
      switch (action) {
        case 'get':
          return ok({ ...brief(p), songs: p.songIds.map((id, i) => ({ n: i + 1, id, title: db.get('songs', id)?.title ?? '(gone)' })) })
        case 'rename': {
          const name = str(args.name).trim()
          if (!name) return fail('rename needs name.')
          await db.patch('playlists', p.id, { name, updatedAt: Date.now() })
          return ok({ renamed: p.name, to: name })
        }
        case 'add':
        case 'remove':
        case 'reorder': {
          const { songs, unknown } = findSongs(args.songs)
          if (!songs.length) return fail(`${action} needs songs.`)
          const ids = songs.map((s) => s.id)
          const next = action === 'add' ? [...p.songIds, ...ids.filter((id) => !p.songIds.includes(id))] : action === 'remove' ? p.songIds.filter((id) => !ids.includes(id)) : [...ids, ...p.songIds.filter((id) => !ids.includes(id))]
          await db.patch('playlists', p.id, { songIds: next, updatedAt: Date.now() })
          return ok({ playlist: p.name, songs: titles(next), ...(unknown.length ? { not_found: unknown } : {}) })
        }
        case 'play': {
          const ids = p.songIds.filter((id) => db.get('songs', id)?.status === 'done')
          if (!ids.length) return fail(`${p.name} has no playable songs.`)
          ;(await player()).usePlayer.getState().play(ids, 0)
          return ok({ playing: p.name, songs: ids.length })
        }
        case 'delete':
          if (!confirmed(args, ctx, 'unsafe')) return ask(`Deleting the playlist ${p.name} (${p.songIds.length} songs — the songs stay in the library). Ask the user; call again with confirm: true after a yes.`)
          await db.remove('playlists', p.id)
          return ok({ deleted: p.name })
      }
      return fail('Unknown action.')
    }
  },
  {
    spec: {
      name: 'music_workspace',
      group: 'music',
      description: 'Music workspaces (folders for songs; Create puts new songs in the current one): list, create, rename, select (make it the one Create uses), move (songs into it), open, or delete (asks first; its songs move to the default workspace).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'rename', 'select', 'move', 'open', 'delete'] },
          workspace: { type: 'string', description: 'Name or id.' },
          name: { type: 'string' },
          songs: { type: 'array', items: { type: 'string' }, description: 'move: song ids or titles.' },
          confirm: { type: 'boolean' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on a music workspace', done: 'Worked on a music workspace', icon: AudioLines, detail: 'action' },
    async run(args, ctx) {
      await need('songs', 'musicSpaces')
      const action = str(args.action)
      const all = db.all('musicSpaces')
      const count = (id: ID): number => db.all('songs').filter((s) => s.workspaceId === id && !s.trashedAt).length
      if (action === 'list') {
        const { useCreateDraft } = await import('@/features/music/create/draft')
        const cur = useCreateDraft.getState().draft.workspaceId
        return ok({ workspaces: all.map((w) => ({ id: w.id, name: w.name, songs: count(w.id), ...(w.id === cur ? { current: true } : {}) })) })
      }
      if (action === 'create') {
        const now = Date.now()
        const w = await db.put('musicSpaces', { id: nanoid(10), name: str(args.name).trim() || 'New workspace', createdAt: now, updatedAt: now })
        return ok({ created: { id: w.id, name: w.name } })
      }
      const w = byName(all, args.workspace, (x) => x.name)
      if (!w) return fail(`No workspace "${str(args.workspace)}".`, { workspaces: all.map((x) => x.name) })
      switch (action) {
        case 'rename': {
          const name = str(args.name).trim()
          if (!name) return fail('rename needs name.')
          await db.patch('musicSpaces', w.id, { name, updatedAt: Date.now() })
          return ok({ renamed: w.name, to: name })
        }
        case 'select': {
          const { selectWorkspace } = await import('@/features/music/library/workspaces')
          selectWorkspace(w.id)
          return ok({ current: w.name })
        }
        case 'move': {
          const { songs, unknown } = findSongs(args.songs)
          if (!songs.length) return fail('move needs songs.')
          for (const s of songs) await db.patch('songs', s.id, { workspaceId: w.id, updatedAt: Date.now() })
          return ok({ moved: songs.map((s) => s.title), to: w.name, ...(unknown.length ? { not_found: unknown } : {}) })
        }
        case 'open':
          return navigateApp(`/studio/music/library/workspaces/${w.id}`) ? ok({ opened: w.name }) : fail('No Stitch window is showing pages.')
        case 'delete': {
          if (!confirmed(args, ctx, 'caution')) return ask(`Deleting the workspace ${w.name} (its ${count(w.id)} songs move to the default workspace). Ask the user; call again with confirm: true after a yes.`)
          const { deleteWorkspace } = await import('@/features/music/library/ops')
          await deleteWorkspace(w.id)
          return ok({ deleted: w.name })
        }
      }
      return fail('Unknown action.')
    }
  },
  {
    spec: {
      name: 'edit_song',
      group: 'music',
      description: 'Change a song’s details: title, style, lyrics, pinned, disliked, public (the “public” label), or move it to a music workspace. (song_action makes new versions; rename_song only renames.)',
      parameters: {
        type: 'object',
        properties: {
          song: { type: 'string', description: 'Song id or title.' },
          title: { type: 'string' },
          style: { type: 'string' },
          lyrics: { type: 'string' },
          pinned: { type: 'boolean' },
          disliked: { type: 'boolean' },
          public: { type: 'boolean' },
          workspace: { type: 'string', description: 'Workspace name or id.' }
        },
        required: ['song']
      }
    },
    ui: { running: 'Editing a song', done: 'Edited a song', icon: NotebookPen, detail: 'song' },
    async run(args) {
      await need('songs', 'musicSpaces')
      const s = findSong(args.song)
      if (!s) return fail(`No song "${str(args.song)}".`)
      const patch: Partial<Song> = {}
      if (str(args.title).trim()) patch.title = str(args.title).trim()
      if (args.style !== undefined) patch.style = str(args.style)
      if (args.lyrics !== undefined) patch.lyrics = str(args.lyrics)
      if (args.pinned !== undefined) patch.pinned = bool(args.pinned)
      if (args.disliked !== undefined) {
        patch.disliked = bool(args.disliked)
        if (patch.disliked) patch.liked = false
      }
      if (args.public !== undefined) patch.public = bool(args.public)
      if (args.workspace !== undefined) {
        const w = byName(db.all('musicSpaces'), args.workspace, (x) => x.name)
        if (!w) return fail(`No workspace "${str(args.workspace)}".`)
        patch.workspaceId = w.id
      }
      if (!Object.keys(patch).length) return fail('Nothing to change.')
      await db.patch('songs', s.id, { ...patch, updatedAt: Date.now() })
      return ok({ song: patch.title ?? s.title, changed: Object.keys(patch) })
    }
  },
  {
    spec: {
      name: 'restore_songs',
      group: 'music',
      description: 'Bring songs back from the music library’s Trash (by id or title; list_songs with trash shows them).',
      parameters: { type: 'object', properties: { songs: { type: 'array', items: { type: 'string' } } }, required: ['songs'] }
    },
    ui: { running: 'Restoring songs', done: 'Restored songs', icon: Undo2 },
    async run(args) {
      await need('songs')
      const { songs, unknown } = findSongs(args.songs)
      const trashed = songs.filter((s) => s.trashedAt)
      if (!trashed.length) return fail('None of those songs are in the trash.', unknown.length ? { not_found: unknown } : {})
      for (const s of trashed) await db.patch('songs', s.id, { trashedAt: undefined, updatedAt: Date.now() })
      return ok({ restored: trashed.map((s) => s.title) })
    }
  },
  {
    spec: {
      name: 'saved_lyrics',
      group: 'music',
      description: 'The music library’s saved Lyrics and Styles (reusable text for Create): list, save (title + text), update, delete (asks first).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'save', 'update', 'delete'] },
          kind: { type: 'string', enum: ['lyrics', 'style'] },
          item: { type: 'string', description: 'update / delete: id or title.' },
          title: { type: 'string' },
          text: { type: 'string' },
          confirm: { type: 'boolean' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on saved lyrics', done: 'Worked on saved lyrics', icon: NotebookPen, detail: 'action' },
    async run(args, ctx) {
      await need('musicSaved')
      const action = str(args.action)
      const kind = str(args.kind) === 'style' ? 'style' : 'lyrics'
      const all = db.all('musicSaved')
      if (action === 'list') return ok({ items: all.filter((x) => !args.kind || x.kind === kind).map((x) => ({ id: x.id, kind: x.kind, title: x.title, text: x.text.length > 160 ? `${x.text.slice(0, 159)}…` : x.text })) })
      if (action === 'save') {
        const text = str(args.text).trim()
        if (!text) return fail('save needs text.')
        const now = Date.now()
        const item: MusicSaved = { id: nanoid(10), kind, title: str(args.title).trim() || text.split('\n')[0].slice(0, 40), text, createdAt: now, updatedAt: now }
        await db.put('musicSaved', item)
        return ok({ saved: { id: item.id, kind, title: item.title } })
      }
      const it = byName(all, args.item, (x) => x.title)
      if (!it) return fail(`No saved ${kind} "${str(args.item)}".`)
      if (action === 'update') {
        await db.patch('musicSaved', it.id, { ...(str(args.title).trim() ? { title: str(args.title).trim() } : {}), ...(args.text !== undefined ? { text: str(args.text) } : {}), updatedAt: Date.now() })
        return ok({ updated: it.title })
      }
      if (action === 'delete') {
        if (!confirmed(args, ctx, 'unsafe')) return ask(`Deleting the saved ${it.kind} “${it.title}”. Ask the user; call again with confirm: true after a yes.`)
        await db.remove('musicSaved', it.id)
        return ok({ deleted: it.title })
      }
      return fail('Unknown action.')
    }
  },
  {
    spec: {
      name: 'export_song',
      group: 'music',
      description: 'Save a song as a file — mp3 (320k, with title, artist, lyrics and artwork), wav, flac, or a song video (mp4: artwork + waveform) — into the library’s exports folder. Returns the file path.',
      parameters: { type: 'object', properties: { song: { type: 'string' }, format: { type: 'string', enum: ['mp3', 'wav', 'flac', 'video'] } }, required: ['song', 'format'] }
    },
    ui: { running: 'Exporting a song', done: 'Exported a song', icon: FileAudio, detail: 'format' },
    async run(args) {
      await need('songs', 'assets')
      const s = findSong(args.song)
      if (!s) return fail(`No song "${str(args.song)}".`)
      if (s.status !== 'done' || !s.assetId) return fail(`${s.title} isn’t finished yet.`)
      const format = (['mp3', 'wav', 'flac', 'video'].includes(str(args.format)) ? str(args.format) : 'mp3') as 'mp3' | 'wav' | 'flac' | 'video'
      const base = s.title.replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').trim() || 'song'
      if (format === 'video') {
        const video = await invoke('music:video', s.id)
        const dest = await invoke('remote:savePath', `${base}.mp4`)
        await invoke('assets:copyTo', video.id, dest)
        return ok({ file: dest, video_asset: video.id }, { assets: [video.id] })
      }
      const dest = await invoke('remote:savePath', `${base}.${format}`)
      await invoke('music:convert', s.assetId, format, dest)
      return ok({ file: dest })
    }
  },
  {
    spec: {
      name: 'daw',
      group: 'music',
      description:
        'The DAW (multitrack music projects). tool "list_projects" / "new_project" (name) / "list_tools"; any other tool runs the DAW Studio Agent’s own tools on a project (it’s opened on screen first): get_project, add_track, update_track, remove_track, add_effect, update_effect, remove_effect, list_effect_types, set_tempo, set_loop, move_clip, split_clip, delete_clips, add_midi_clip, generate_audio, create_plugin, transport, undo. args are that tool’s arguments (list_tools shows them).',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'DAW project name or id (default: the one open).' },
          tool: { type: 'string' },
          args: { type: 'object' },
          name: { type: 'string', description: 'new_project: its name.' },
          approved: { type: 'boolean', description: 'generate_audio in chats that ask first: only after the user agreed.' }
        },
        required: ['tool']
      }
    },
    ui: { running: 'Working in the DAW', done: 'Worked in the DAW', icon: SlidersVertical, detail: 'tool' },
    async run(args, ctx) {
      await need('dawProjects', 'songs', 'assets')
      const tool = str(args.tool).trim()
      const all = db.all('dawProjects')
      if (tool === 'list_projects') return ok({ projects: all.sort((a, b) => b.updatedAt - a.updatedAt).map((p) => ({ id: p.id, name: p.name, tracks: p.tracks.length, bpm: p.bpm })) })
      if (tool === 'new_project') {
        const { newDawProject } = await import('@/features/music/daw/open')
        const id = await newDawProject(str(args.name) || undefined)
        return ok({ project: id, note: 'Made. Other daw tools open it.' })
      }
      const mod = await import('@/features/music/daw/agent/tools')
      if (tool === 'list_tools') return ok({ tools: mod.AGENT_TOOLS.map((t) => ({ name: t.name, does: t.description, args: Object.keys((t.parameters as { properties?: object }).properties ?? {}) })) })
      if (!mod.TOOL_NAMES.has(tool)) return fail(`No DAW tool "${tool}". daw { tool: "list_tools" } lists them.`)
      if (tool === 'generate_audio' && ctx.chatId && db.get('chats', ctx.chatId)?.askBeforeGenerating && args.approved !== true)
        return ask('This chat asks before generating: describe the sound you’d make and ask the user; if they agree, call again with approved: true.')
      const { useDaw } = await import('@/features/music/daw/store')
      const openId = useDaw.getState().project?.id
      const want = str(args.project).trim()
      const p = want ? byName(all, want, (x) => x.name) : openId ? db.get('dawProjects', openId) : undefined
      if (!p) return fail(want ? `No DAW project "${want}".` : 'No DAW project is open — name one (daw { tool: "list_projects" }).')
      if (useDaw.getState().project?.id !== p.id) {
        if (!navigateApp(`/studio/music/project/${p.id}`)) return fail('No Stitch window is showing pages.')
        for (let i = 0; i < 60 && useDaw.getState().project?.id !== p.id; i++) await new Promise((r) => setTimeout(r, 150))
        if (useDaw.getState().project?.id !== p.id) return fail('The DAW didn’t open the project in time — try again.')
      }
      const out = await mod.runTool(tool, (args.args && typeof args.args === 'object' ? args.args : {}) as Record<string, unknown>, { projectId: p.id, llm: ctx.llm, onJobs: ctx.onJobs, signal: ctx.signal })
      return { text: out.result, ...(out.ok ? {} : { isError: true }) }
    }
  }
]
