// Showing card text: `{{char}}` / `{{user}}` macros highlighted in plain fields, and creators' notes (Markdown,
// or HTML — Chub pages often use it) rendered safely with links opening in the browser.
import { memo, useMemo, type MouseEvent } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { invoke } from '@/lib/api'
import { sanitizeHtml } from '@/lib/sanitize-html'
import { cn } from '@/lib/utils'

/** Plain text with `{{macros}}` as small pills. */
export function Macros({ text }: { text: string }): React.JSX.Element {
  const parts = text.split(/(\{\{[^{}]{1,40}\}\}|<(?:USER|BOT|user|bot)>)/g)
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <span key={i} className="mx-px rounded-[5px] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-1 font-sans text-[0.86em] font-semibold text-accent">
            {p.replace(/^\{\{|\}\}$/g, '').replace(/^<|>$/g, '')}
          </span>
        ) : (
          p
        )
      )}
    </>
  )
}

const BLOCK_HTML = /<(p|div|br|img|h[1-6]|center|span|font|table|ul|ol|li|details|summary|a)\b[^>]*>/i

function openLink(e: MouseEvent<HTMLElement>): void {
  const a = (e.target as HTMLElement).closest('a')
  if (!a) return
  e.preventDefault()
  const href = a.getAttribute('href')
  if (href && /^https?:\/\//i.test(href)) void invoke('sys:openExternal', href)
}

const PROSE = 'prose-stitch selectable text-[13px] [overflow-wrap:anywhere] [&_img]:my-2 [&_img]:inline-block [&_img]:max-h-[340px] [&_img]:max-w-full [&_img]:rounded-lg'

/** A creator's notes / page text: Markdown, or sanitized HTML when it's written in HTML. */
export const RichText = memo(function RichText({ text, className }: { text: string; className?: string }): React.JSX.Element {
  const html = useMemo(() => (BLOCK_HTML.test(text) ? sanitizeHtml(text.replace(/\n(?!\s*<)/g, '<br>\n')) : null), [text])
  const components: Components = useMemo(
    () => ({
      a: ({ node: _node, href, children }) => (
        <a
          href={href}
          onClick={(e) => {
            e.preventDefault()
            if (href && /^https?:\/\//i.test(href)) void invoke('sys:openExternal', href)
          }}
        >
          {children}
        </a>
      ),
      img: ({ node: _node, src, alt }) =>
        typeof src === 'string' && /^https:\/\//i.test(src) ? <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" onError={(e) => (e.currentTarget.style.display = 'none')} /> : null
    }),
    []
  )
  if (html !== null) return <div className={cn(PROSE, className)} onClick={openLink} dangerouslySetInnerHTML={{ __html: html }} />
  return (
    <div className={cn(PROSE, className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

/** A card blurb without the page styling some creators paste into it (CSS blocks, HTML tags). */
export function plainBlurb(text: string | undefined): string | undefined {
  if (!text) return text
  const t = text
    // CSS rules (a selector, then a block with declarations) — not {{macros}}.
    .replace(/[^{}]*[^{\s]\s*\{(?!\{)[^{}]*[:;][^{}]*\}/g, ' ')
    // …and one cut off before its closing brace.
    .replace(/[^{}]*[^{\s]\s*\{(?!\{)[^{}]*[:;][^{}]*$/, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return t || undefined
}
