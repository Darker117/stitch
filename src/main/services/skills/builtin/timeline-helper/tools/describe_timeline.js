// Describe a Studio timeline. Permissions: db:read:timelines, db:read:assets.
async function run(args, stitch) {
  const all = await stitch.db.list('timelines')
  if (!all.length) return { ok: false, error: 'There are no Studio timelines yet.' }
  const want = String(args.timeline || '').trim().toLowerCase()
  const t = want ? all.find((x) => x.name.toLowerCase() === want) || all.find((x) => x.name.toLowerCase().includes(want)) : all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (!t) return { ok: false, error: `No timeline called "${args.timeline}". Timelines: ${all.map((x) => x.name).join(', ')}` }
  const assets = new Map()
  for (const c of t.clips) {
    if (c.assetId && !assets.has(c.assetId)) assets.set(c.assetId, await stitch.db.get('assets', c.assetId))
  }
  const round = (n) => Math.round(n * 100) / 100
  const tracks = t.tracks.map((tr) => ({
    name: tr.name,
    kind: tr.kind,
    clips: t.clips
      .filter((c) => c.trackId === tr.id)
      .sort((a, b) => a.start - b.start)
      .map((c) => {
        const a = assets.get(c.assetId)
        return { start: round(c.start), length: round(c.out - c.in), ...(c.text ? { text: c.text.content } : { asset: a ? `${a.kind} "${a.name}" (${a.id})` : c.assetId }) }
      })
  }))
  const end = Math.max(0, ...t.clips.map((c) => c.start + (c.out - c.in)))
  return { ok: true, timeline: t.name, id: t.id, size: `${t.width}×${t.height} @ ${t.fps} fps`, length: round(end), tracks }
}
