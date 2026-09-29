// Standard MIDI File reader for the DAW (`music:readMidi`): notes in beats (quarter notes) per track, plus the
// first tempo. Formats 0 and 1 (format 2's independent patterns are read as tracks); a track that plays on
// several channels is split per channel. Pitch bends, controllers and sysex are skipped.
import { readFileSync, statSync } from 'node:fs'
import type { MidiNote } from '@shared/music'

export interface MidiFile {
  bpm: number
  tracks: { name: string; notes: MidiNote[] }[]
}

const GM_DRUMS = 9

/** A few General MIDI program names (for tracks without a name). */
const GM_FAMILIES = ['Piano', 'Chromatic percussion', 'Organ', 'Guitar', 'Bass', 'Strings', 'Ensemble', 'Brass', 'Reed', 'Pipe', 'Synth lead', 'Synth pad', 'Synth effects', 'Ethnic', 'Percussive', 'Sound effects']

class Reader {
  pos: number
  constructor(
    readonly buf: Buffer,
    start = 0,
    readonly end = buf.length
  ) {
    this.pos = start
  }
  get left(): number {
    return this.end - this.pos
  }
  u8(): number {
    if (this.pos >= this.end) throw new Error('The MIDI file is cut short')
    return this.buf[this.pos++]
  }
  u16(): number {
    const v = this.buf.readUInt16BE(this.pos)
    this.pos += 2
    return v
  }
  u32(): number {
    const v = this.buf.readUInt32BE(this.pos)
    this.pos += 4
    return v
  }
  /** Variable-length quantity (≤ 4 bytes). */
  vlq(): number {
    let v = 0
    for (let i = 0; i < 4; i++) {
      const b = this.u8()
      v = (v << 7) | (b & 0x7f)
      if (!(b & 0x80)) return v
    }
    return v
  }
  bytes(n: number): Buffer {
    const n2 = Math.max(0, Math.min(n, this.left))
    const out = this.buf.subarray(this.pos, this.pos + n2)
    this.pos += n2
    return out
  }
}

interface RawNote {
  channel: number
  pitch: number
  start: number
  end: number
  velocity: number
}

export function parseMidi(buf: Buffer): MidiFile {
  if (buf.length < 14 || buf.toString('latin1', 0, 4) !== 'MThd') {
    // RIFF-wrapped MIDI (.rmi): the SMF sits in the 'data' chunk.
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'RMID') {
      const at = buf.indexOf('MThd', 12, 'latin1')
      if (at > 0) return parseMidi(buf.subarray(at))
    }
    throw new Error('That is not a MIDI file')
  }
  const head = new Reader(buf, 4)
  const headLen = head.u32()
  head.u16() // format: 0, 1 and 2 all read as a list of tracks
  const ntrks = head.u16()
  const division = head.u16()
  let ticksPerBeat: number
  let smpteTicksPerSecond: number | undefined
  if (division & 0x8000) {
    // SMPTE time: frames/s × ticks/frame; converted to beats at the file's (or the default) tempo below.
    const fps = 256 - (division >> 8)
    smpteTicksPerSecond = (fps === 29 ? 29.97 : fps) * (division & 0xff)
    ticksPerBeat = 0
  } else ticksPerBeat = division || 480

  let pos = 8 + headLen
  let firstTempo: number | undefined
  const found: { name: string; notes: RawNote[] }[] = []
  for (let t = 0; t < ntrks && pos + 8 <= buf.length; t++) {
    const id = buf.toString('latin1', pos, pos + 4)
    const len = buf.readUInt32BE(pos + 4)
    const start = pos + 8
    const end = Math.min(buf.length, start + len)
    pos = end
    if (id !== 'MTrk') {
      t--
      continue
    }
    const r = new Reader(buf, start, end)
    let tick = 0
    let running = 0
    let name = ''
    let instrument = ''
    const programs = new Map<number, number>()
    const open = new Map<number, { start: number; velocity: number }[]>()
    const notes: RawNote[] = []
    const close = (channel: number, pitch: number, at: number): void => {
      const key = channel * 128 + pitch
      const stack = open.get(key)
      const on = stack?.shift()
      if (!on) return
      notes.push({ channel, pitch, start: on.start, end: Math.max(at, on.start), velocity: on.velocity })
    }
    while (r.left > 0) {
      tick += r.vlq()
      let status = r.u8()
      if (status < 0x80) {
        // Running status: this byte is the first data byte.
        if (!running) throw new Error('The MIDI file is damaged (running status without a status byte)')
        r.pos--
        status = running
      }
      if (status === 0xff) {
        const type = r.u8()
        const data = r.bytes(r.vlq())
        if (type === 0x51 && data.length >= 3 && firstTempo === undefined) firstTempo = 60_000_000 / ((data[0] << 16) | (data[1] << 8) | data[2])
        else if (type === 0x03 && !name) name = data.toString('utf8').replace(/\0+$/, '').trim()
        else if (type === 0x04 && !instrument) instrument = data.toString('utf8').replace(/\0+$/, '').trim()
        else if (type === 0x2f) break
        continue
      }
      if (status === 0xf0 || status === 0xf7) {
        r.bytes(r.vlq())
        continue
      }
      if (status >= 0xf0) {
        // System common/real-time messages don't belong in files; skip their data bytes.
        const size = status === 0xf2 ? 2 : status === 0xf1 || status === 0xf3 ? 1 : 0
        r.bytes(size)
        continue
      }
      running = status
      const kind = status & 0xf0
      const channel = status & 0x0f
      const d1 = r.u8()
      const d2 = kind === 0xc0 || kind === 0xd0 ? 0 : r.u8()
      if (kind === 0x90 && d2 > 0) {
        const key = channel * 128 + d1
        const stack = open.get(key) ?? []
        stack.push({ start: tick, velocity: d2 })
        open.set(key, stack)
      } else if (kind === 0x80 || (kind === 0x90 && d2 === 0)) close(channel, d1, tick)
      else if (kind === 0xc0 && !programs.has(channel)) programs.set(channel, d1)
    }
    // Notes never switched off end with the track.
    for (const [key, stack] of open) for (const on of stack) notes.push({ channel: Math.floor(key / 128), pitch: key % 128, start: on.start, end: Math.max(tick, on.start + 1), velocity: on.velocity })
    if (!notes.length) continue
    notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    const channels = [...new Set(notes.map((n) => n.channel))].sort((a, b) => a - b)
    for (const ch of channels) {
      const program = programs.get(ch)
      const base = name || instrument || (ch === GM_DRUMS ? 'Drums' : program !== undefined ? GM_FAMILIES[program >> 3] : `Track ${found.length + 1}`)
      const label = channels.length > 1 && (name || instrument) ? `${base} · ${ch === GM_DRUMS ? 'Drums' : `Ch ${ch + 1}`}` : base
      found.push({ name: label, notes: notes.filter((n) => n.channel === ch) })
    }
  }
  const bpm = firstTempo && Number.isFinite(firstTempo) && firstTempo > 0 ? Math.round(firstTempo * 1000) / 1000 : 120
  // SMPTE files count seconds: turn them into beats at the file's tempo.
  const tpb = ticksPerBeat || (smpteTicksPerSecond! * 60) / bpm
  const round = (v: number): number => Math.round(v * 1e6) / 1e6
  const toBeats = (n: RawNote): MidiNote => ({
    pitch: n.pitch,
    startBeats: round(n.start / tpb),
    lengthBeats: round(Math.max(1, n.end - n.start) / tpb),
    velocity: Math.round((n.velocity / 127) * 1000) / 1000
  })
  return { bpm, tracks: found.map((t) => ({ name: t.name, notes: t.notes.map(toBeats) })) }
}

