// Write a backstory for a saved character with the text model, and optionally save it on the character.
// Permissions: llm, db:read:characters, db:write:characters.
async function run(args, stitch) {
  const want = String(args.character || '')
    .trim()
    .toLowerCase()
  const all = await stitch.db.list('characters')
  const c = all.find((x) => x.name.toLowerCase() === want) || all.find((x) => want && x.name.toLowerCase().includes(want))
  if (!c) return { ok: false, error: `No saved character called "${args.character}". Saved characters: ${all.map((x) => x.name).join(', ') || 'none'}.` }
  const system =
    'You write character backstories for stories and games. Cover: a concrete origin (place, class, family); one formative wound and the lie they believe because of it; a want that conflicts with their need; a secret, a contradiction and a habit under stress; visual details that follow from their history. 150-250 words in 2-3 short paragraphs of plain prose. No headings, no lists, no preamble.'
  const prompt = [`Character: ${c.name}`, `Appearance: ${c.appearance || 'unknown'}`, `What we know: ${c.description || 'nothing yet'}`, args.focus ? `Angle: ${args.focus}` : '', '', 'Write their backstory.'].filter((l) => l !== null).join('\n')
  const text = (await stitch.llm({ system, prompt, maxTokens: 800, temperature: 0.9 })).trim()
  if (!text) return { ok: false, error: 'The text model returned nothing.' }
  const save = args.save === true
  if (save) await stitch.db.patch('characters', c.id, { description: text, updatedAt: Date.now() })
  return { ok: true, character: c.name, id: c.id, saved: save, backstory: text }
}
