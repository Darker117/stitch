// Face cascades for bubble placement (`../face-cascade.ts`): small OpenCV-format LBP cascades, read once.
// Where each file comes from and its licence: `README.md` next to them.
import type { FaceFinder } from '../bubble-map'
import { parseCascade } from '../face-cascade'
import anime from './lbpcascade_animeface.xml?raw'
import frontal from './lbpcascade_frontalface.xml?raw'

/**
 * Drawn faces (anime / manga / comic) and photographed ones, each with the agreement that works for it on story
 * stills (measured on real ones: drawn faces get 3–30 votes and their look-alikes 1–2; the photo cascade is
 * noisier on drawn pictures, where its look-alikes reach 5).
 */
export function loadCascades(): FaceFinder[] {
  return [
    { cascade: parseCascade(anime), minVotes: 3 },
    { cascade: parseCascade(frontal), minVotes: 6 }
  ]
}
