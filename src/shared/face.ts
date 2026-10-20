// Whether a look keeps the face hidden — apart from `@shared/inspect` so character renders don't load the picture checks.

/** Their face is always hidden (a mask, a helmet, a visor). */
export function faceHidden(look: string | undefined): boolean {
  if (!look) return false
  return /\b(face|faces)\b[^.]{0,40}\b(hidden|covered|concealed|obscured)\b|\b(mask|masked|helmet|visor|faceplate|face ?plate|balaclava|veil)\b(?![^.]{0,30}\b(off|removed|lifted|in (his|her|their) hand))|\bfaceless\b/i.test(look)
}
