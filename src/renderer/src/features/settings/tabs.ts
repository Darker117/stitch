// The Settings page's tabs, in order — one list for the page (`SettingsPage.tsx`, which adds the icons) and for
// agents (`lib/agent/tools/app-util.ts SETTINGS_TABS`: navigate, app_guide, the page in words), so neither misses one.

export type SettingsTab = 'general' | 'memory' | 'appearance' | 'sound' | 'images' | 'gpus' | 'computers' | 'engine' | 'server' | 'agents' | 'automations' | 'storage' | 'backups' | 'chub' | 'phone' | 'updates' | 'about'

/** `detail`: what's on it, for agents. `pc`: settings of the PC itself — hidden while the phone app runs without it (`lib/offline.ts`). */
export const SETTINGS_TAB_LIST: readonly { value: SettingsTab; label: string; detail?: string; pc?: boolean }[] = [
  { value: 'general', label: 'General', detail: 'profile, default text model, voice provider' },
  { value: 'memory', label: 'Memory', detail: 'what Stitch remembers about you in every chat: on / off, use other chats, the list (add, edit, delete)' },
  { value: 'appearance', label: 'Appearance', detail: 'background, wallpaper, accent colours' },
  { value: 'sound', label: 'Sound', detail: 'microphone and speaker' },
  { value: 'images', label: 'Images', detail: 'image model + settings per kind of picture: chat, edits, portraits, sheets, locations, director, covers, artwork, avatar' },
  { value: 'gpus', label: 'GPUs', detail: 'which GPU runs what, free GPU memory', pc: true },
  { value: 'computers', label: 'Computers', detail: 'linked PCs', pc: true },
  { value: 'engine', label: 'Text engine', detail: 'llama.cpp (engine / hardware / runtime) and Strata (part=strata: the big local model — install, start, models, sharing the GPUs)', pc: true },
  { value: 'server', label: 'Model server', detail: 'Stitch as a local inference server like LM Studio for other apps (rabbit OS3…): on / off, port, this PC or the network, keys, CORS, idle unload, what’s loaded (eject), the models it serves (text, pictures, edits, voice, hearing, embeddings) and the call log', pc: true },
  { value: 'agents', label: 'Agents', detail: 'DeepSeek Harness on/off, start with Stitch, start / stop', pc: true },
  { value: 'automations', label: 'Automations', detail: 'where create-with-AI flows run', pc: true },
  { value: 'storage', label: 'Models & storage', detail: 'folders, ffmpeg', pc: true },
  { value: 'backups', label: 'Backups', detail: 'restore points: list, make one, restore, keep for, space', pc: true },
  { value: 'chub', label: 'Chub.ai', detail: 'account', pc: true },
  { value: 'phone', label: 'Phone', detail: 'remote access' },
  { value: 'updates', label: 'Updates', pc: true },
  { value: 'about', label: 'About' }
]
