// Where the floating pop-outs sit in the bottom-right corner: the generation queue at the bottom (above the music
// studio's player bar while it shows), Now Playing above the queue — each publishes its height so the one above
// moves with it.
import { create } from 'zustand'

export const POPOUT_GAP = 12

/**
 * `bar`: the music player bar's height while it's on screen; `tray`: the queue's; `dock`: the phone's generation bar's;
 * `right`: a panel docked on the window's right edge (the ComfyUI page's Workflow Builder) — the pop-outs sit left of it;
 * `lift`: a page's own bottom bar they stay above (ComfyUI's canvas toolbar); `strata`: Strata's loading pop-out (above the
 * queue, below Now Playing).
 */
export const usePopouts = create<{ tray: number; bar: number; dock: number; right: number; lift: number; strata: number }>(() => ({ tray: 0, bar: 0, dock: 0, right: 0, lift: 0, strata: 0 }))
