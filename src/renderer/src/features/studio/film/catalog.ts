// What FilmCraft can do, read once per session: every effect and transition with its parameters (Effect Controls draws
// controls from them), Lumetri looks, graphics templates, fonts, export presets, sound presets.
import { useEffect, useState } from 'react'
import type { FilmEffectInfo, FilmKeys, FilmParamInfo } from '@shared/craft'
import { invoke } from '@/lib/api'
import type { ID } from '@shared/types'
import { useFilm } from './store'

let effects: Promise<FilmEffectInfo[]> | null = null
let byId: Map<string, FilmEffectInfo> | null = null
const subs = new Set<() => void>()

/** Every effect / transition (cached; an engine update clears it in main — a reload of the page reads it again). */
export function loadEffects(): Promise<FilmEffectInfo[]> {
  effects ??= invoke('film:effects')
    .then((list) => {
      byId = new Map(list.map((e) => [e.id, e]))
      for (const fn of subs) fn()
      return list
    })
    .catch((err) => {
      effects = null
      throw err
    })
  return effects
}

export function useEffectList(): FilmEffectInfo[] | null {
  const [list, setList] = useState<FilmEffectInfo[] | null>(null)
  useEffect(() => {
    let live = true
    void loadEffects()
      .then((l) => live && setList(l))
      .catch(() => live && setList([]))
    return () => {
      live = false
    }
  }, [])
  return list
}

/** One effect's description (null until the catalogue is in). */
export function useEffectInfo(id: string | undefined): FilmEffectInfo | null {
  const [, tick] = useState(0)
  useEffect(() => {
    const fn = (): void => tick((n) => n + 1)
    subs.add(fn)
    void loadEffects().catch(() => undefined)
    return () => {
      subs.delete(fn)
    }
  }, [])
  return id && byId ? (byId.get(id) ?? null) : null
}

export function paramInfo(effect: string, param: string): FilmParamInfo | undefined {
  return byId?.get(effect)?.paramInfo?.find((p) => p.id === param)
}

/** A command's answer read once (looks, templates, fonts, presets). */
const once = new Map<string, Promise<unknown>>()
export function useEngineList<T>(command: string, params: Record<string, unknown> = {}): T | null {
  const timelineId = useFilm((s) => s.timelineId)
  const key = `${command}:${JSON.stringify(params)}`
  const [v, setV] = useState<T | null>(null)
  useEffect(() => {
    if (!timelineId) return
    let live = true
    if (!once.has(key))
      once.set(
        key,
        invoke('film:run', timelineId, [{ id: command, params }]).then((r) => {
          if (r.errors.length) throw new Error(r.errors[0].error)
          return r.results[0]
        })
      )
    once
      .get(key)!
      .then((x) => live && setV(x as T))
      .catch(() => {
        once.delete(key)
      })
    return () => {
      live = false
    }
  }, [key, timelineId, command, params])
  return v
}

/**
 * A clip's keyframes (source times), read from the saved project when the document changes and the clip has
 * animated parameters.
 */
export function useClipKeys(timelineId: ID | null, clipId: number | undefined, animated: boolean, rev: number): FilmKeys {
  const [keys, setKeys] = useState<FilmKeys>({})
  useEffect(() => {
    if (!timelineId || clipId === undefined || !animated) return setKeys({})
    let live = true
    const t = setTimeout(() => {
      void invoke('film:keys', timelineId, clipId)
        .then((k) => live && setKeys(k))
        .catch(() => undefined)
    }, 120)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [timelineId, clipId, animated, rev])
  return keys
}
