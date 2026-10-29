// PC-only pages while the phone runs offline: a calm "Needs your PC" in their place (the page itself comes
// back the moment the PC is reachable). Applied to the phone's routes in `boot.tsx`.
import type { ReactNode } from 'react'
import type { RouteObject } from 'react-router'
import { useParams } from 'react-router'
import { NeedsPc } from '@/components/offline'
import { Page } from '@/components/shell/page'
import { useOfflineMode } from './state'

/** Routes that only make sense with the PC: the video editor, projects, the PC's model library, connectors, the asset library, ComfyUI, agents and their workspaces. */
const PC_ONLY: Record<string, string> = {
  '/studio': 'Studio',
  '/studio/:id': 'The video editor',
  '/projects': 'Projects',
  '/projects/:id': 'Projects',
  '/models': 'The PC model library',
  '/connectors': 'Connectors',
  '/assets': 'The asset library',
  '/comfyui': 'ComfyUI',
  '/strata': 'Strata',
  '/agents': 'Agents',
  '/agents/workspace/:id': 'Workspaces'
  // Stitch's mind isn't here: it lives on the phone while the PC is away (mind/local.ts) and syncs when it's back.
}

function Blocked({ what }: { what: string }): React.JSX.Element {
  return (
    <Page>
      <NeedsPc className="min-h-[60vh] px-6" title="Needs your PC" body={`${what} lives on your PC — reconnect to use it. Stories, characters, the composer and settings keep working on this phone meanwhile.`} />
    </Page>
  )
}

function PcOnly({ what, children }: { what: string; children: ReactNode }): React.JSX.Element {
  const engaged = useOfflineMode((s) => s.engaged)
  return engaged ? <Blocked what={what} /> : <>{children}</>
}

/** Create → Video / Music need the PC; images (and phone voices) work offline. */
function GenerateGuard({ children }: { children: ReactNode }): React.JSX.Element {
  const engaged = useOfflineMode((s) => s.engaged)
  const { kind } = useParams()
  if (engaged && (kind === 'video' || kind === 'audio')) return <Blocked what={kind === 'video' ? 'Video' : 'Music and sound'} />
  return <>{children}</>
}

export function guardRoutes(routes: RouteObject[]): RouteObject[] {
  return routes.map((r) => {
    if (r.path && PC_ONLY[r.path]) return { ...r, element: <PcOnly what={PC_ONLY[r.path]}>{r.element}</PcOnly> }
    if (r.path === '/generate/:kind') return { ...r, element: <GenerateGuard>{r.element}</GenerateGuard> }
    return r
  })
}

/** Paths the More pop-out (`shell/MoreDock.tsx`) marks "Needs your PC" while offline. */
export function needsPc(path: string): boolean {
  return Object.keys(PC_ONLY).some((p) => !p.includes(':') && path === p)
}
