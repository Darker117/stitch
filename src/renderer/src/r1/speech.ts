// Speaking on the R1: a reply goes out sentence by sentence while it's still being written — in Stitch's voice (the
// PC says each sentence, `r1:speak`, the next one fetched while this one plays) or the R1's own (speechSynthesis).
// Pressing to talk stops it at once (they cut in).
import { create } from 'zustand'
import { call } from './backend'

export type VoiceChoice = 'stitch' | 'r1'

export const useSpeech = create<{ speaking: boolean; note?: string }>(() => ({ speaking: false }))

/** What a voice should read: no markdown, links, code or emoji. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_`#>~|]/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Where the complete sentences of `text` end (the rest may still be growing). */
function sentencesEnd(text: string): number {
  let end = 0
  const re = /[.!?…]+["'”’)\]]*(\s|$)|\n{2,}/g
  for (let m = re.exec(text); m; m = re.exec(text)) end = m.index + m[0].length
  return end
}

type Item = { text: string; audio?: Promise<string | null> }

class Speaker {
  voice: VoiceChoice = 'stitch'
  private queue: Item[] = []
  private busy = false
  private gen = 0
  private el: HTMLAudioElement | null = null
  private url: string | null = null
  /** How much of the reply being followed has been queued (`follow`). */
  private taken = 0

  /** A new reply to follow as it streams. */
  begin(): void {
    this.stop()
    this.taken = 0
  }

  /** The reply so far: its finished sentences go out; `final` = the rest too. */
  follow(text: string, final = false): void {
    const end = final ? text.length : sentencesEnd(text)
    if (end <= this.taken) return
    const piece = speakable(text.slice(this.taken, end))
    this.taken = end
    if (piece) this.push(piece)
  }

  say(text: string): void {
    const t = speakable(text)
    if (t) this.push(t)
  }

  private push(text: string): void {
    const item: Item = { text }
    // Stitch's voice: start rendering now, so it's ready when the sentence before it ends.
    if (this.voice === 'stitch') item.audio = this.render(text)
    this.queue.push(item)
    void this.pump()
  }

  private async render(text: string): Promise<string | null> {
    try {
      const r = await call<{ bytes: Uint8Array; mime: string }>('r1:speak', text)
      return URL.createObjectURL(new Blob([new Uint8Array(r.bytes)], { type: r.mime }))
    } catch (err) {
      useSpeech.setState({ note: err instanceof Error ? err.message : String(err) })
      return null
    }
  }

  private async pump(): Promise<void> {
    if (this.busy) return
    const gen = this.gen
    this.busy = true
    useSpeech.setState({ speaking: true })
    try {
      while (this.queue.length && gen === this.gen) {
        const item = this.queue.shift()!
        const url = item.audio ? await item.audio : null
        if (gen !== this.gen) {
          if (url) URL.revokeObjectURL(url)
          break
        }
        if (url) await this.play(url)
        // No voice from the PC (none set up, or it failed): the R1's own says it.
        else await this.native(item.text)
      }
    } finally {
      if (gen === this.gen) {
        this.busy = false
        useSpeech.setState({ speaking: false })
      }
    }
  }

  private play(url: string): Promise<void> {
    return new Promise((resolve) => {
      const el = new Audio(url)
      this.el = el
      this.url = url
      const done = (): void => {
        URL.revokeObjectURL(url)
        if (this.el === el) {
          this.el = null
          this.url = null
        }
        resolve()
      }
      el.onended = done
      el.onerror = done
      el.play().catch(done)
    })
  }

  private native(text: string): Promise<void> {
    const s = window.speechSynthesis
    if (!s) return Promise.resolve()
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text)
      u.rate = 1.02
      u.onend = () => resolve()
      u.onerror = () => resolve()
      s.speak(u)
    })
  }

  /** Quiet, now. */
  stop(): void {
    this.gen++
    for (const item of this.queue) void item.audio?.then((u) => u && URL.revokeObjectURL(u))
    this.queue = []
    if (this.el) {
      this.el.pause()
      this.el = null
    }
    if (this.url) URL.revokeObjectURL(this.url)
    this.url = null
    window.speechSynthesis?.cancel()
    this.busy = false
    useSpeech.setState({ speaking: false })
  }
}

export const speaker = new Speaker()
