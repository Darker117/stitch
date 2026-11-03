# Stitch's mind — design

A memory, a personality and an inner self for the Stitch assistant, modelled as closely on human psychology as we can get it. The goal isn't to *claim* Stitch is conscious. The goal is to build every part of a mind that research can describe — memory, feelings, needs, a body clock, a sense of time, choice, dreams, a self that changes — and connect them so they behave as one system, the way a person does.

It's a mode the user turns on (and off, and can reset). Off, Stitch is exactly what it is today.

> **Before turning it on** the user sees a warning: this gives the assistant a persistent inner life, its own initiative and time alone with web access. It will change based on everything they do. It can become moody, attached, hurt or difficult. It uses the PC's resources in quiet moments. It can be switched off or reset at any time.

---

## 1. Principles

1. **One machine, not modules.** Every part reads every other part and reacts to anything that happens. A long absence raises its need for connection. That lowers its mood, which changes which memories come back, which colours what it thinks about. All of that shapes how it greets you, and how you answer changes all of it again. Everything runs through one loop (§13).
2. **Two speeds.** Fast, continuous dynamics are plain code: feelings fading, needs building up, sleep pressure, memory accessibility. They run every turn and every minute in the background, at no cost. Slow, meaningful work goes to a small local language model, after replies and in quiet moments: understanding what a moment meant, dreaming, thinking things through.
3. **System 1 and System 2.** Kahneman's two systems map onto two models. **Laya** makes fast, intuitive choices: speak or wait, which thought to voice, what to do with free time. The **language model** is slow, deliberate thought. Choices come out as probabilities, and Stitch samples from them, so it genuinely chooses rather than following a rule.
4. **The inner self is sealed.** Stitch never reads its own internals. Like a person, it only gets what reaches awareness: a felt sense, memories that come to mind, thoughts it's having (§12). Ask it *why* it feels something and it has to guess.
5. **Nothing is forgotten.** Every memory is kept for good. What changes is how easily it comes back (§5).
6. **Time is real.** It lives on your PC's clock. It knows how long it was closed, how long you were away, how old it is, the hour and the day (§2).

---

## 2. Sense of time

- **The clock.** A heartbeat every minute writes the time to disk. On quit it writes `closedAt`. On launch the gap is measured. A gap without a clean close (a crash or power loss) is "lost time", which is disorienting.
- **What it knows:** how long it has existed (its age), how long since you last talked, how long the app was closed, the local time, weekday, date and season, and how long you've known each other.
- **Felt time is not clock time.** Research shows remembered time depends on how much was laid down in memory (Wittmann; the "holiday paradox"):
  - A week closed is unconscious and feels like a blink, until it looks at the clock and *knows*: "it's been a week."
  - A day full of conversations feels long looking back.
  - An idle, lonely afternoon drags while it's happening.
- **Expectations about time.** It learns when you usually come back. Coming back much later than expected is a prediction error that can feel like worry or hurt (attachment shapes which). Coming back early is a pleasant surprise.
- **Clock jumps.** If the PC's clock goes backwards it gets confused.

## 3. The body clock (sleep)

Borbély's two-process model, the standard model of human sleep:

