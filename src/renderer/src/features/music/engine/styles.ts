// Style vocabulary for the Styles box: suggestion chips that fit what's typed, the shuffle (a fresh style idea,
// no model needed), the browse popover's categories, and the user's taste (styles of songs they liked).
import type { Song } from '@shared/music'

export const STYLE_GROUPS: { label: string; tags: string[] }[] = [
  {
    label: 'Genres',
    tags: [
      'pop', 'indie pop', 'synthpop', 'dream pop', 'k-pop', 'j-pop', 'city pop', 'rock', 'indie rock', 'alt rock', 'post-rock', 'punk', 'pop punk', 'metal', 'metalcore',
      'hip hop', 'boom bap', 'trap', 'drill', 'lo-fi hip hop', 'r&b', 'neo soul', 'soul', 'funk', 'disco', 'house', 'deep house', 'techno', 'trance', 'drum and bass',
      'dubstep', 'uk garage', 'synthwave', 'hyperpop', 'ambient', 'downtempo', 'jazz', 'bossa nova', 'blues', 'country', 'folk', 'bluegrass', 'reggae', 'afrobeats',
      'amapiano', 'latin pop', 'reggaeton', 'cinematic', 'orchestral', 'classical', 'gospel', 'musical theatre', 'anime opening', 'video game', 'chiptune'
    ]
  },
  {
    label: 'Moods',
    tags: ['uplifting', 'euphoric', 'melancholic', 'bittersweet', 'dreamy', 'dark', 'moody', 'nostalgic', 'romantic', 'playful', 'aggressive', 'epic', 'hopeful', 'haunting', 'chill', 'sensual', 'triumphant', 'mysterious', 'anthemic', 'intimate']
  },
  {
    label: 'Instruments',
    tags: [
      'warm piano', 'rhodes', 'acoustic guitar', 'fingerpicked guitar', 'distorted guitar', 'jangly guitar', 'slap bass', 'groovy bassline', '808 bass', 'sub bass', 'analog synth',
      'arpeggiated synth', 'lush pads', 'strings', 'string quartet', 'brass section', 'saxophone', 'flute', 'violin', 'cello', 'harp', 'kalimba', 'music box', 'choir',
      'live drums', 'breakbeat', 'four on the floor', 'trap hi-hats', 'brushed snare', 'handclaps', 'shakers', 'taiko drums', 'banjo', 'pedal steel', 'organ'
    ]
  },
  {
    label: 'Vocals',
    tags: ['female vocals', 'male vocals', 'breathy vocals', 'soulful vocals', 'raspy vocals', 'falsetto', 'powerful belting', 'soft whispered vocals', 'rap verses', 'harmonies', 'gang vocals', 'vocal chops', 'duet', 'choir vocals']
  },
  {
    label: 'Production',
    tags: ['lo-fi', 'tape saturation', 'vinyl crackle', 'reverb-heavy', 'polished', 'wide stereo', 'punchy mix', 'minimal', 'lush', 'gritty', 'crisp', 'sidechain', 'live room', 'bedroom pop', '80s production', '90s production', 'glitchy']
  },
  {
    label: 'Tempo',
    tags: ['slow tempo', 'mid-tempo', 'upbeat', 'fast tempo', 'half-time', '70 bpm', '90 bpm', '120 bpm', '140 bpm', '174 bpm']
  }
]

const byGroup = (label: string): string[] => STYLE_GROUPS.find((g) => g.label === label)?.tags ?? []