export function readMidiFile(path: string): MidiFile {
  if (!/\.(mid|midi|smf|kar|rmi)$/i.test(path)) throw new Error('That is not a MIDI file')
  if (statSync(path).size > 32 * 1024 * 1024) throw new Error('That MIDI file is too large')
  return parseMidi(readFileSync(path))
}

// ─── Writing (tests; a DAW export may use it later) ──────────────────────────

function vlqBytes(v: number): number[] {
  const out = [v & 0x7f]
  v >>= 7
  while (v > 0) {
    out.unshift((v & 0x7f) | 0x80)
    v >>= 7
  }
  return out
}

/** A format-1 SMF: a tempo track, then one track per entry (notes in beats). */
export function writeMidi(bpm: number, tracks: { name: string; channel?: number; notes: MidiNote[] }[], ticksPerBeat = 480): Buffer {
  const chunk = (body: number[]): Buffer => {
    const b = Buffer.alloc(8 + body.length)
    b.write('MTrk', 0, 'latin1')
    b.writeUInt32BE(body.length, 4)
    Buffer.from(body).copy(b, 8)
    return b
  }
  const uspb = Math.round(60_000_000 / bpm)
  const tempo = chunk([0, 0xff, 0x51, 3, (uspb >> 16) & 0xff, (uspb >> 8) & 0xff, uspb & 0xff, 0, 0xff, 0x2f, 0])
  const trackChunks = tracks.map((t) => {
    const ch = (t.channel ?? 0) & 0x0f
    const events: { tick: number; bytes: number[] }[] = []
    for (const n of t.notes) {
      const s = Math.round(n.startBeats * ticksPerBeat)
      const e = Math.max(s + 1, Math.round((n.startBeats + n.lengthBeats) * ticksPerBeat))
      events.push({ tick: s, bytes: [0x90 | ch, n.pitch & 0x7f, Math.max(1, Math.min(127, Math.round(n.velocity * 127)))] })
      events.push({ tick: e, bytes: [0x80 | ch, n.pitch & 0x7f, 0] })
    }
    events.sort((a, b) => a.tick - b.tick || (a.bytes[0] & 0xf0) - (b.bytes[0] & 0xf0))
    const name = Buffer.from(t.name, 'utf8')
    const body: number[] = [0, 0xff, 0x03, ...vlqBytes(name.length), ...name]
    let last = 0
    for (const ev of events) {
      body.push(...vlqBytes(ev.tick - last), ...ev.bytes)
      last = ev.tick
    }
    body.push(0, 0xff, 0x2f, 0)
    return chunk(body)
  })
  const head = Buffer.alloc(14)
  head.write('MThd', 0, 'latin1')
  head.writeUInt32BE(6, 4)
  head.writeUInt16BE(1, 8)
  head.writeUInt16BE(1 + tracks.length, 10)
  head.writeUInt16BE(ticksPerBeat, 12)
  return Buffer.concat([head, tempo, ...trackChunks])
}
