// A linked PC getting its main's llama.cpp build over the network (services/llama/mirror.ts prepareNode): without
// internet here — or none needed — the main sends the release's file list (`llama.release`) and then the zips
// (`PUT /api/node/llama-file?tag=&name=&size=&sha256=`) into the folder this PC installs from; rpc.start then installs
// the build exactly as if it had downloaded it. Every file is checked against the release's size and SHA-256.
import { createHash } from 'node:crypto'
import { createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { isOnline } from '../online'
import { llamaNeed, pushedBuildFile, saveRelease, savedRelease } from '../services/llama/install'

const TAG_RE = /^b\d{1,8}$/

export const LLAMA_OPS: Record<string, (main: { id: string; name: string }, a: Record<string, unknown>) => unknown> = {
  /** Has this PC got the build? Its flavor, the CUDA runtimes it can reuse, and whether it can download by itself. */
  'llama.need': async (_m, a) => {
    const tag = String(a.tag ?? '')
    if (!TAG_RE.test(tag)) throw new Error('Bad llama.cpp version')
    return llamaNeed(tag, await isOnline())
  },
  /** The main's copy of a release's file list (checked, then remembered). */
  'llama.release': (_m, a) => {
    saveRelease(String(a.tag ?? ''), a.release)
    return null
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

const receiving = new Set<string>()

export async function receiveBuildFile(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const tag = url.searchParams.get('tag') ?? ''
  const name = url.searchParams.get('name') ?? ''
  const size = Number(url.searchParams.get('size'))
  const asset = TAG_RE.test(tag) ? savedRelease(tag)?.assets.find((a) => a.name === name) : undefined
  if (!asset) return json(res, 400, { error: `llama.cpp ${tag} has no file called ${name} here — send its file list first` })
  if (asset.size !== size) return json(res, 400, { error: 'Bad size' })
  let dest: string
  try {
    dest = pushedBuildFile(name)
  } catch (err) {
    return json(res, 400, { error: err instanceof Error ? err.message : String(err) })
  }
  if (receiving.has(dest)) return json(res, 409, { error: `${name} is already arriving` })
  const want = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7).toLowerCase() : url.searchParams.get('sha256')?.toLowerCase()
  receiving.add(dest)
  const part = `${dest}.part`
  mkdirSync(dirname(dest), { recursive: true })
  const hash = createHash('sha256')
  let got = 0
  try {
    await new Promise<void>((done, fail) => {
      const out = createWriteStream(part)
      req.on('data', (c: Buffer) => {
        got += c.length
        hash.update(c)
        if (got > size) {
          req.destroy()
          fail(new Error('More data than announced'))
        }
      })
      req.on('aborted', () => fail(new Error('The copy was interrupted')))
      req.on('error', fail)
      out.on('finish', done)
      out.on('error', fail)
      req.pipe(out)
    })
    if (got !== size) throw new Error(`The copy is incomplete (${got} of ${size} bytes)`)
    if (want && hash.digest('hex') !== want) throw new Error(`${name} didn't match its SHA-256 — not used`)
    rmSync(dest, { force: true })
    renameSync(part, dest)
    json(res, 200, { ok: true })
  } catch (err) {
    rmSync(part, { force: true })
    if (!res.headersSent) json(res, 400, { error: err instanceof Error ? err.message : String(err) })
  } finally {
    receiving.delete(dest)
  }
}
