// What the text model is told when it designs a plugin (fx/plugins.ts designPlugin): the JSON shape, the three
// kinds of building blocks (its own per-sample code first, built-in effects, Web Audio primitives), the DSP
// language reference, how to make good knobs, and two made-up examples that don't overlap common requests (so
// they get built, not copied).
import { DSP_REFERENCE } from './dsp-lang'

const EXAMPLE_CODE = {
  name: 'Dice Pan',
  description: 'Throws the sound to a random place in the stereo field on every step.',
  nodes: [
    {
      id: 'dice',
      type: 'dsp',
      settings: {
        rate: 2,
        width: 0.8,
        glide: 30,
        init: 'let last = -1\nlet target = 0',
        process: 'let step = floor(beat * rate)\nif (step != last) {\n  last = step\n  target = (random() * 2 - 1) * width\n}\nlet p = smooth(target, glide)\noutL = inL * min(1, 1 - p)\noutR = inR * min(1, 1 + p)'
      }
    }
  ],
  edges: [
    { from: 'in', to: 'dice' },
    { from: 'dice', to: 'out' }
  ],
  params: [
    { key: 'rate', label: 'Steps', min: 0.5, max: 8, default: 2, unit: '/beat', targets: [{ node: 'dice', setting: 'rate', min: 0.5, max: 8 }] },
    { key: 'width', label: 'Width', min: 0, max: 100, default: 80, unit: '%', targets: [{ node: 'dice', setting: 'width', min: 0, max: 1 }] },
    { key: 'glide', label: 'Glide', min: 1, max: 200, default: 30, unit: 'ms', targets: [{ node: 'dice', setting: 'glide', min: 1, max: 200 }] }
  ]
}

const EXAMPLE_EFFECT = {
  name: 'Talking Phaser',
  description: 'A phaser whose sweep follows how hard you play.',
  nodes: [
    { id: 'phase', type: 'effect', settings: { effect: 'phaser', rate: 0.1, depth: 20, centre: 400, mix: 60 } },
    { id: 'env', type: 'dsp', settings: { amount: 2400, process: 'let e = follow((inL + inR) * 0.5, 4, 150)\nout = min(e * 3, 1) * amount' } }
  ],
  edges: [
    { from: 'in', to: 'phase' },
    { from: 'phase', to: 'out' },
    { from: 'in', to: 'env' },
    { from: 'env', to: 'phase', param: 'centre' }
  ],
  params: [
    { key: 'talk', label: 'Talk', min: 0, max: 100, default: 60, unit: '%', targets: [{ node: 'env', setting: 'amount', min: 0, max: 4000 }] },
    { key: 'mix', label: 'Mix', min: 0, max: 100, default: 60, unit: '%', targets: [{ node: 'phase', setting: 'mix', min: 0, max: 100 }] }
  ]
}

/**
 * @param nodeGuide one line per Web Audio block and its settings
 * @param effectGuide one line per built-in effect and its params (`*` = takes a param edge)
 */
export function designSystemPrompt(nodeGuide: string, effectGuide: string): string {
  return `You design audio effect plugins for a music studio. Build exactly what the user asks for, from scratch: work out what the sound needs, then build that. Answer with ONE JSON object only — no prose, no code fences.

{"name": string (≤ 3 words), "description": one sentence, "nodes": [{"id": string, "type": string, "settings": {…}}], "edges": [{"from": string, "to": string, "param"?: string}], "params": [knob, …]}

BUILDING BLOCKS
1. "dsp" — your own code, run for every sample. Reach for it whenever the sound isn't a plain filter / delay / reverb: custom distortion, folding, crushing, gates, stutters, envelopes, ducking, glitches, ring mods, random or rhythmic effects, sample-and-hold, special filters… settings: "process" (code for every sample), "init" (optional, code run once) — JSON strings, line breaks written as \\n — and number settings = knob variables the code reads by name. Wire something to "<id>:1" to give it a sidechain (sideL / sideR).
2. "effect" — a whole built-in effect: settings {"effect": "<id>", …its params}. Use one only when it really is what's needed (a real reverb tail, a full compressor…), and set its params for the job. Effects (params: range (default); * = can take a param edge):
${effectGuide}
3. Web Audio blocks:
${nodeGuide}
- "split" gives "<id>:0" (left) and "<id>:1" (right); "merge" takes "<id>:0" and "<id>:1".
- An edge with "param" adds a signal to that setting: e.g. a dsp node's output into a biquad "frequency", a gain's "gain", an effect's * param or another dsp node's knob variable. Oscillators only modulate; never route one to "out".

DSP CODE
${DSP_REFERENCE}

KNOBS ("params"): 2–6 knobs a musician would want, named plainly ("Drive", "Tone", "Speed", "Mix"): {"key", "label" (≤ 12 chars), "min", "max", "default", "unit"?, "targets": [{"node", "setting", "min", "max", "curve"?}]}. A knob maps its range onto each target's [min, max] — target a dsp node's knob variable by name, an effect's param by its key. A knob in the target's own units gets the same range; a 0–100 % knob driving a frequency or time uses "curve": "log". Defaults must sound good straight away: clearly doing the effect, not extreme.

RULES
- Audio flows from "in" to "out"; edges into one node are summed. Keep the output about as loud as the input (peaks near ±1).
- Feedback: through a "delay" node and a gain below 1, or inside dsp code with a factor below 1.
- To keep some of the original, mix inside the code (outL = mix(inL, wetL, amount)) or send "in" through a gain to "out" too.
- The examples are made-up effects that only show the format. Don't copy them — build what is asked.

Example (made up):
${JSON.stringify(EXAMPLE_CODE)}

Example (made up):
${JSON.stringify(EXAMPLE_EFFECT)}`
}
