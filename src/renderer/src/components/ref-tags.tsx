// Picture / sound / clip tags in prompts (`@shared/ref-tags`): `@image1` is the first picture the request carries, shown
// as a chip in the theme's accent with a little thumbnail of it. `PromptText` shows a saved prompt with its chips (older
// `<image1>` / `<Picture 1>` wording too); `PromptField` is a prompt box where typing `@` offers the pictures and sounds
// the request carries, and every tag shows as its chip while you type — a mirror drawn over a transparent-text
// textarea, so typing, the phone keyboard and agents' input work exactly as in any other field. Main puts the tags in
// the model's own words at dispatch. With `people`, `@` also offers characters: `@Ren Kuroe` shows as a chip with
// their face (`@shared/ref-tags parsePersonTags`) and the caller puts plain names back before submitting
// (`resolvePersonTags`).
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Film } from 'lucide-react'
import type { ID, RecipeInfo } from '@shared/types'
import { canonicalRefTags, parsePersonTags, parseRefTags, refLabel, refTag, type PersonTag, type RefKind, type RefSyntax, type RefTag } from '@shared/ref-tags'
import { fileUrl, thumbUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { db, useCollection } from '@/stores/db'
import { assetDescription } from '@/lib/asset-describe'
import { Textarea, type TextareaProps } from './ui/input'
import { Tooltip } from './ui/overlay'
import { NsfwBlur, useAssetIdNsfw } from './nsfw'

/** One input a tag can point at. */
export interface PromptRef {
  kind: RefKind
  n: number
  /** A library asset… */
  id?: ID
  /** …or a file path (a frame Extend picked). */
  path?: string
  name: string
}

/** A character a prompt can tag (`@Ren Kuroe`). */
export interface PromptPerson {
  id: ID
  name: string
  /** Their face, drawn at the size of the class it's given (the chip's and the menu's). */
  face?: (className: string) => ReactNode
  /** A word in the @ menu ("in the clip", "no voice yet"). */
  hint?: string
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : typeof v === 'string' && v ? [v] : [])

/** What each tag of a request points at, in its own order: `images` (FastH3: first / last frame), `audios`, `refVideo`. */
export function refsFor(recipe: Pick<RecipeInfo, 'params' | 'refSyntax'> | undefined, params: Record<string, unknown> | undefined): PromptRef[] {
  if (!recipe || !params) return []
  const out: PromptRef[] = []
  const add = (kind: RefKind, values: string[], names?: unknown): void => {
    const labels = Array.isArray(names) ? names : []
    values.forEach((v, i) => {
      const a = db.get('assets', v)
      out.push({ kind, n: i + 1, ...(a ? { id: v } : { path: v }), name: (typeof labels[i] === 'string' && labels[i]) || a?.name || v.split(/[\\/]/).pop() || `${kind} ${i + 1}` })
    })
  }
  const cap = (key: string, list: string[]): string[] => list.slice(0, recipe.params.find((p) => p.key === key)?.maxItems ?? list.length)
  if (recipe.refSyntax === 'h3-frames') add('image', [...asList(params.firstFrame), ...asList(params.lastFrame)])
  else if (recipe.params.some((p) => p.key === 'images')) add('image', cap('images', asList(params.images)), params.refLabels)
  if (recipe.params.some((p) => p.key === 'audios')) add('audio', cap('audios', asList(params.audios)))
  if (recipe.params.some((p) => p.key === 'refVideo')) add('video', asList(params.refVideo))
  return out
}

/** `refsFor`, kept current as the library changes. */
/** What each tag points at, in words, for a text model writing the prompt (Enhance): "@image1: Picture of Ren…". */
export function refContext(refs: readonly PromptRef[]): string {
  const lines = refs
    .map((r) => {
      const d = r.id ? assetDescription(db.get('assets', r.id)) : undefined
      return d ? `@${r.kind}${r.n}: ${d}` : r.name ? `@${r.kind}${r.n}: “${r.name}”` : ''
    })
    .filter(Boolean)
  return lines.length ? `The pictures and sounds the prompt can point at (keep their @ tags):\n${lines.join('\n')}` : ''
}

export function useRefs(recipe: Pick<RecipeInfo, 'params' | 'refSyntax'> | undefined, params: Record<string, unknown> | undefined): PromptRef[] {
  const assets = useCollection('assets')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => refsFor(recipe, params), [recipe, params, assets])
}

const find = (refs: readonly PromptRef[], t: Pick<RefTag, 'kind' | 'n'>): PromptRef | undefined => refs.find((r) => r.kind === t.kind && r.n === t.n)

