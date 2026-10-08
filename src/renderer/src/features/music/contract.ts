// Contract between the music Create side (create/*, engine/* — making songs and every Remix / Edit action
// with its dialogs) and the music library side (MusicStudio shell, library/*, player/* — lists, menus,
// the player). The library builds its Remix and Edit menus from SONG_ACTIONS and calls runSongAction.

/** Remix and Edit menu items (Suno's song menus), run by `engine/actions.tsx runSongAction`. */
export type SongAction =
  // Remix ▸
  | 'cover'
  | 'reuse-prompt'
  | 'mashup'
  | 'sample'
  | 'use-as-inspiration'
  | 'make-voice'
  | 'sing-in-voice'
  // Edit ▸
  | 'extend'
  | 'crop'
  | 'remove-section'
  | 'reverse'
  | 'adjust-speed'
  | 'fade-in'
  | 'fade-out'
  | 'add-vocal'
  | 'add-instrumental'
  | 'replace-section'
  | 'get-stems'
  | 'get-midi'
  | 'remaster'
  | 'open-in-studio'
  | 'open-in-editor'
  // Manage ▸ (also Create's cover art)
  | 'cover-art'
  | 'try-again'

export interface SongActionInfo {
  id: SongAction
  label: string
  group: 'remix' | 'edit' | 'manage'
  /** lucide icon name, for menus. */
  icon: string
  /** One line for tooltips. */
  hint: string
}
