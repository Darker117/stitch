// The Director's floating window and the hooks that land its shots, loaded when the shell mounts rather than with
// the app's first code (the shot planner, autopilot and reference painting are a few hundred KB a phone never needs).
import { lazy, Suspense } from 'react'

const Host = lazy(() => import('./DirectorWindow').then((m) => ({ default: m.DirectorHost })))

export function DirectorHost(): React.JSX.Element {
  return (
    <Suspense fallback={null}>
      <Host />
    </Suspense>
  )
}
