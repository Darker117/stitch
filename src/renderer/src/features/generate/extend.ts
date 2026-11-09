// Extending a clip happens on the Infinite Canvas now (`features/canvas/entry.ts extendOnCanvas`: a Video Extend node
// wired from the clip; main joins the result onto it, `comfy/extend-jobs.ts`). What's left here is shared.

/** The model's aspect option closest to the clip's frame. */
export function nearestAspect(w: number | undefined, h: number | undefined, options: string[]): string | undefined {
  if (!w || !h || !options.length) return undefined
  const want = w / h
  const ratio = (a: string): number => {
    const [x, y] = a.split(':').map(Number)
    return x > 0 && y > 0 ? x / y : NaN
  }
  return options.filter((o) => Number.isFinite(ratio(o))).sort((a, b) => Math.abs(Math.log(ratio(a) / want)) - Math.abs(Math.log(ratio(b) / want)))[0]
}
