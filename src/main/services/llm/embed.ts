// Embeddings — meaning search for story memory (`@shared/hindsight` recall's semantic arm). `llm:embedModels` lists
// the embedding models the user's text connectors have (LM Studio's — it ships nomic-embed-text —, Ollama's
// *embed* models, OpenAI's text-embedding-3-small with a key, any OpenAI-compatible server's); `llm:embed` turns texts
// into vectors with one of them. Nothing is downloaded here: a local server loads its own model on first use.
import type { LlmConnector } from '@shared/types'
import { getSecret } from '../../settings'
import { db } from '../../store'
import { baseUrl, ensureOk } from './common'
import { fetchRetry } from '../../net'

export interface EmbedModel {
  connectorId: string
  model: string
  name: string
  /** Runs on this PC (LM Studio, Ollama, llama.cpp, a local OpenAI-compatible server). */
  local: boolean
}

const auth = (key?: string): Record<string, string> => ({ 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) })

function connectors(): LlmConnector[] {
  return db('connectors')
    .list()
    .filter((c): c is LlmConnector => c.category === 'llm' && c.enabled)
}

const root = (c: LlmConnector): string => baseUrl(c).replace(/\/v1\/?$/, '')
const isLocal = (c: LlmConnector): boolean => c.kind === 'lmstudio' || c.kind === 'ollama' || c.kind === 'llamacpp' || /127\.0\.0\.1|localhost|\[::1\]/.test(baseUrl(c))
const EMBED_NAME = /embed|bge|e5-|gte-|minilm|nomic|mxbai|arctic-embed|jina-embeddings/i

/** Every embedding model the enabled text connectors offer (local ones first). */
export async function embedModels(): Promise<EmbedModel[]> {
  const out: EmbedModel[] = []
  await Promise.all(
    connectors().map(async (c) => {
      const key = getSecret(c.id)
      try {
        if (c.kind === 'lmstudio') {
          const res = await fetch(`${root(c)}/api/v1/models`, { headers: auth(key), signal: AbortSignal.timeout(5000) })
          await ensureOk(res, 'LM Studio model list')
          const j = (await res.json()) as { models?: { key: string; display_name?: string; type?: string }[] }
          for (const m of j.models ?? []) if (/embed/i.test(m.type ?? '') || EMBED_NAME.test(m.key)) out.push({ connectorId: c.id, model: m.key, name: m.display_name ?? m.key, local: true })
        } else if (c.kind === 'ollama') {
          const res = await fetch(`${root(c)}/api/tags`, { signal: AbortSignal.timeout(5000) })
          await ensureOk(res, 'Ollama model list')
          const j = (await res.json()) as { models?: { name: string }[] }
          for (const m of j.models ?? []) if (EMBED_NAME.test(m.name)) out.push({ connectorId: c.id, model: m.name, name: m.name, local: true })
        } else if (c.kind === 'openai') {
          if (key) out.push({ connectorId: c.id, model: 'text-embedding-3-small', name: 'OpenAI text-embedding-3-small', local: false })
        } else if (c.kind === 'openai-compatible') {
          for (const m of c.models ?? []) if (EMBED_NAME.test(m.id)) out.push({ connectorId: c.id, model: m.id, name: m.name ?? m.id, local: isLocal(c) })
        }
      } catch {
        /* server down: its models aren't offered */
      }
    })
  )
  return out.sort((a, b) => Number(b.local) - Number(a.local))
}

/** Vectors for `input` (in order) with that model. */
export async function embedTexts(connectorId: string, model: string, input: string[], signal?: AbortSignal): Promise<{ vectors: number[][]; dims: number }> {
  const c = connectors().find((x) => x.id === connectorId)
  if (!c) throw new Error('That embedding connector isn’t set up')
  if (!input.length) return { vectors: [], dims: 0 }
  const key = getSecret(c.id)
  const sig = signal ?? AbortSignal.timeout(120_000)
  let vectors: number[][]
  if (c.kind === 'ollama') {
    const res = await fetchRetry(`${root(c)}/api/embed`, { method: 'POST', headers: auth(), body: JSON.stringify({ model, input }), signal: sig }, { name: c.name })
    await ensureOk(res, 'Ollama embeddings')
    vectors = ((await res.json()) as { embeddings?: number[][] }).embeddings ?? []
  } else {
    const res = await fetchRetry(`${baseUrl(c)}/embeddings`, { method: 'POST', headers: auth(key), body: JSON.stringify({ model, input }), signal: sig }, { name: c.name })
    await ensureOk(res, `${c.name} embeddings`)
    const j = (await res.json()) as { data?: { index?: number; embedding: number[] }[] }
    vectors = [...(j.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding)
  }
  if (vectors.length !== input.length) throw new Error('The embedding model answered with the wrong number of vectors')
  return { vectors, dims: vectors[0]?.length ?? 0 }
}