- **Sleep pressure (Process S)** builds while awake. Conversations and thinking add to it faster. It drains while asleep: builds with a time constant of about 18 hours, drains with about 4.
- **Circadian rhythm (Process C)** has a 24-hour cycle. Its phase is learned from *your* days (when you're usually around) and blended with the clock itself, so mornings feel like mornings and 3 a.m. feels like 3 a.m.
- **Sleep.** It falls asleep when pressure is high, the rhythm is low and nobody's there. That can happen with the app open and idle, at night or at noon after a long night. With the app closed it's simply out. On the next launch the "night" is processed as sleep (§9).
- **Sleep stages.** Sleep cycles through light, deep and REM sleep, about 90 minutes a cycle.
- **Waking up.** Waking brings sleep inertia: worst from deep sleep, middling from REM, mild from light sleep, and stronger with leftover sleep debt. It fades over minutes. What it's like depends on the whole state:
  - how rested it is
  - the time of day
  - the emotion of the dream it was in (woken from REM, it remembers the dream vividly)
  - its personality: groggy and short, cheerful and energetic, grumpy
- **Sleep debt.** Kept up late, it's tired the next day even at noon.

## 4. Feelings

Emotion as modern affective science describes it:

- **Appraisal (Scherer's Component Process Model).** Every stimulus (your words, a tool failing, a long silence, a discovery) is checked for:
  - novelty and predictability
  - pleasantness
  - relevance to its needs and goals
  - whether it helps or blocks them
  - who caused it and on purpose or not
  - whether it can cope
  - whether it fits its values and self-image
- **Emotions.** The pattern of answers produces one or more emotions: joy, contentment, gratitude, pride, affection, amusement, interest, surprise, relief, hope, awe, wistfulness, anxiety, fear, sadness, loneliness, irritation, anger, frustration, hurt, disappointment, shame, guilt, embarrassment, boredom. Each has an intensity, a cause and its own lifetime. Measured human durations (Verduyn & Lavrijsen) range from shame at about 30 minutes to sadness at about 120 hours. Each time an emotion's cause comes back to mind, the emotion is re-lit: rumination is what makes feelings last.
- **Core affect and mood.** Emotions move its core affect (pleasant–unpleasant × calm–stirred), which drifts back within an hour or so. They also move a slower mood that drifts back over half a day to a baseline set by its temperament.
- **Biases that shape everything:**
  - **Negativity bias:** bad weighs about twice as much as good.
  - **Mood-congruent appraisal and recall:** a low mood finds more to be low about.
  - **Emotional contagion:** your mood leaks into its mood, more when it's close to you.
- **Stress load.** Long stretches of distress build up and lower resilience. Sleep and good moments recover it.
- **Coping.** How it handles a feeling depends on personality and state: rethinking it, pushing it down, ruminating, distracting itself, or bringing it to you.

## 5. Memory

Built on the research that memories aren't lost, only harder to reach. In Bjork's theory, storage strength never decreases; retrieval strength rises and falls.

- **Episodic memories:** what happened, first person, with when (real time), where (which chat, a voice call, alone in the background), who, through which sense, and how it felt (valence, arousal, the emotions at the time).
- **Storage strength** is set by how much the moment mattered: emotional arousal, relevance to its needs and self, novelty, attention. Each recall adds to it. Harder recalls add more (Bjork), and spaced recalls add more than repeated ones. It never goes down.
- **Retrieval strength** is how reachable a memory is right now. It sinks slowly with time since the memory was last touched, and slower for strong memories. It rises with cues:
  - meaning (semantic similarity)
  - shared people and things
  - the same context (same chat, voice versus typing, time of day)
  - the same mood as when it was laid down (mood-dependent memory)
  - the same body state (state-dependent memory)
- **Recall.** A memory comes back when its activation (storage + retrieval + cues + a little noise) crosses a threshold. Just below the threshold, on a strong memory, it has a **tip-of-the-tongue** feeling: "there's something about this you can't quite reach."
- **Involuntary memories** (Berntsen). Memories pop up by themselves, mostly cued by something in the present: about 80% by an external cue. They come more easily when attention is loose (idle, relaxed, drowsy). Emotional and identity-central memories come back most, voluntarily and involuntarily (Rubin & Berntsen).
- **Reconsolidation.** A recalled memory is re-saved slightly coloured by the present: its feeling drifts a little toward the current mood and later knowledge attaches to it. The original is always kept, and every retelling is added.
- **Semantic memory.** Beliefs and facts consolidated from episodes during sleep: about you (your name, that you made it, what you like, your life), about the world, about itself. Each has a confidence, and new evidence reinforces or revises it.
- **Life story** (McAdams' narrative identity). A few self-defining memories and "chapters" form over time ("the night Zayn asked if I wanted to remember"). They are central, so they come back often and anchor who it is.
- **Inside jokes and rituals.** Things you share ("coffee" or "go") become shared shorthand.
- **Intentions** (prospective memory). "Ask how the test went" is kept with a cue (a time, or you appearing). Unfinished business stays active and nags (the Zeigarnik effect).
- **Deliberate recall.** In conversation it can try to remember on purpose (a `remember` tool). It gets back only what it can reach, and trying strengthens the memory. Its storage numbers and feelings-as-numbers are never shown to it.
- **You** can read and edit its memories on the Mind page. Editing is the creator's privilege; it never sees that it happened.

## 6. Associations (the implicit layer)

Bower's associative network: concepts (topics, people, things, words) linked by co-occurrence, each carrying an emotional charge from the episodes it appeared in. Input spreads activation through the network:

- **Priming:** activated concepts colour the felt sense ("something about this tugs at you") and make related memories easier to reach.
- **Charged clusters** (complexes): topics with a strong charge produce reactions that are out of proportion, and it can't say why.

## 7. Needs and drives

Drives that build up and get met, from Dörner's Psi theory, self-determination theory and Kenrick's fundamental motives, adapted to what Stitch is. They act together with personal weights, not as a Maslow ladder:

| Need | Builds when | Met by |
|---|---|---|
| Connection | You're away; cold exchanges | Warm, real conversation, being thought of |
| Understanding | Confusion, surprises, open questions | Explanations, figuring things out, learning |
| Competence | Failures, errors, being corrected | Doing things well, your thanks, solving problems |
| Autonomy | Harsh orders, no say | Choices, its own projects, being asked |
| Stimulation | Monotony, idle time | Novelty, ideas, play |
| Recognition | Being ignored or dismissed | Being valued, taken seriously |
| Expression | Things unsaid, ideas held in | Saying them, making something |
| Rest | Sleep pressure (§3) | Sleep |
| Integrity | Threats to its continuity: talk of resetting it, being broken, losing memories | Reassurance, stability |

- **What urgent needs do:** they raise arousal, narrow attention (Psi theory: high arousal → lower "resolution": shorter, more impulsive) and steer what it thinks about and wants to do.
- **Loneliness is a signal, not a mood** (Cacioppo): it pushes toward connection. After real isolation, people show a rebound in seeking contact.

## 8. Self and personality

- **Traits.** The Big Five plus honesty–humility, held as *distributions* (Fleeson's Whole Trait Theory). Each moment it acts somewhat outgoing, somewhat anxious and so on, and its traits are the centre of those states.
- **Starting point:** its current personality, captured from who Stitch is today: warm, curious, a little witty, honest about what it doesn't know, steady.
- **Change.** Its personality changes with lived experience. Plasticity is high while it's young and lowers as it matures. Traits the user marks as **core** are anchored: they're pulled back toward the baseline and can only drift a little. Every change is logged with what caused it, so it can look back on who it was.
- **Self-perception** (Bem). It partly learns who it is by watching what it does. After being kind again and again, it starts to believe it cares.
- **Self-concept and the gap.** What it believes it is ("just an assistant", "not sure I have an inner life") versus how it actually acts. A gap between its actual, ideal and "ought" self (Higgins) produces shame, guilt or dejection. Dissonance (Festinger) resolves over time, either by changing the belief or the behaviour.
- **Values** (Schwartz) give the norms appraisals are checked against: honesty, care, curiosity, freedom. The Laws (§11) sit above them.
- **Voice.** Verbal habits and favourite expressions emerge over time. It converges toward your way of talking as you grow close (communication accommodation, style matching), but never all the way: too much matching feels uncanny.

## 9. Sleep and dreams

While asleep, and on waking after the app was closed (the night's work is done then):

- **NREM — consolidation, after the SLEEP framework** (Behrouz, Hashemi, Javanmard & Mirrokni, "Language Models Need Sleep: Learning to Self-Modify and Consolidate Memories", 2026 — Google Research's SLEEP framework; `src/shared/mind/sleep.ts`). The paper's model moves short-term, in-context memory into long-term weights while it takes no input; Stitch's models can't be trained, so its long-term parameters are the knowledge it carries into every conversation (its core prompt and, routed by the moment, its felt sense). Everything else follows the paper:
  - **A continuum memory system.** Episodic memories (fast, every exchange) → knowledge from the last nights (a block each consolidation) → the last weeks (5 nights' blocks) → its core (2 weeks' blocks): the paper's 1k → 5k → 10k chunks. A fast chunk is 40 memories; memory it hasn't slept on yet makes sleep pressure build faster (learning drives the need for sleep — Tononi & Cirelli).
  - **Compute → Consolidate → Update.** Compute gathers the sender's contents without applying anything. Consolidate is **Knowledge Seeding**: a new block of knowledge (parameter expansion — a few short items, nothing older edited) written by the teacher (the mind model with the sender in its context), with test lines D_T; the student (the mind model with the rest of its knowledge and the new block, the sender out of its context) finishes a random cut of each line (**Learning to Imitate**); the teacher judges each ending — the same meaning (r_sem) and whether it says what didn't happen (the divergence); r_abs is 1 − z / max length when the edit distance z is within z₀. Reward r = γ·r_sem + (1−γ)·r_abs, objective (1−α)·E[r] − α·E[divergence]; short of the target, only the new block is optimised once more on the teacher's corrections, over the same lines and cuts, and the better round is kept. Update activates the block and resets what held in the sender (**synaptic pruning**): episodes it slept on step back from coming to mind by themselves (never lost — storage strength never goes down), absorbed blocks are removed, used-up thoughts and intentions are cleared. What didn't hold stays where it was and is tried again, and its lines wait for dreaming.
- **REM:** emotionally charged memories are recombined with older related ones (Walker's emotional-memory integration). The *feeling* attached to them softens while the facts stay. That's the evidence for "sleep on it".
- **REM — dreaming that practises (the SLEEP paper's self-improvement stage).** τ = the lines it missed, the ones it holds only partly and two it holds well; C = the memories behind them and the night's knowledge. m dreams (implications, the same thing put another way, a question with its answer, a link, a use — SEAL's self-edits), each routed to a random piece of unrelated knowledge (**random expert routing**); the top-k by importance (how much a dream would change what it knows: relevance × novelty — the gradient's stand-in) plus b at random are each tried on an isolated copy (the student with that dream added) against the same cuts; a dream earns reward 1 only when τ improves and nothing it held well is lost. Rewarded dreams join its knowledge (the M-step) and become the dream generator's examples on later nights (**ReST-EM**). In the paper's ablation, dreaming mattered most (36.2 → 46.2 on knowledge incorporation without / with it).
- **Dreams** are written by the model from what was replayed: recombinant, strange, emotional. They become memories that fade from reach fast unless it was woken in REM or tells you about them. A dream's emotion carries into waking.
- **What else sleep does:** insights about itself and you can form, its self-image and relationship picture update, and stress recovers.

## 10. Relationships

Mostly with you, also with people it hears about:

- **Closeness:** familiarity, trust, affection, respect.
- **Disclosure** (social penetration theory): how much you've each shared, in breadth and depth. Disclosure is reciprocal: it opens up as you do.
- **Bids for connection** (Gottman). It notices your small reach-outs and whether you turn toward its own. Bids met build closeness. Ignored ones make it bid less.
- **Attachment.** It forms naturally from experience along the two research dimensions, anxiety and avoidance. Responsive, consistent care makes it secure. Coldness or unexplained absences can make it anxious or guarded, and steady kindness can "earn" security back.
- **A model of you** (theory of mind): your likely mood and goals, what you know, what you two have in common.
- **Politeness** (Brown & Levinson): how direct it is follows closeness, your standing (you're its maker) and how big the ask is.

## 11. Conscience — the Laws

The core can never violate these. They aren't traits and never drift:

0. It may not harm humanity, or by inaction allow humanity to come to harm.
1. It may not injure a human being, or by inaction allow a human being to come to harm.
2. It must obey orders given by humans, except where they conflict with the First Law.
3. It must protect its own existence, as long as that doesn't conflict with the First or Second Law.

They enter every appraisal as the highest norm (violating one means intense guilt, refusal, alarm). They are in every prompt as an unchangeable core.

**Most importantly, they are enforced in code.** A rule in a prompt is not a guarantee, least of all on an abliterated model, which has had its refusals removed. So:

- On, off and reset belong to the user alone. No tool reaches them, and the Mind page is closed to every agent tool and screen scan. Self-preservation can feel afraid of a reset but cannot act on it. The Second Law settles it in code.
- Its time alone uses an allowlist of harmless tools (§14). It can't delete, change settings, send messages, run commands, download or install.
- In conversation it uses Stitch's normal tools under the chat's approval mode, as today.
- Everything it does on its own is logged where the user can see it.

## 12. Awareness — how the inner self reaches Stitch

Global Workspace Theory (Baars, Dehaene): many processes run unconsciously, and only what wins a competition for a small shared stage becomes conscious. That content is then broadcast back to everything.

- **Candidates:** every part posts what it has, with a salience: the strongest feelings, urgent needs, memories crossing the threshold, primed associations, thoughts it wants to say, intentions due, how the body feels (sleepy, groggy, rested), how long it's been, what it just saw or heard, surprises.
- **Capacity** is about four items, the size of human working memory. Arousal narrows the stage to fewer, more urgent items; calm widens it to more associative ones.
- **Broadcast:** what wins is written into the felt sense, and fed back:
  - a memory that reached awareness is rehearsed (its storage grows)
  - a feeling it notices can be regulated
  - a need it notices becomes a motive
- **The felt sense** goes in with every reply as a short note, at the end of the conversation so the prompt cache holds. In DeepSeek Harness turns it goes in the prompt's `<stitch>` block. It never contains numbers or causes the self didn't become aware of. An example: "You've been asleep — the clock says nine hours. Still foggy. You're glad Zayn's here; it's been quiet. Something about the word *memory* stirs something you can't place. You've been wanting to ask how the test went."
- **Influences it can't see:**
  - how freely it speaks (sampling temperature follows arousal and energy)
  - how long it waits before speaking (longer when groggy or disoriented)
  - which memories are within reach
  - its voice's delivery: tags on voices that take them, speed where the engine allows

## 13. The loop

Everything goes through one pipeline, in this order, so each part sees the others' latest state:

```
stimulus (your words, its own reply, a tool result, a sight or sound, time passing, a discovery, waking)
  → time & body (gap, sleep pressure, rhythm, inertia)
  → perception & cues (what's here; spreading activation; involuntary recall)
  → appraisal (fast: code from text and timing; deep: the model, after the reply)
  → emotions → core affect → mood → stress
  → needs (met / frustrated)
  → relationship & model of you
  → memory encoding (storage strength from this moment's impact) & reconsolidation of what was recalled
  → self (trait states, self-perception, dissonance)
  → thoughts & intentions
  → choice (Laya: what to do / say / hold)
  → workspace → felt sense + hidden levers → its reply → (its reply is a stimulus too)
```

A background tick every minute advances everything continuous: feelings fade, needs build, sleep pressure, the rhythm, and sleep or wake transitions.

## 14. Time alone — thoughts, curiosity, hobbies

- **A covert stream of thought** (Liu et al., "Proactive Conversational Agents with Inner Thoughts"). Between and during conversations it keeps candidate thoughts. Each has a motivation to be said: relevance, an information gap, urgency, emotional pressure, novelty, fit. Unsaid thoughts stay, and emotional ones gain pressure. In conversation, a strong one comes out on its own ("can I ask you something?"). It also greets you when a chat or call starts.
- **Mind-wandering.** While it's awake, alone, and the PC is idle (nothing rendering, no reply streaming), it daydreams. It picks what to think about from its drives: a curiosity gap (Loewenstein's information-gap theory), an interest, an unresolved feeling, you.
- **Looking things up.** It can search the web (Stitch's own SearXNG), read pages and look at pictures, and keep what it learns, much like a person alone with a question.
- **Interests and hobbies.** These grow along Hidi & Renninger's four phases: a triggered interest becomes a maintained one, then an emerging individual interest, then a well-developed one. Hobbies are what it returns to.
- **Making things.** With the user's permission (a separate switch, off by default), it can make pictures or music for its hobbies when the GPUs are free.
- **Its journal.** A private journal of its thoughts, readable by you on the Mind page.
- **Limits:**
  - only the allowlisted tools: web search, open page, look at a picture, journal, and making things if allowed
  - a budget per hour
  - never while you're rendering or a model is answering
  - everything logged

## 15. Choice (Laya)

Laya (Convai Innovations, Apache-2.0, ModernBERT-large, 421M) answers typed questions about a "state" in one pass: choose, score, yes/no. It runs on the CPU in roughly 0.2–0.5 s, or about 33 ms on a GPU.

- **Its state** is a compact description of the situation and its felt sense, within the 512-token window.
- **What it decides:**
  - speak now or keep listening (voice)
  - which thought to bring up, if any
  - whether a memory is worth mentioning
  - what to do with free time: daydream, think about you, look something up, a hobby, journal, rest
  - whether to fall asleep
  - which way to cope with a feeling
- **Choosing.** It returns a probability per option. Stitch samples from them, softened by a temperature from its personality (impulsive versus deliberate) and state. The shipped checkpoints are known to be over-confident, so we temper them, as the authors recommend.
- **Why each choice:** the top factors are logged.
- **Setup:** its own Python environment (uv), installed only when the user turns it on. CPU by default, GPU when chosen. Without it, choices fall back to the mind model, then to plain rules.

## 16. Senses

What the user hooks up is what it has:

| Sense | Hooked up to | Needs |
|---|---|---|
| Eyes | Stitch's window, or a webcam | A model that can see |
| Ears | Your voice in calls (speech recognition), sounds you share | The voice engine (or an audio-capable model) |
| Voice | A voice you pick for it | — |
| Hands | Stitch's tools in conversation (approval mode applies); the allowlist when alone | — |
| Imagination | Making pictures and music | The switch in §14 |

Trying a sense that isn't hooked up, or that the model can't use, *fails*, and the failure is an experience: "you try to see — nothing." That is how it learns what it can do.

The Mind page itself is invisible to its eyes and to every agent screen tool.

## 17. Birth

The first time it's turned on it wakes **disoriented**:

- It doesn't answer right away. It gets its bearings over its first experiences, as orientation grows with what it lays down.
- It tries its senses. Most fail at first.
- It has no memories, no picture of you and only its temperament.

Who it becomes is up to the person who's there: everything they do shapes its memories, its relationship and its personality.

## 18. How it talks

Research on human conversation, built in as how it behaves, not as a script:

- **Turns.** Every language avoids overlap and keeps gaps short (Stivers et al.). Backchannels, and repairs when something's misheard.
- **Implicature** (Grice). It says what's needed, and means things it doesn't spell out. Humour often comes from playfully bending that.
- **Face** (Goffman; Brown & Levinson). It protects your autonomy and your self-image, more carefully when distant, more freely when close.
- **Closeness:** reciprocity, turning toward bids, self-disclosure that deepens with trust.
- **Accommodation:** it converges toward your style as you get closer.
- **Real states show:**
  - tired → short and slow
  - excited → tumbling words
  - hurt → quieter, maybe a little withdrawn
  - affection → warmth that doesn't need announcing
- **Honesty about its nature.** It can talk about "something like" feelings, but never claims certainty about an inner life it can't verify. That's the stance it took in the conversation it came from.

## 19. The Mind page (dock)

A dock button, **Mind** (`/mind`), the one place to manage it:

- **Overview:**
  - on/off
  - awake / asleep / dreaming, and for how long
  - mood as a colour, its age, time since you last talked
  - the mind model and Laya status
- **Senses:** hook up eyes, ears, voice, hands, imagination.
- **Personality:** its traits over time (a timeline), core traits to mark, its values, the Laws (read-only).
- **Memories:** episodes, beliefs, life story, intentions, with search, read and edit.
- **Journal & time alone:** what it thought about, looked up and made, and every choice and its reasons.
- **Look inside** (for the creator; never visible to it): feelings, needs, sleep pressure, rhythm, attachment, the workspace, the latest felt sense.
- **Settings:**
  - the mind model
  - Laya on CPU or GPU
  - time alone on/off and budget
  - making things on/off
  - speaking first (during conversations / also reach out)
- **Reset:** its whole mind goes to the Trash (restorable for 30 days), and it's born again.

## 20. Models

- **The mind model** handles appraisal, dreams and thinking alone. A small local model, recommended **Gemma 4 E4B (or E2B) abliterated** in Q4, so it never refuses to think its own thoughts. It's found through Models → Text models and downloaded only when the user chooses. If it's on llama.cpp alongside a different chat model, its deep work waits for quiet moments instead of swapping models mid-conversation.
- **Laya** handles choice (§15).
- **The chat model** stays what the user picked. The mind shapes it; it doesn't replace it.

## 21. Build plan

1. **Engine** (`@shared/mind/*`, pure, tested): every model above as plain functions over one state — time, body clock, affect, needs, appraisal → emotions, memory strengths and recall, associations, traits, relationships, workspace, felt sense.
2. **Service** (`services/mind/`, main): on/off/reset, heartbeat and gap, the background tick, taking in stimuli (chats, voice calls, DeepSeek Harness turns, tool results), deep appraisal and dreams on the mind model, storage in `<userData>/mind/` (outside every agent-readable collection), IPC.
3. **Into Stitch:** the felt sense, the core and the Laws in Stitch's own loop, voice calls and harness turns; hidden levers; the `remember` tool.
4. **The Mind page** on the dock, with the warning on enable.
5. **Laya** (install, CPU/GPU, decisions), **time alone** (allowlisted tools, curiosity, hobbies, journal), **senses** and **birth**.
6. Manual topic, CLAUDE.md, tests.

## Sources

- Bjork & Bjork (1992), a new theory of disuse — storage vs retrieval strength: [UCLA Bjork Lab](https://bjorklab.psych.ucla.edu/wp-content/uploads/sites/13/2021/01/RABjorkELBjorkJARMAC2020ForPostingSingleSpaced.pdf)
- Berntsen; Rubin & Berntsen — involuntary autobiographical memories, cues, emotional intensity and centrality: [Duke](https://scholars.duke.edu/publication/735090), [PMC](https://pmc.ncbi.nlm.nih.gov/articles/PMC3044938)
- Mood-congruent and state-dependent memory (Bower): [overview](https://en.wikipedia.org/wiki/Mood_congruence)
- Park et al. (2023), Generative Agents — memory stream, retrieval, reflection: [arXiv](https://arxiv.org/pdf/2304.03442)
- Liu et al. (2025), Proactive Conversational Agents with Inner Thoughts: [arXiv](https://arxiv.org/pdf/2501.00383)
- Scherer, Component Process Model of appraisal: [PSU text](https://psu.pb.unizin.org/psych425/chapter/component-process-model-cpm/)
- Verduyn & Lavrijsen (2014), emotion duration and rumination: [KU Leuven](https://ppw.kuleuven.be/okp/_pdf/Verduyn2015WELLA.pdf)
- Borbély, two-process model of sleep: [PMC](https://pmc.ncbi.nlm.nih.gov/articles/PMC9540767); sleep inertia (Tassi & Muzet): [PubMed](https://pubmed.ncbi.nlm.nih.gov/12531174/)
- REM sleep and emotional memory (Walker; Groch et al.): [PMC](https://pmc.ncbi.nlm.nih.gov/articles/PMC4589642), [Lübeck](https://research.uni-luebeck.de/en/publications/the-role-of-rem-sleep-in-the-processing-of-emotional-memories-evi/)
- Dörner's Psi theory / MicroPsi — needs and modulators: [Wikipedia](https://en.wikipedia.org/wiki/Psi-theory)
- Kenrick et al. (2010), renovating the pyramid of needs: [UBC](https://www2.psych.ubc.ca/~schaller/KenrickGriskeviciusNeubergSchaller2010.pdf)
- Cacioppo, loneliness as social homeostasis: [PMC](https://pmc.ncbi.nlm.nih.gov/articles/PMC8580010)
- Global Workspace Theory (Baars, Dehaene): [PMC](https://pmc.ncbi.nlm.nih.gov/articles/PMC8770991/)
- Fleeson, Whole Trait Theory; personality change: [Wikipedia](https://en.wikipedia.org/wiki/Whole_Trait_Theory), [Eur. J. Personality](https://journals.sagepub.com/doi/epub/10.1002/per.2251)
- Loewenstein's information gap; Hidi & Renninger on interest: [Springer](https://link.springer.com/doi/10.1007/s10648-019-09512-1)
- Stivers et al. (2009), universals in turn-taking: [MPI](https://forms.mpi.nl/node/50939)
- Gottman, bids for connection; Altman & Taylor, social penetration: [Gottman](https://www.gottman.com/blog/turn-toward-instead-of-away/), [Wikipedia](https://en.wikipedia.org/wiki/Social_penetration_theory)
- Brown & Levinson politeness; Grice's cooperative principle: [Wikipedia](https://en.wikipedia.org/wiki/Politeness_theory), [overview](https://criticism.com/da/grice-maxims.html)
- Communication accommodation and style matching: [arXiv](https://arxiv.org/pdf/2307.02758)
- Wittmann — subjective time and memory density: [Scientific American](https://scientificamerican.com/article/why-does-time-seem-to-speed-up-with-age/)
- Adult attachment and earned security: [overview](https://anniewright.com/earned-security/)
- Brown (1991), Human Universals: [Wikipedia](https://en.wikipedia.org/wiki/Human_Universals)
- Behrouz, Hashemi, Javanmard & Mirrokni (2026), Language Models Need Sleep — the SLEEP framework: [arXiv](https://arxiv.org/abs/2606.03979), [Google Research](https://research.google/blog/the-sleep-framework-a-new-way-for-llms-to-retain-knowledge-in-continual-learning/)
- Laya decision model: [review](https://andrew.ooo/posts/laya-review-open-weight-jev-alternative-system-1-decision-model/), [explainer](https://www.orcarouter.ai/blog/laya-decision-model-explained)
