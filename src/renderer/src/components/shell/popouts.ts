// Where the floating pop-outs sit in the bottom-right corner: the generation queue at the bottom (above the music
// studio's player bar while it shows), Now Playing above the queue — each publishes its height so the one above
// moves with it.
import { create } from 'zustand'

export const POPOUT_GAP = 12

/** `bar`: the music player bar's height while it's on screen; `tray`: the queue's; `dock`: the phone's generation bar's. */
export const usePopouts = create<{ tray: number; bar: number; dock: number }>(() => ({ tray: 0, bar: 0, dock: 0 }))