/** The thumbnail inside a chip: the picture (blurred when it's NSFW and blurring is on), a sound's or clip's glyph. */
function Thumb({ r, kind, className }: { r: PromptRef | undefined; kind: RefKind; className?: string }): React.JSX.Element {
  const asset = r?.id ? db.get('assets', r.id) : undefined
  const nsfw = useAssetIdNsfw(r?.id)
  const src = asset?.kind === 'image' || asset?.kind === 'video' ? thumbUrl(asset.path, 96) : r?.path && kind === 'image' ? fileUrl(r.path) : ''
  return (
    <span className={cn('relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full bg-[color-mix(in_oklab,var(--accent)_35%,transparent)] text-white', className)}>
      {src ? (
        <NsfwBlur state={nsfw} className="absolute inset-0">
          <img src={src} alt="" className="size-full object-cover" draggable={false} />
        </NsfwBlur>
      ) : kind === 'audio' ? (
        <AudioLines className="size-[70%]" />
      ) : kind === 'video' ? (
        <Film className="size-[70%]" />
      ) : null}
    </span>
  )
}

/** The chip's colours: the accent for pictures, the second accent for sounds, both for clips; red when it points at nothing. */
function chipTone(kind: RefKind, missing: boolean): string {
  if (missing) return 'bg-[color-mix(in_oklab,var(--danger)_12%,transparent)] text-danger [box-shadow:inset_0_0_0_1px_color-mix(in_oklab,var(--danger)_55%,transparent)]'
  if (kind === 'audio') return 'bg-[color-mix(in_oklab,var(--accent-2)_20%,transparent)] text-[color-mix(in_oklab,var(--accent-2)_75%,white)] [box-shadow:inset_0_0_0_1px_color-mix(in_oklab,var(--accent-2)_45%,transparent)]'
  if (kind === 'video') return 'bg-[color-mix(in_oklab,var(--accent)_14%,color-mix(in_oklab,var(--accent-2)_14%,transparent))] text-fg [box-shadow:inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_40%,transparent)]'
  return 'bg-[color-mix(in_oklab,var(--accent)_18%,transparent)] text-[color-mix(in_oklab,var(--accent)_80%,white)] [box-shadow:inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_45%,transparent)]'
}

/** A tagged person in the prompt box: the accent pair, like a picture and a sound together. */
const PERSON_TONE = 'text-fg bg-[color-mix(in_oklab,var(--accent)_16%,color-mix(in_oklab,var(--accent-2)_12%,transparent))] [box-shadow:0_0_0_2px_color-mix(in_oklab,var(--accent)_18%,transparent)]'

/** The same colours for a tag drawn in place in the prompt box: the pill is a spread shadow (no padding, no border), so the text keeps its width. */
function mirrorTone(kind: RefKind, missing: boolean): string {
  if (missing) return 'text-danger bg-[color-mix(in_oklab,var(--danger)_14%,transparent)] [box-shadow:0_0_0_2px_color-mix(in_oklab,var(--danger)_14%,transparent)] underline decoration-dashed decoration-danger/70 underline-offset-[3px]'
  if (kind === 'audio') return 'text-[color-mix(in_oklab,var(--accent-2)_75%,white)] bg-[color-mix(in_oklab,var(--accent-2)_22%,transparent)] [box-shadow:0_0_0_2px_color-mix(in_oklab,var(--accent-2)_22%,transparent)]'
  if (kind === 'video') return 'text-fg bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] [box-shadow:0_0_0_2px_color-mix(in_oklab,var(--accent-2)_18%,transparent)]'
  return 'text-[color-mix(in_oklab,var(--accent)_80%,white)] bg-[color-mix(in_oklab,var(--accent)_20%,transparent)] [box-shadow:0_0_0_2px_color-mix(in_oklab,var(--accent)_20%,transparent)]'
}

/** A tag as a chip: thumbnail + "@image 2"; hovering shows the picture larger with its name. */
export function RefChip({ kind, n, r, className }: { kind: RefKind; n: number; r?: PromptRef; className?: string }): React.JSX.Element {
  const label = refLabel(kind, n)
  const asset = r?.id ? db.get('assets', r.id) : undefined
  const chip = (
    <span
      aria-label={r ? `${label}: ${r.name}` : `${label}: nothing to point at`}
      className={cn('mx-px inline-flex h-[1.45em] items-center gap-[0.3em] rounded-full pr-[0.45em] pl-[0.18em] align-[-0.28em] text-[0.92em] leading-none font-medium whitespace-nowrap', chipTone(kind, !r), className)}
    >
      <Thumb r={r} kind={kind} className="size-[1.12em]" />
      {label}
    </span>
  )
  if (!r) return <Tooltip content={`${label} points at nothing — add a ${kind === 'image' ? 'picture' : kind === 'audio' ? 'sound' : 'clip'} or remove the tag`}>{chip}</Tooltip>
  return (
    <Tooltip
      content={
        <span className="flex flex-col gap-1.5">
          {asset && (asset.kind === 'image' || asset.kind === 'video') && <img src={thumbUrl(asset.path, 320)} alt="" className="max-h-40 max-w-40 rounded-lg object-cover" />}
          <span>{r.name}</span>
        </span>
      }
    >
      {chip}
    </Tooltip>
  )
}

