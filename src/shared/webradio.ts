// Free radio (music studio → Radio): free music from the internet, no account or key.
// - Stations of tracks from Audius (free, artist-uploaded, a lot of EDM and lo-fi): each track plays, can be liked,
//   added to playlists and — when its artist allows downloads — downloaded into the library for offline play.
// - Live stations from Radio Browser (the free community directory of internet radio), https streams only.
// Main fetches (`services/webradio`); the renderer's player streams the https audio itself.

/** A track from a free source, as a song's `web` field (`Song.web`). */
export interface WebTrack {
  source: 'audius'
  /** The source's own id. */
  id: string
  title: string
  artist: string
  artistId?: string
  /** https stream (Audius redirects to a content node). */
  stream: string
  artwork?: string
  /** The track's page. */
  url?: string
  genre?: string
  mood?: string
  tags?: string[]
  /** Seconds. */
  duration?: number
  bpm?: number
  key?: string
  /** The artist allows downloads (not gated). */
  downloadable: boolean
  license?: string
  plays?: number
  favorites?: number
}

export interface WebTrackQuery {
  /** A source genre ("Lo-Fi", "Electronic", "House"…). */
  genre?: string
  /** Free text (search). */
  query?: string
  /** One artist's tracks. */
  artistId?: string
  /** trending = the week's most played in the genre; underground = rising artists; search = by query. */
  feed?: 'trending' | 'underground' | 'search' | 'artist'
  time?: 'week' | 'month' | 'year' | 'allTime'
  /** Only tracks that can be downloaded. */
  downloadable?: boolean
  offset?: number
  limit?: number
}

/** A live internet radio station. */
export interface LiveStation {
  source: 'radio-browser'
  id: string
  name: string
  /** https stream. */
  stream: string
  favicon?: string
  homepage?: string
  tags: string[]
  country?: string
  codec?: string
  bitrate?: number
  votes?: number
}

/** A live station the user saved (collection `radioStations`, id = the station's). */
export interface SavedStation {
  id: string
  station: LiveStation
  createdAt: number
  updatedAt: number
}

export interface LiveQuery {
  tag?: string
  name?: string
  offset?: number
  limit?: number
}

/** The stations on the Radio page (Audius genres). */
export const FREE_STATIONS: { id: string; name: string; genre: string; blurb: string; query?: string }[] = [
  { id: 'lofi', name: 'Lo-fi', genre: 'Lo-Fi', blurb: 'Chill beats to study and unwind' },
  { id: 'edm', name: 'EDM', genre: 'Electronic', blurb: 'Big drops and festival energy' },
  { id: 'house', name: 'House', genre: 'House', blurb: 'Four on the floor, all night' },
  { id: 'deep-house', name: 'Deep House', genre: 'Deep House', blurb: 'Warm, late-night grooves' },
  { id: 'techno', name: 'Techno', genre: 'Techno', blurb: 'Driving, hypnotic, dark' },
  { id: 'dnb', name: 'Drum & Bass', genre: 'Drum & Bass', blurb: 'Fast breaks, heavy bass' },
  { id: 'dubstep', name: 'Dubstep', genre: 'Dubstep', blurb: 'Wobbles and half-time weight' },
  { id: 'future-bass', name: 'Future Bass', genre: 'Future Bass', blurb: 'Bright chords, big feels' },
  { id: 'trance', name: 'Trance', genre: 'Trance', blurb: 'Euphoric builds and breakdowns' },
  { id: 'chill', name: 'Chill', genre: 'Downtempo', blurb: 'Downtempo and ambient calm' }
]

/** Live radio tags offered on the Radio page. */
export const LIVE_TAGS: { tag: string; name: string }[] = [
  { tag: 'lofi', name: 'Lo-fi' },
  { tag: 'edm', name: 'EDM' },
  { tag: 'house', name: 'House' },
  { tag: 'techno', name: 'Techno' },
  { tag: 'drum and bass', name: 'Drum & Bass' },
  { tag: 'chillout', name: 'Chillout' }
]
