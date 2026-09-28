// Add a caption / title card to a Studio timeline. Permissions: db:read:timelines, db:write:timelines.
const Y = { top: 0.14, center: 0.5, bottom: 0.82 }

function id() {
  return Math.random().toString(36).slice(2, 12)
}

async function run(args, stitch) {
  const text = String(args.text || '').trim()
  if (!text) return { ok: false, error: 'No caption text.' }
  const all = await stitch.db.list('timelines')
  if (!all.length) return { ok: false, error: 'There are no Studio timelines yet.' }
  const want = String(args.timeline || '').trim().toLowerCase()
  const t = want ? all.find((x) => x.name.toLowerCase() === want) || all.find((x) => x.name.toLowerCase().includes(want)) : all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (!t) return { ok: false, error: `No timeline called "${args.timeline}".` }
  const tracks = [...t.tracks]
  let track = tracks.find((tr) => tr.kind === 'text' && !tr.locked)
  if (!track) {
    track = { id: id(), kind: 'text', name: 'Text', muted: false, locked: false, hidden: false }
    tracks.unshift(track)
  }
  const start = Math.max(0, Number(args.start) || 0)
  const duration = Math.min(60, Math.max(0.5, Number(args.duration) || 3))
  const clip = {
    id: id(),
    assetId: '',
    trackId: track.id,
    start,
    in: 0,
    out: duration,
    volume: 1,
    fadeIn: 0.3,
    fadeOut: 0.3,
    text: { content: text, size: Math.min(400, Math.max(12, Number(args.size) || 84)), color: '#ffffff', x: 0.5, y: Y[args.position] ?? Y.bottom }
  }
  await stitch.db.patch('timelines', t.id, { tracks, clips: [...t.clips, clip], updatedAt: Date.now() })
  return { ok: true, timeline: t.name, caption: text, start, duration, track: track.name }
}
