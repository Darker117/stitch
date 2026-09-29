// Cutting a streaming reply into pieces a voice can start on: the first piece is short (the first sentence, or the
// first clause of four words or more) so the reply is heard as early as possible; later pieces are whole sentences,
// which sound more natural. Text is cleaned for speaking (no markdown, links, emoji or stage directions).

const ABBREV = /\b(?:mr|mrs|ms|dr|st|vs|etc|e\.g|i\.e|jr|sr|no|fig|approx|mt)\.$/i

/** What a voice can say ('' when nothing: dividers like "---", lone punctuation). */
export function speakable(text: string): string {
  const out = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/\*[^*\n]{1,80}\*(?=\s|$)/g, (m) => (/^\*[a-z]/i.test(m) && m.split(/\s+/).length <= 6 ? ' ' : m.replace(/\*/g, '')))
    .replace(/[*_#>~|]+/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
  return /[\p{L}\p{N}]/u.test(out) ? out : ''
}

const words = (s: string): number => (s.trim() ? s.trim().split(/\s+/).length : 0)

export class Clauses {
  private done = 0
  private count = 0

  /** New pieces ready in the reply so far. */
  feed(full: string): string[] {
    const out: string[] = []
    for (;;) {
      const rest = full.slice(this.done)
      const cut = this.cut(rest)
      if (cut <= 0) break
      const piece = rest.slice(0, cut).trim()
      this.done += cut
      if (piece) {
        out.push(piece)
        this.count++
      }
    }
    return out
  }

  /** Whatever is left once the reply is complete. */
  flush(full: string): string[] {
    const out = this.feed(full)
    const rest = full.slice(this.done).trim()
    this.done = full.length
    if (rest) {
      out.push(rest)
      this.count++
    }
    return out
  }

  /** Where the next piece ends in `rest` (0 = not yet). */
  private cut(rest: string): number {
    const first = this.count === 0
    // A sentence ends: punctuation followed by whitespace (the space proves it isn't "3.5" or the end of the stream).
    const sentence = /[.!?…]+["'”’)\]]*(?=\s)|\n+/g
    for (let m = sentence.exec(rest); m; m = sentence.exec(rest)) {
      const end = m.index + m[0].length
      const before = rest.slice(0, end)
      if (/\.$/.test(before) && (ABBREV.test(before.trim()) || /\b[A-Z]\.$/.test(before.trim()))) continue
      if (words(before) >= (first ? 1 : 3) || m[0].includes('\n')) return end
    }
    if (first) {
      // A clause of four words or more (comma, semicolon, colon, dash) — or a long run without punctuation.
      const clause = /[,;:—–](?=\s)/g
      for (let m = clause.exec(rest); m; m = clause.exec(rest)) {
        const end = m.index + m[0].length
        if (words(rest.slice(0, end)) >= 4) return end
      }
      const spaces = [...rest.matchAll(/\s+/g)]
      if (spaces.length >= 12) return spaces[11].index ?? 0
      return 0
    }
    const spaces = [...rest.matchAll(/\s+/g)]
    if (spaces.length >= 28) {
      // Very long sentence: break at a comma past the 18th word, else at the 40th word.
      const clause = /[,;:—–](?=\s)/g
      for (let m = clause.exec(rest); m; m = clause.exec(rest)) {
        const end = m.index + m[0].length
        if (words(rest.slice(0, end)) >= 18) return end
      }
      if (spaces.length >= 40) return spaces[39].index ?? 0
    }
    return 0
  }
}