/** A saved prompt with its tags as chips (older wording — <image1>, <Picture 1>, <Audio 2> — read as tags too). */
export function PromptText({ text, refs, videoAudio, className }: { text: string; refs: readonly PromptRef[]; videoAudio?: boolean; className?: string }): React.JSX.Element {
  const shown = useMemo(() => canonicalRefTags(text, { videoAudio: videoAudio ?? refs.some((r) => r.kind === 'video') }), [text, videoAudio, refs])
  const parts = useMemo(() => {
    const out: ReactNode[] = []
    let at = 0
    for (const t of parseRefTags(shown)) {
      if (t.start > at) out.push(shown.slice(at, t.start))
      out.push(<RefChip key={`${t.start}`} kind={t.kind} n={t.n} r={find(refs, t)} />)
      at = t.end
    }
    if (at < shown.length) out.push(shown.slice(at))
    return out
  }, [shown, refs])
  return <span className={cn('whitespace-pre-wrap', className)}>{parts}</span>
}

// ─── The prompt box ──────────────────────────────────────────────────────────

export interface PromptFieldProps extends Omit<TextareaProps, 'value' | 'onChange' | 'wrap'> {
  value: string
  onChange: (value: string) => void
  /** What tags can point at (`refsFor`). */
  refs: readonly PromptRef[]
  /** Characters `@` can tag (`@Ren Kuroe`). */
  people?: readonly PromptPerson[]
  /** A character picked from the @ menu (e.g. to put them in the clip). */
  onPerson?: (id: ID) => void
  /** The model's syntax: 'none' = it paints from words (tags are left out, said under the field). */
  syntax?: RefSyntax
  /** The model's name, for that note. */
  modelName?: string
  /** A frame around the box itself (a glow), leaving the notes under it outside. */
  wrap?: (field: ReactNode) => ReactNode
}

const KIND_WORD: Record<RefKind, string> = { image: 'picture', audio: 'sound', video: 'clip' }
const NO_PEOPLE: readonly PromptPerson[] = []
const same = (f: ReactNode): ReactNode => f

/**
 * A prompt textarea with tag chips and an `@` menu. Without anything to point at and no tags written, it's the plain
 * Textarea. The chips are drawn by a mirror over the textarea with exactly its characters and metrics (the tag's text
 * keeps its width; the pill is a shadow, the thumbnail covers the `@`), so caret, selection and wrapping line up.
 */
type MenuOption = { type: 'ref'; r: PromptRef } | { type: 'person'; p: PromptPerson }
type Tag = { type: 'ref'; t: RefTag } | { type: 'person'; t: PersonTag }

/** What the mirror copies from the textarea so its text lands exactly on the textarea's (and its caret). */
const MIRRORED = ['font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-variant', 'font-feature-settings', 'font-variation-settings', 'font-kerning', 'font-optical-sizing', 'line-height', 'letter-spacing', 'word-spacing', 'text-transform', 'text-indent', 'tab-size', 'text-rendering', 'white-space', 'overflow-wrap', 'word-break']

