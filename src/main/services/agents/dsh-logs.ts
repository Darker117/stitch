// DeepSeek Harness helper agents' conversations, read from dsh's own session logs (`<dshHome>/sessions/<cwd>/<id>/
// session.v3.jsonl.zstd`: zstd frames of JSON lines — the header names the parent session, then user / assistant
// messages, tool calls and results). dsh reports only a helper's final answer over ACP; the chat reveals the whole
// conversation behind a toggle (`agents:subagentLog`).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { trimTranscript, type TranscriptItem } from '@shared/subagents'
import type { ID } from '@shared/types'
import { db } from '../../store'
import { dshHome } from './dsh'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
type ZstdDecode = (b: Buffer) => Buffer
const zstd = (zlib as unknown as { zstdDecompressSync?: ZstdDecode }).zstdDecompressSync

/** Every frame of a multi-frame zstd file, decoded (`first`: only the first — the header). */
function decode(file: string, first = false): Record<string, unknown>[] {
  if (!zstd) return []
  const buf = readFileSync(file)
  const starts: number[] = []
  for (let i = buf.indexOf(MAGIC); i >= 0; i = buf.indexOf(MAGIC, i + 4)) starts.push(i)
  const out: Record<string, unknown>[] = []
  for (let k = 0; k < starts.length; k++) {
    try {
      const text = zstd(buf.subarray(starts[k], k + 1 < starts.length ? starts[k + 1] : buf.length)).toString('utf8')
      for (const line of text.split('\n')) if (line.trim()) out.push(JSON.parse(line) as Record<string, unknown>)
    } catch {
      /* a magic number inside compressed data: the previous frame continues */
    }
    if (first && out.length) break
  }
  return out
}

/** Helper sessions of a parent session, newest first. */
function childSessions(parent: string): { file: string; label?: string; createdAt: number }[] {
  const root = join(dshHome(), 'sessions')
  if (!existsSync(root)) return []
  const out: { file: string; label?: string; createdAt: number }[] = []
  for (const cwd of readdirSync(root)) {
    let ids: string[] = []
    try {
      ids = readdirSync(join(root, cwd))
    } catch {
      continue
    }
    for (const id of ids) {
      const file = join(root, cwd, id, 'session.v3.jsonl.zstd')
      if (!existsSync(file)) continue
      const head = decode(file, true)[0] as { parentSession?: string; origin?: string; createdAt?: number } | undefined
      if (head?.parentSession === parent) out.push({ file, createdAt: head.createdAt ?? 0 })
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt)
}

type Content = { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: string; toolCallId?: string; content?: Content[]; isError?: boolean }

const textOf = (blocks: Content[] | undefined): string =>
  (blocks ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    // dsh's own context notes aren't part of the conversation.
    .filter((t) => !/^\s*(<system-reminder>|Current runtime context|Your parent agent id)/.test(t))
    .join('\n')
    .trim()

/** A helper session's events as a conversation. */
function transcriptOf(events: Record<string, unknown>[]): { items: TranscriptItem[]; label?: string } {
  const items: TranscriptItem[] = []
  const byCall = new Map<string, NonNullable<TranscriptItem['tools']>[number]>()
  let label: string | undefined
  for (const e of events) {
    const data = (e.data ?? {}) as { label?: string; content?: Content[]; message?: { content?: Content[] } }
    switch (e.type) {
      case 'subagent/descriptor':
        label = data.label
        break
      case 'user/message': {
        const text = textOf(data.content)
        if (text) items.push({ role: 'user', text })
        break
      }
      case 'assistant/message': {
        const blocks = data.message?.content ?? []
        const text = textOf(blocks)
        const reasoning = blocks
          .filter((b) => b.type === 'thinking' || b.type === 'reasoning')
          .map((b) => b.thinking ?? b.text ?? '')
          .join('\n')
          .trim()
        const tools = blocks
          .filter((b) => b.type === 'tool-call')
          .map((b) => {
            const t = { name: String(b.name ?? 'tool'), ...(b.arguments ? { args: b.arguments } : {}) }
            if (b.id) byCall.set(b.id, t)
            return t
          })
        if (text || reasoning || tools.length) items.push({ role: 'assistant', text, ...(reasoning ? { reasoning } : {}), ...(tools.length ? { tools } : {}) })
        break
      }
      case 'tool/result': {
        for (const r of data.message?.content ?? []) {
          const t = r.toolCallId ? byCall.get(r.toolCallId) : undefined
          if (!t) continue
          const result = textOf(r.content)
          Object.assign(t, { result, ...(r.isError ? { error: true } : {}) })
        }
        break
      }
    }
  }
  return { items, label }
}

/**
 * The conversation of the chat's helper agent that a harness tool call started: matched by its prompt (or its
 * description), else the newest one. Null when dsh hasn't written it (or this Node can't read zstd).
 */
export function subagentTranscript(chatId: ID, match: { prompt?: string; description?: string }): TranscriptItem[] | null {
  const session = db('chats').get(chatId)?.agent?.sessionId
  if (!session || !zstd) return null
  const want = (match.prompt ?? '').trim().slice(0, 160)
  let fallback: TranscriptItem[] | null = null
  for (const s of childSessions(session)) {
    const { items, label } = transcriptOf(decode(s.file))
    if (!items.length) continue
    const first = items.find((i) => i.role === 'user')?.text ?? ''
    if ((want && first.startsWith(want)) || (match.description && label === match.description)) return trimTranscript(items)
    fallback ??= trimTranscript(items)
  }
  return want || match.description ? null : fallback
}
