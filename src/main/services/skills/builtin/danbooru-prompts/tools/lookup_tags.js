// Ask Danbooru's public tag index which real tags match a word, most used first.
// Needs the permission fetch:danbooru.donmai.us (and nothing else).
const CATEGORY = { 0: 'general', 1: 'artist', 3: 'copyright', 4: 'character', 5: 'meta' }

async function run(args, stitch) {
  const q = String(args.query || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
  if (!q) return { ok: false, error: 'Give a word to look up.' }
  const limit = Math.min(20, Math.max(1, Number(args.limit) || 10))
  const url = `https://danbooru.donmai.us/tags.json?search[name_matches]=*${encodeURIComponent(q)}*&search[order]=count&search[hide_empty]=true&limit=${limit}`
  const res = await stitch.fetch(url, { headers: { Accept: 'application/json' } })
  if (res.status !== 200) return { ok: false, error: `Danbooru answered ${res.status} ${res.statusText}` }
  const list = res.json()
  return {
    ok: true,
    query: q.replace(/_/g, ' '),
    tags: list.map((t) => ({ tag: t.name.replace(/_/g, ' '), posts: t.post_count, category: CATEGORY[t.category] || 'other' }))
  }
}
