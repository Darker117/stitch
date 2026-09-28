// Normalise a Danbooru tag prompt: lowercase, spaces instead of underscores, no duplicates, the character
// count first and the model family's quality tags in front. Needs no permissions.
const QUALITY = {
  illustrious: ['masterpiece', 'best quality', 'very aesthetic', 'absurdres'],
  pony: ['score_9', 'score_8_up', 'score_7_up'],
  anima: ['masterpiece', 'best quality']
}
const COUNT = /^(\d\+?(girl|boy|other)s?|solo|solo focus|multiple (girls|boys)|no humans)$/

async function run(args) {
  const raw = String(args.tags || '')
  const family = String(args.family || '').toLowerCase()
  const clean = raw
    .split(/[,\n]+/)
    .map((t) =>
      t
        .trim()
        .toLowerCase()
        .replace(/^[-*•]+\s*/, '')
        .replace(/(?<!score)_(?!up\b)/g, ' ')
        .replace(/\s+/g, ' ')
    )
    .filter(Boolean)
  const seen = new Set()
  const unique = []
  for (const t of clean) {
    if (seen.has(t)) continue
    seen.add(t)
    unique.push(t)
  }
  const allQuality = new Set(Object.values(QUALITY).flat())
  const counts = unique.filter((t) => COUNT.test(t))
  const rest = unique.filter((t) => !COUNT.test(t) && !allQuality.has(t))
  const phrases = rest.filter((t) => t.split(' ').length > 4)
  const tags = [...(QUALITY[family] || []), ...counts, ...rest]
  console.log(`tidied ${clean.length} → ${tags.length} tags`)
  return {
    ok: true,
    prompt: tags.join(', '),
    count: tags.length,
    removedDuplicates: clean.length - unique.length,
    warnings: phrases.length ? [`These read like phrases, not tags: ${phrases.join('; ')}`] : undefined
  }
}
