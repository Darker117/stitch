// ArtCraft's engines in Stitch (`@shared/craft`): FilmCraft sessions behind the Studio's Edit tab (`film.ts`) and the
// engines' own updates (`updates.ts`). Channels `craft:*` / `film:*` — phones use them too (frames travel as binary), so
// the engines always run on the PC.
import { handle } from '../../ipc'
import { cancelFilmExport, closeAllFilm, closeFilm, filmCommands, filmDoc, filmEffects, filmExport, filmFrame, filmKeys, filmRun, openFilm } from './film'
import { closeAllMotion, closeMotion, motionDoc, motionEffects, motionFrame, motionLayer, motionRender, motionRun, openMotion } from './effect'
import { checkCraftUpdates, craftStatus, startCraftUpdates } from './updates'

export function registerCraft(): void {
  handle('craft:status', () => craftStatus())
  handle('craft:checkUpdates', () => checkCraftUpdates())
  handle('film:open', (timelineId) => openFilm(timelineId))
  handle('film:doc', (timelineId) => filmDoc(timelineId))
  handle('film:run', (timelineId, steps) => filmRun(timelineId, steps))
  handle('film:frame', async (timelineId, seconds, maxSide) => (await filmFrame(timelineId, seconds, maxSide)) ?? null)
  handle('film:keys', (timelineId, clipId) => filmKeys(timelineId, clipId))
  handle('film:commands', (filter) => filmCommands(filter))
  handle('film:effects', (kind) => filmEffects(kind))
  handle('film:export', (timelineId, opts) => filmExport(timelineId, opts))
  handle('film:cancelExport', (timelineId) => cancelFilmExport(timelineId))
  handle('film:close', (timelineId) => closeFilm(timelineId))
  handle('motion:open', (timelineId) => openMotion(timelineId))
  handle('motion:doc', (timelineId) => motionDoc(timelineId))
  handle('motion:run', (timelineId, steps) => motionRun(timelineId, steps))
  handle('motion:layer', (timelineId, layer, opts) => motionLayer(timelineId, layer, opts ?? {}))
  handle('motion:frame', async (timelineId, seconds, maxSide, opts) => (await motionFrame(timelineId, seconds, maxSide, opts ?? {})) ?? null)
  handle('motion:effects', (timelineId) => motionEffects(timelineId))
  handle('motion:render', async (timelineId, opts) => ({ assetId: (await motionRender(timelineId, opts ?? {})).assetId }))
  handle('motion:close', (timelineId) => closeMotion(timelineId))
  startCraftUpdates()
}

export function shutdownCraft(): void {
  void closeAllFilm()
  void closeAllMotion()
}
