// Open a workflow on the ComfyUI page's canvas from anywhere (the Director's "Open in ComfyUI"): switch the page to the
// ComfyUI the graph was built for, show the page, wait for ComfyUI's frontend, then load the graph.
import type { ApiGraph } from '@shared/comfy-workflows'
import type { ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { navigateApp } from '@/lib/agent/app-nav'
import { canvasOnScreen, useComfyPage } from './store'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export async function openOnCanvas(graph: ApiGraph, name: string, connectorId?: ID): Promise<void> {
  if (connectorId && useComfyPage.getState().connectorId !== connectorId) useComfyPage.getState().set({ connectorId })
  if (!navigateApp('/comfyui')) throw new Error('No Stitch window is showing pages.')
  let id: ID | undefined
  for (let i = 0; i < 60 && !(id = canvasOnScreen()); i++) await sleep(250)
  if (!id) throw new Error('The ComfyUI page didn’t open its canvas — is its ComfyUI running?')
  for (let i = 0; i < 80; i++) {
    try {
      if ((await invoke('comfy:canvasRead', id)).ready) break
    } catch {
      // the frame is still loading
    }
    await sleep(500)
  }
  await invoke('comfy:canvasLoad', id, { graph, name })
}
