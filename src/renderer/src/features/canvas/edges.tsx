// A connection on the canvas: a soft curve that lights up in the accent when it or a node it joins is selected (Loova's
// edge glow), with its label — a picture's role on a video (First Frame / Last Frame / Reference) or the order of
// pictures and prompts (①…) — that opens its choices, and a delete button on hover that asks first.
import { BaseEdge, EdgeLabelRenderer, getBezierPath, useStore, type EdgeProps } from '@xyflow/react'
import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { edgeKind, ORDER_LABEL, ROLE_LABEL, type CanvasNodeType, type FrameRole } from '@shared/canvas'
import { Menu, MenuItem } from '@/components/ui/overlay'
import { cn } from '@/lib/utils'
import { removeEdge, setOrder, setRole, useCanvas, type FlowEdge } from './store'

const ROLES: FrameRole[] = ['first', 'last', 'reference']

export function CanvasEdge({ id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected }: EdgeProps<FlowEdge>): React.JSX.Element | null {
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.35 })
  const sourceType = useStore((s) => s.nodeLookup.get(source)?.type as CanvasNodeType | undefined)
  const targetType = useStore((s) => s.nodeLookup.get(target)?.type as CanvasNodeType | undefined)
  const types = [sourceType, targetType] as const
  const lit = useStore((s) => !!s.nodeLookup.get(source)?.selected || !!s.nodeLookup.get(target)?.selected)
  const hidden = useCanvas((s) => s.hideConnections)
  const siblings = useCanvas((s) => s.edges.filter((e) => e.target === target && s.nodes.find((n) => n.id === e.source)?.type === sourceType).length)
  const [hover, setHover] = useState(false)
  const [confirming, setConfirming] = useState(false)
  if (hidden && !lit && !selected) return null
  const on = lit || selected
  const kind = types[0] && types[1] ? edgeKind(types[0], types[1]) : 'plain'
  const role = data?.role
  const label = kind === 'role' ? ROLE_LABEL[role ?? 'reference'] + (role === 'reference' || !role ? (data?.order && siblings > 1 ? ` ${data.order}` : '') : '') : (kind === 'imageOrder' || kind === 'promptOrder') && siblings > 1 && data?.order ? ORDER_LABEL[data.order - 1]?.split(' ')[0] ?? `#${data.order}` : ''
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        style={{
          stroke: on ? 'var(--accent)' : 'color-mix(in oklab, var(--fg) 24%, transparent)',
          strokeWidth: on ? 2 : 1.5,
          filter: on ? 'drop-shadow(0 0 4px var(--glow))' : undefined,
          transition: 'stroke 0.2s, stroke-width 0.2s'
        }}
        interactionWidth={22}
      />
      <EdgeLabelRenderer>
        <div
          className="nodrag nopan pointer-events-auto absolute flex items-center gap-1"
          style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => (setHover(false), setConfirming(false))}
        >
          {label && (
            <Menu
              trigger={
                <button type="button" className={cn('clay-btn h-6 rounded-full px-2.5 text-[11px] font-medium whitespace-nowrap', on ? 'text-accent' : 'text-fg-2')}>
                  {label}
                </button>
              }
            >
              {kind === 'role'
                ? ROLES.map((r) => (
                    <MenuItem key={r} onSelect={() => setRole(id, r)} right={(role ?? 'reference') === r ? <Check className="size-3.5 text-accent" /> : undefined}>
                      {ROLE_LABEL[r]}
                    </MenuItem>
                  ))
                : Array.from({ length: Math.min(5, Math.max(siblings, 2)) }, (_, k) => k + 1).map((n) => (
                    <MenuItem key={n} onSelect={() => setOrder(id, n)} right={data?.order === n ? <Check className="size-3.5 text-accent" /> : undefined}>
                      {ORDER_LABEL[n - 1]}
                    </MenuItem>
                  ))}
            </Menu>
          )}
          {(hover || selected) &&
            (confirming ? (
              <span className="glass-strong flex h-6 items-center gap-1 rounded-full pr-1 pl-2.5 text-[11px] text-fg-2" role="alertdialog" aria-label="Confirm connection deletion">
                Delete connection?
                <button type="button" aria-label="Confirm delete" onClick={() => removeEdge(id)} className="flex size-5 items-center justify-center rounded-full text-danger hover:bg-white/[0.08]">
                  <Check className="size-3" />
                </button>
                <button type="button" aria-label="Cancel" onClick={() => setConfirming(false)} className="flex size-5 items-center justify-center rounded-full hover:bg-white/[0.08]">
                  <X className="size-3" />
                </button>
              </span>
            ) : (
              <button type="button" aria-label="Delete connection" onClick={() => setConfirming(true)} className="clay-btn flex size-6 items-center justify-center rounded-full text-fg-2 hover:text-danger">
                <X className="size-3" />
              </button>
            ))}
        </div>
      </EdgeLabelRenderer>
    </>
  )
}

export const EDGE_TYPES = { canvas: CanvasEdge }