export const PromptField = forwardRef<HTMLTextAreaElement, PromptFieldProps>(function PromptField({ value, onChange, refs, people = NO_PEOPLE, onPerson, syntax, modelName, wrap = same, className, onKeyDown, ...rest }, ref) {
  const area = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(ref, () => area.current!)
  const mirror = useRef<HTMLDivElement>(null)
  const tags = useMemo(() => parseRefTags(value), [value])
  const personTags = useMemo(() => parsePersonTags(value, people), [value, people])
  const allTags = useMemo<Tag[]>(() => [...tags.map((t) => ({ type: 'ref' as const, t })), ...personTags.map((t) => ({ type: 'person' as const, t }))].sort((a, b) => a.t.start - b.t.start), [tags, personTags])
  const rich = refs.length > 0 || tags.length > 0 || people.length > 0
  const [menu, setMenu] = useState<{ start: number; query: string; index: number } | null>(null)

  // The mirror has the textarea's metrics (a bare one too) and follows its scroll and its scrollbar (which narrows the text).
  const sync = (): void => {
    const el = area.current
    const m = mirror.current
    if (!el || !m) return
    const cs = getComputedStyle(el)
    const bar = el.offsetWidth - el.clientWidth - (parseFloat(cs.borderLeftWidth) || 0) - (parseFloat(cs.borderRightWidth) || 0)
    // Every font property on its own: Chromium reports the `font` shorthand as "" when it can't express all of them
    // (feature / variation settings), and the mirror then kept its own line height — 19.5 px against the textarea's
    // 20.3 — so the caret drifted a line away from the text by the end of a long prompt.
    for (const p of MIRRORED) m.style.setProperty(p, cs.getPropertyValue(p))
    // …and exactly the textarea's box: an inline-block textarea leaves a baseline gap under it, which made the mirror
    // taller and let it scroll a different distance.
    m.style.top = `${el.offsetTop}px`
    m.style.left = `${el.offsetLeft}px`
    m.style.width = `${el.offsetWidth}px`
    m.style.height = `${el.offsetHeight}px`
    m.style.padding = `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`
    m.style.borderWidth = `${cs.borderTopWidth} ${cs.borderRightWidth} ${cs.borderBottomWidth} ${cs.borderLeftWidth}`
    m.style.borderRadius = cs.borderRadius
    m.style.paddingRight = `calc(${cs.paddingRight} + ${Math.max(0, bar)}px)`
    m.scrollTop = el.scrollTop
  }
  useLayoutEffect(sync)
  useEffect(() => {
    const el = area.current
    if (!el || !rich) return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [rich])

  const options = useMemo<MenuOption[]>(() => {
    if (!menu) return []
    const said = menu.query.trim().toLowerCase()
    const q = said.replace(/\s+/g, '')
    const word = q.replace(/\d+$/, '')
    const num = q.replace(/^\D+/, '')
    const pictures = refs.filter((r) => !q || `${r.kind}${r.n}`.startsWith(q) || (r.kind.startsWith(word) && String(r.n).startsWith(num)) || r.name.toLowerCase().includes(q))
    const named = people.filter((p) => {
      const name = p.name.toLowerCase()
      return !said || name.startsWith(said) || name.split(/\s+/).some((w) => w.startsWith(said))
    })
    return [...named.map((p) => ({ type: 'person' as const, p })), ...pictures.map((r) => ({ type: 'ref' as const, r }))].slice(0, 30)
  }, [menu, refs, people])

  const look = (text: string, caret: number): void => {
    // "@ima", "@image 2", "@ren ku" — a name may have a space in it
    const m = /(?<![\w@])@([\p{L}\p{N}'’-]*(?: [\p{L}\p{N}'’-]*)?)$/u.exec(text.slice(0, caret))
    setMenu(m && (refs.length || people.length) ? { start: caret - m[0].length, query: m[1], index: 0 } : null)
  }
  const choose = (o: MenuOption): void => {
    const el = area.current
    if (!el || !menu) return
    const caret = el.selectionStart ?? value.length
    const insert = o.type === 'ref' ? `${refTag(o.r.kind, o.r.n)} ` : `@${o.p.name.trim()} `
    if (o.type === 'person') onPerson?.(o.p.id)
    const next = value.slice(0, menu.start) + insert + value.slice(caret).replace(/^ /, '')
    onChange(next)
    setMenu(null)
    const at = menu.start + insert.length
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(at, at)
    })
  }
  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (menu && options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const d = e.key === 'ArrowDown' ? 1 : -1
        setMenu({ ...menu, index: (menu.index + d + options.length) % options.length })
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        choose(options[Math.min(menu.index, options.length - 1)])
        return
      }
    }
    if (menu && options.length && e.key === 'Escape') {
      e.preventDefault()
      setMenu(null)
      return
    }
    onKeyDown?.(e)
  }

  if (!rich) return <>{wrap(<Textarea ref={area} value={value} onChange={(e) => onChange(e.target.value)} className={className} onKeyDown={onKeyDown} {...rest} />)}</>

  const missing = tags.filter((t) => !find(refs, t))
  const segments: ReactNode[] = []
  let at = 0
  for (const tag of allTags) {
    const t = tag.t
    if (t.start < at) continue
    if (t.start > at) segments.push(value.slice(at, t.start))
    if (tag.type === 'person') {
      const p = people.find((x) => x.id === tag.t.id)
      segments.push(
        <span key={t.start} className={cn('rounded-full [box-decoration-break:clone]', PERSON_TONE)}>
          <span className="relative">
            <span className="opacity-0">@</span>
            <span className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2">{p?.face?.('size-[0.98em]')}</span>
          </span>
          {t.raw.slice(1)}
        </span>
      )
      at = t.end
      continue
    }
    const r = find(refs, tag.t)
    // Exactly the tag's characters: the '@' is covered by the thumbnail, the rest coloured.
    segments.push(
      <span key={t.start} className={cn('rounded-full [box-decoration-break:clone]', mirrorTone(tag.t.kind, !r))}>
        <span className="relative">
          <span className="opacity-0">{t.raw[0]}</span>
          <Thumb r={r} kind={tag.t.kind} className="absolute top-1/2 left-1/2 size-[0.98em] -translate-x-1/2 -translate-y-1/2" />
        </span>
        {t.raw.slice(1)}
      </span>
    )
    at = t.end
  }
  if (at < value.length) segments.push(value.slice(at))
  // A trailing newline needs a character after it to take its line in the mirror.
  segments.push('​')

  return (
    <div>
      {wrap(
        <div className="relative">
          <Textarea
            ref={area}
            value={value}
            onChange={(e) => {
              onChange(e.target.value)
              look(e.target.value, e.target.selectionStart ?? e.target.value.length)
            }}
            onSelect={(e) => {
              if (menu && (e.currentTarget.selectionStart ?? 0) < menu.start) setMenu(null)
            }}
            onBlur={() => setTimeout(() => setMenu(null), 120)}
            onScroll={sync}
            onKeyDown={keyDown}
            className={cn('text-transparent caret-fg selection:bg-[color-mix(in_oklab,var(--accent)_32%,transparent)] selection:text-transparent', className)}
            {...rest}
          />
          <div ref={mirror} aria-hidden data-agent-ignore className="pointer-events-none absolute top-0 left-0 box-border overflow-hidden border-solid border-transparent break-words whitespace-pre-wrap text-fg">
            {segments}
          </div>
          <AnimatePresence>
            {menu && options.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease }}
                role="listbox"
                aria-label={people.length ? 'Characters, pictures and sounds to tag' : 'Pictures and sounds to tag'}
                className="glass-strong absolute top-full left-0 z-50 mt-1.5 max-h-64 w-full min-w-56 overflow-y-auto rounded-xl border border-line-strong p-1 shadow-[0_18px_40px_-14px_rgb(0_0_0/0.7)]"
              >
                {options.map((o, i) => (
                  <button
                    key={o.type === 'ref' ? `${o.r.kind}${o.r.n}` : `p:${o.p.id}`}
                    type="button"
                    role="option"
                    aria-selected={i === menu.index}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      choose(o)
                    }}
                    className={cn('flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors', i === menu.index ? 'bg-white/[0.08] text-fg' : 'text-fg-2 hover:bg-white/[0.05]')}
                  >
                    {o.type === 'ref' ? (
                      <>
                        <Thumb r={o.r} kind={o.r.kind} className="size-7 rounded-md" />
                        <RefChip kind={o.r.kind} n={o.r.n} r={o.r} />
                        <span className="min-w-0 flex-1 truncate text-fg-3">{o.r.name}</span>
                      </>
                    ) : (
                      <>
                        {o.p.face?.('size-7')}
                        <span className="min-w-0 flex-1 truncate">@{o.p.name}</span>
                        {o.p.hint && <span className="shrink-0 text-[11px] text-fg-3">{o.p.hint}</span>}
                      </>
                    )}
                  </button>
                ))}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
      <AnimatePresence initial={false}>
        {(missing.length > 0 || (syntax === 'none' && tags.length > 0)) && (
          <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2, ease }} className="mt-1.5 overflow-hidden text-[11.5px] text-fg-3">
            {syntax === 'none' && tags.length
              ? `${modelName ?? 'This model'} paints from words — the @ tags are left out.`
              : `${missing.map((t) => refLabel(t.kind, t.n)).join(', ')} ${missing.length > 1 ? 'have' : 'has'} no ${KIND_WORD[missing[0].kind]} to point at — add one or remove the tag.`}
          </motion.p>
        )}
      </AnimatePresence>
      {(refs.length > 0 || people.length > 0) && !value.includes('@') && (
        <p className="mt-1.5 text-[11.5px] text-fg-3">
          {people.length ? `Type @ to tag a character${refs.length ? ' or point at a picture' : ''} — “@${people[0].name.trim()} says …” speaks the line in their voice.` : `Type @ to point at a picture${refs.some((r) => r.kind !== 'image') ? ' or sound' : ''}.`}
        </p>
      )}
    </div>
  )
})