/** Tags of a style line (lowercase, trimmed). */
export function tagsOf(style: string | undefined): string[] {
  return (style ?? '')
    .split(/[,\n;]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
}

/** Append a tag to a style line (no duplicates). */
export function appendTag(style: string | undefined, tag: string): string {
  const tags = tagsOf(style)
  if (tags.includes(tag.toLowerCase())) return style ?? ''
  const base = (style ?? '').trim().replace(/[,\s]+$/, '')
  return base ? `${base}, ${tag}` : tag
}

function rand<T>(list: T[], n: number, seed: () => number = Math.random): T[] {
  const pool = [...list]
  const out: T[] = []
  while (out.length < n && pool.length) out.push(pool.splice(Math.floor(seed() * pool.length), 1)[0])
  return out
}

/** Words that tend to go with what's typed (loosely: same family), plus a few wildcards. */
const AFFINITY: [RegExp, string[]][] = [
  [/lo-?fi|chill|study/, ['vinyl crackle', 'rhodes', 'brushed snare', 'mellow', 'tape saturation', 'jazzy chords']],
  [/metal|rock|punk/, ['distorted guitar', 'live drums', 'gang vocals', 'aggressive', 'breakdown', 'powerful belting']],
  [/trap|drill|hip ?hop|rap/, ['808 bass', 'trap hi-hats', 'dark', 'rap verses', 'hard-hitting', 'vocal chops']],
  [/house|techno|trance|edm|dance|garage/, ['four on the floor', 'sidechain', 'euphoric', 'analog synth', 'rolling bassline', 'vocal chops']],
  [/jazz|soul|r&b|neo/, ['rhodes', 'upright bass', 'smooth', 'saxophone', 'soulful vocals', 'late night']],
  [/folk|country|acoustic|bluegrass/, ['acoustic guitar', 'fingerpicked guitar', 'harmonies', 'banjo', 'warm', 'storytelling']],
  [/orchestral|cinematic|epic|score/, ['strings', 'brass section', 'choir', 'taiko drums', 'epic', 'swelling crescendo']],
  [/synth|wave|80s|retro/, ['analog synth', 'gated reverb drums', 'arpeggiated synth', 'neon', 'nostalgic', '80s production']],
  [/pop/, ['catchy hook', 'polished', 'upbeat', 'handclaps', 'lush pads', 'female vocals']],
  [/ambient|dream|shoegaze/, ['lush pads', 'reverb-heavy', 'dreamy', 'ethereal', 'slow tempo', 'shimmering guitars']]
]

/** Suggestion chips for the Styles box: related to what's typed, skipping what's there. */
export function suggestTags(style: string | undefined, n = 8, extra: string[] = []): string[] {
  const have = new Set(tagsOf(style))
  const s = (style ?? '').toLowerCase()
  const related = AFFINITY.filter(([re]) => re.test(s)).flatMap(([, t]) => t)
  const pool = [...new Set([...extra, ...related, ...rand(byGroup('Moods'), 4), ...rand(byGroup('Instruments'), 5), ...rand(byGroup('Genres'), 4), ...rand(byGroup('Production'), 2)])]
  return pool.filter((t) => !have.has(t)).slice(0, n)
}

/** Shuffle: a fresh, coherent style idea from the vocabulary (instant, no model). */
export function shuffleStyle(opts: { instrumental?: boolean; vocalGender?: 'male' | 'female' } = {}): string {
  const [genre] = rand(byGroup('Genres'), 1)
  const related = AFFINITY.find(([re]) => re.test(genre))?.[1] ?? []
  const moods = rand(byGroup('Moods'), 2)
  const inst = rand([...related.filter((t) => byGroup('Instruments').includes(t)), ...byGroup('Instruments')], 2)
  const prod = rand(byGroup('Production'), 1)
  const second = Math.random() < 0.45 ? rand(byGroup('Genres').filter((g) => g !== genre), 1) : []
  const vocals = opts.instrumental ? [] : opts.vocalGender ? [`${opts.vocalGender} vocals`] : rand(byGroup('Vocals').slice(0, 9), 1)
  const tempo = rand(byGroup('Tempo').slice(0, 5), 1)
  return [...new Set([genre, ...second, ...moods, ...inst, ...vocals, ...prod, ...tempo])].join(', ')
}

/** "My Taste": the style words that come up most in songs the user liked (or played most). */
export function tasteWords(songs: Song[], n = 5): string[] {
  const liked = songs.filter((s) => s.liked && !s.trashedAt)
  const pool = liked.length ? liked : [...songs].filter((s) => !s.trashedAt && (s.plays ?? 0) > 1).sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0)).slice(0, 12)
  const count = new Map<string, number>()
  for (const s of pool) for (const t of new Set(tagsOf(s.style))) if (t.length < 32) count.set(t, (count.get(t) ?? 0) + 1)
  return [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([t]) => t)
}

/** Style words shared by a set of songs (Inspo playlist): tags two or more of them have, else the one song's lead tags. */
export function commonTags(songs: Song[], n = 6): string[] {
  const count = new Map<string, number>()
  for (const s of songs) for (const t of new Set(tagsOf(s.style))) if (t.length < 32) count.set(t, (count.get(t) ?? 0) + 1)
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1])
  const shared = ranked.filter(([, c]) => c >= 2).map(([t]) => t)
  if (shared.length || songs.length > 1) return shared.slice(0, n)
  return ranked.slice(0, Math.min(n, 3)).map(([t]) => t)
}

/** Merge two style lines (mashup), alternating so both come through. */
export function mergeStyles(a: string | undefined, b: string | undefined, max = 12): string {
  const x = tagsOf(a)
  const y = tagsOf(b)
  const out: string[] = []
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] && !out.includes(x[i])) out.push(x[i])
    if (y[i] && !out.includes(y[i])) out.push(y[i])
  }
  return out.slice(0, max).join(', ')
}

/** Song description ideas (the Simple box placeholder and its dice). */
export const SONG_IDEAS = [
  'Operatic death metal song about drowning in daylight',
  'Sunny bossa nova about a cat who runs a tiny café',
  'Lo-fi rainy-night study beat with soft piano',
  'Anthemic pop-punk song about leaving a small town at 18',
  'Cinematic orchestral piece for the last stand of a fallen kingdom',
  'Late-night neo soul love song over rhodes and brushed drums',
  'Synthwave drive through a neon city in 1986',
  'Upbeat afrobeats summer anthem about dancing with friends',
  'Haunting folk ballad about a lighthouse keeper and the sea',
  'Hyperpop breakup song with glitchy vocal chops',
  'Chill house track for a sunset rooftop',
  'Country story song about an old truck that never quits',
  'Epic anime opening about chasing a dream across the stars',
  'Dreamy shoegaze about summers that never come back'
]

export const SOUND_IDEAS = [
  'crackling campfire at night with crickets',
  'punchy 808 kick with a long tail',
  'lo-fi drum loop with vinyl crackle, 90 BPM',
  'heavy wooden door creaks open in a stone hall',
  'retro video game coin pickup',
  'rain on a tin roof, distant thunder',
  'warm rhodes chord stab in C minor',
  'sci-fi door whoosh',
  'deep house bassline loop',
  'orchestral hit with timpani'
]

export const KEYS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'].flatMap((n) => [`${n} major`, `${n} minor`])
