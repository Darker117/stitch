// Summarise the chat this tool is called from. Permissions: llm, db:read:chats.
async function run(args, stitch) {
  const id = stitch.context.chatId
  if (!id) return { ok: false, error: 'This tool only works inside a chat.' }
  const chat = await stitch.db.get('chats', id)
  if (!chat) return { ok: false, error: 'Chat not found.' }
  const lines = []
  for (const m of chat.messages) {
    if (m.role === 'user' && m.content.trim()) lines.push(`User: ${m.content.trim()}`)
    else if (m.role === 'assistant' && m.content.trim()) lines.push(`Assistant: ${m.content.trim()}`)
    for (const t of m.toolCalls || []) {
      if (t.name === 'summarise_chat' || t.name === 'load_skill') continue
      lines.push(`[${t.name} ${t.status}: ${JSON.stringify(t.args).slice(0, 200)}${t.result ? ` → ${t.result.slice(0, 200)}` : ''}]`)
    }
  }
  if (!lines.length) return { ok: true, summary: 'Nothing to summarise yet.' }
  let transcript = lines.join('\n')
  if (transcript.length > 12000) transcript = `…${transcript.slice(-12000)}`
  const bullets = args.style !== 'paragraph'
  const system = `You summarise conversations between a user and Stitch, a creative studio assistant. ${
    bullets ? 'Use short bullet points under these headings, skipping empty ones: Goal, Made so far, Decisions, Open questions, Next steps.' : 'Write one compact paragraph.'
  } Keep names and asset ids exactly. No preamble.`
  const summary = await stitch.llm({ system, prompt: `${args.focus ? `Focus on: ${args.focus}\n\n` : ''}Conversation:\n${transcript}`, maxTokens: 700, temperature: 0.3 })
  console.log(`summarised ${chat.messages.length} messages`)
  return { ok: true, title: chat.title, messages: chat.messages.length, summary: summary.trim() }
}
