// Skill actions shared by the Skills page, the detail sheet and the editor.
import { create } from 'zustand'
import type { SkillArea, SkillDoc } from '@shared/types'
import { capabilityInfo, slugify, type SkillDraft } from '@shared/skills'
import { errorText, invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

/** Permissions the skill asks for that the user hasn't approved. */
export function missingGrants(s: Pick<SkillDoc, 'capabilities' | 'grants'>): string[] {
  return s.capabilities.filter((c) => capabilityInfo(c).valid && !s.grants.includes(c))
}

export function isOn(s: SkillDoc): boolean {
  return s.native === 'web' ? useSettings.getState().settings?.web?.enabled !== false : s.enabled
}

const refreshRecipes = (s: SkillDoc): void => {
  if (s.workflows?.length) void useGen.getState().refreshRecipes()
}

/** Ask before enabling a skill whose permissions aren't approved yet (the ApproveDialog answers). */
export const useApproval = create<{ skill: SkillDoc | null }>(() => ({ skill: null }))

export async function setEnabled(s: SkillDoc, on: boolean, opts: { grants?: string[] } = {}): Promise<void> {
  if (on && !opts.grants && missingGrants(s).length) {
    useApproval.setState({ skill: s })
    return
  }
  try {
    if (s.native === 'web') await useSettings.getState().update({ web: { enabled: on } })
    await db.patch('skills', s.id, { enabled: on, ...(opts.grants ? { grants: opts.grants } : {}), updatedAt: Date.now() })
    refreshRecipes(s)
  } catch (err) {
    toast.error('Could not change the skill', errorText(err))
  }
}

export async function setGrant(s: SkillDoc, cap: string, on: boolean): Promise<void> {
  const grants = on ? [...new Set([...s.grants, cap])] : s.grants.filter((g) => g !== cap)
  await db.patch('skills', s.id, { grants })
}

export async function setAreaOn(s: SkillDoc, area: SkillArea, on: boolean): Promise<void> {
  const off = new Set(s.areaOff ?? [])
  if (on) off.delete(area)
  else off.add(area)
  await db.patch('skills', s.id, { areaOff: [...off] })
  if (area === 'generate') refreshRecipes(s)
}

export async function exportSkill(s: SkillDoc): Promise<void> {
  try {
    const dest = await invoke('sys:saveDialog', { defaultPath: `${s.slug}.zip`, filters: [{ name: 'Skill', extensions: ['zip'] }] })
    if (!dest) return
    const path = await invoke('skills:export', s.id, dest)
    toast.success(`${s.name} exported`, isPhone ? 'Saved on your PC.' : path)
    void invoke('sys:showInFolder', path).catch(() => {})
  } catch (err) {
    toast.error('Could not export', errorText(err))
  }
}

export async function copySkillText(s: SkillDoc): Promise<void> {
  try {
    const text = await invoke('skills:text', s.id)
    await navigator.clipboard.writeText(text)
    toast.success('SKILL.md copied', s.workflows.length ? 'Tools are inline; workflows and other files are only in the .zip export.' : 'Paste it anywhere — Import → Paste reads it back.')
  } catch (err) {
    toast.error('Could not copy', errorText(err))
  }
}

export async function deleteSkill(s: SkillDoc): Promise<boolean> {
  try {
    await invoke('skills:delete', s.id)
    refreshRecipes(s)
    toast.success(`${s.name} removed`, isPhone ? undefined : 'Its folder is in the Recycle Bin.')
    return true
  } catch (err) {
    toast.error('Could not remove', errorText(err))
    return false
  }
}

export function emptyDraft(): SkillDraft {
  return {
    slug: '',
    name: '',
    description: '',
    version: '1.0.0',
    author: useSettings.getState().settings?.userName || undefined,
    areas: ['chat'],
    capabilities: [],
    grants: [],
    instructions: '',
    prompts: {},
    formats: [],
    tools: [],
    workflows: []
  }
}

/** The editor's copy of a skill (`copy` = a new skill based on it, e.g. to change a built-in). */
export function draftFrom(s: SkillDoc, copy = false): SkillDraft {
  return {
    id: copy ? undefined : s.id,
    slug: copy ? slugify(`${s.slug}-copy`) : s.slug,
    name: copy ? `${s.name} (copy)` : s.name,
    description: s.description,
    version: s.version,
    author: copy ? useSettings.getState().settings?.userName || s.author : s.author,
    license: s.license,
    icon: s.icon,
    areas: [...s.areas],
    capabilities: [...s.capabilities],
    grants: copy ? [...s.capabilities] : [...s.grants],
    instructions: s.instructions,
    prompts: { ...s.prompts },
    formats: [...(s.formats ?? [])],
    tools: s.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, code: t.code, timeout: t.timeout })),
    workflows: s.workflows.map((w) => ({ ...w }))
  }
}
