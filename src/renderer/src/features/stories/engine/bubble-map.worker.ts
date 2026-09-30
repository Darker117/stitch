// Reads pictures for bubble placement off the window's thread (`bubble-read.ts mapOfUrl`: decode, face cascades,
// importance map — a few hundred ms per picture). One request per message: { id, url } → { id, map } | { id, error }.
import { mapOfUrl } from './bubble-read'

const scope = self as unknown as { onmessage: ((e: MessageEvent<{ id: number; url: string }>) => void) | null; postMessage(msg: unknown, transfer?: Transferable[]): void }

scope.onmessage = (e) => {
  const { id, url } = e.data
  mapOfUrl(url).then(
    (map) => scope.postMessage({ id, map }, [map.cells.buffer as ArrayBuffer]),
    (err) => scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) })
  )
}
