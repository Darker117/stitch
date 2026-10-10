// The Stitch manual for agents: what every area does, how it works underneath, where things live and common tasks
// step by step. `app_guide` serves it by topic or search (renderer `lib/agent/tools/guide.ts`, which adds the live
// parts: the tool catalogue, every setting from the settings schema, the installed models / recipes and the pages),
// and a short map of it goes into every agent prompt (`appMap`: Stitch's own loop, voice chat, DeepSeek Harness's
// AGENTS.md and the MCP server's instructions). Keep a topic in step with CLAUDE.md when its area changes.

export interface ManualTopic {
  id: string
  title: string
  /** One line: what the topic answers (the topic list shows it). */
  summary: string
  body: string
  /** Related topics. */
  see?: string[]
}

export const MANUAL: ManualTopic[] = [
  {
    id: 'overview',
    title: 'Stitch at a glance',
    summary: 'What Stitch is, its areas, and what runs underneath',
    see: ['navigation', 'comfyui', 'text-models', 'voice', 'agents'],
    body: `Stitch is a local-first creative studio on the user's own PC and GPUs: pictures, video clips with sound, music, voices, characters and interactive stories (AI Dungeon style), plus a chat with agents that can operate all of it. A phone app mirrors it.

Areas (pages): Chat (start page, every conversation), Stories (scenarios, stories being played, the Composer, Chub.ai), Characters (cast, Character Studio node workflows), Generate (images / video / audio / Voice studio), Studio (video editor) and Music studio (+ the DAW), Assets (the library), Projects, Agents (agents + workspaces), Models, Skills, Connectors, Settings.

Underneath: ComfyUI renders pictures, clips and music through built-in recipes and a job queue (Stitch can run its own ComfyUI per GPU and borrow linked PCs' GPUs); a local voice engine (Qwen3-TTS, Kokoro, Pocket TTS) speaks and makes voices; text models come from connectors (LM Studio, Ollama, Stitch's own llama.cpp engine, OpenAI, Anthropic, OpenRouter, Gemini); an automation planner decides where models load when one action needs several (text → pictures → voice) so GPU memory isn't overrun. Everything the user makes is a document in Stitch's store plus files in the library folder; renders never stay in ComfyUI's own output folders.

What goes online: only what the user uses — cloud text models, web search (Stitch's own SearXNG on the PC), Chub.ai, Civitai / Hugging Face downloads, updates. API keys are stored encrypted and never shown to agents.`
  },
  {
    id: 'navigation',
    title: 'Moving around',
    summary: 'Pages, the dock, the command palette and the phone tab bar',
    see: ['ui-control'],
    body: `Desktop navigation is the dock: a floating column of buttons at the left that opens from the round toggle at the bottom (Ctrl+B). Drag it (the capsule or any button) to move it: up and down the left edge, round the top-left corner and along the title bar, where it becomes a slimmer row that opens towards the side with more room and the page runs to the left border; dropped on the Stitch logo it takes the logo's place and the unicorn becomes its button (tool: dock — state / open / close / move). It holds New chat, Stories, Characters, Generate, Studio, Assets, and under More: Projects, Agents, Models, Skills, Connectors, plus recent chats, the ComfyUI status button, the update button and the profile (Settings). Ctrl+K opens the command palette (jump to any page or action, e.g. "Free GPU memory"). Renders show in the generation queue in the bottom-right corner (see jobs). A song keeps playing when you leave the music studio: Now Playing pops out above the queue — the song at rest; hover it for play / pause, previous / next, the playhead and what's up next, Open in Music and Close (stops it). The brand mark top left wears a holographic foil in the theme's colours and ripples in when Stitch starts (hover it to play the ripple again). The phone app has a tab bar whose rings button pops out the other pages; the rings button can be dragged off the bar to float anywhere on screen, or onto the Stitch logo in the top bar (it takes the logo's place); there a tap opens the other pages as a radial menu around it — swipe along the ring to turn it when they don't all fit (drag it back onto the bar to dock it again). On a tablet (a screen whose shorter side is at least 600 px) the phone app has the PC's chrome instead: the same dock — dragged by touch along the left edge, round the corner and along the top, or onto the logo — the brand in a title band under the status bar with the PC pill at its right end (where the dock's top row stops), the generation queue and Now Playing as pop-outs, and the Director window; a tablet with a keyboard has the PC's shortcuts (Ctrl+K, Ctrl+B, Ctrl+N).

Agents move the user with navigate (a page by name, a Settings / Models / Music library tab with section, or one item with open: { kind, id or name }). find looks up anything the user made by name. Routes: / (new chat), /chat/<id>, /stories, /stories/new, /stories/compose, /stories/chub, /stories/scenario/<id>, /play/<id> (playing a story), /characters, /characters/<id>, /characters/studio, /characters/chub, /generate/image|video|audio|voice, /studio, /studio/<timeline id>, /studio/music, /studio/music/library/<tab>, /studio/music/song/<id>, /studio/music/project/<id> (DAW), /assets, /projects, /projects/<id>, /models?tab=…, /skills, /connectors, /agents, /agents/workspace/<id>, /settings?tab=….`
  },
  {
    id: 'chat',
    title: 'Chat',
    summary: 'Conversations, the agent in each chat, models, attachments, approvals',
    see: ['agents', 'voice-chat', 'text-models', 'skills'],
    body: `The start page is a new chat. Each chat runs on an agent (Stitch by default — the agent that operates the whole app) and a text model (the model picker in the chat header; default in Settings → General). Typing sends; the send button with an empty box starts a voice chat. The "+" in the box attaches pictures, audio and video from the library or any file from the PC — vision models see pictures; other files go with the message as their paths (small text files inline). Replies can call tools; renders appear in the chat as cards that follow the job.

Under the box is the tray: Choose project (the workspace folder the agent works in — recent workspaces, No folder, New folder, Add a folder you have — and the Stitch project), Files, and Plugins (switch skills on / off for this chat; chat {action:"skill"}). Next to "Ask before generating" is the approval pill — how the agent's actions are approved in this chat (default: the agent's own setting; chat {action:"approvals"}): Ask for approval (always asks to edit external files and use the internet), Approve for me (asks only for actions detected as potentially unsafe: deleting or writing outside the workspace, system commands, unknown internet hosts, publishing, keys and passwords), Full access (no prompts; harness sessions run unsandboxed). Raising it is always the user's yes. In every mode agents never type passwords or keys, never answer approval cards and never switch off "Ask before generating". A long harness turn shows a strip above the box: steps, time, the plan's progress, Stop.

On the tray's right: the model, its thinking effort and the context ring. Effort (chat {action:"effort", level}) is Off / Low / Medium / High / Max — how much the model thinks before it answers; the popover's slider marks the model's Recommended level (unset = recommended; voice chat = off unless set). The pill shows the level a reply really runs at: one the model doesn't have runs at the nearest it has, and the popover says so ("This model has no Max — runs at High"); harness agents with a model of their own offer their engine's levels. Each backend gets it its own way: OpenAI / Gemini reasoning_effort, OpenRouter reasoning, Claude adaptive thinking with output_config.effort (or a thinking budget on older Claude), Ollama / LM Studio / llama.cpp levels for models that have them (gpt-oss); models that only switch thinking on or off (Qwen3, DeepSeek-R1-style) are budget-forced — Stitch stops the thinking at the level's budget (1k / 4k / 12k tokens; Max = no limit) and the reply carries on without it. Models that don't think show no pill, and the model picker tags the ones that do "Thinking" (llama.cpp reads it from the GGUF's chat template; LM Studio, Ollama and OpenRouter say; other servers go by the model's name). The ring shows how full the context is at the last request (provider-reported tokens; exact with Stitch's llama.cpp; estimated otherwise) against the chat's window; hover for "Context 683.8k / 1M (68%) · replies up to 8k", click for a bar that fills with what's used (split into instructions, tools, summary, messages, tool results, attachments, thinking, reply), "N until it's full and compacts", Compact session, the model's token limits and rate limits when a cloud provider reports them. Token limits (per model, for every chat and voice chat on it; chat_context {action:"limits", context_length, max_tokens, voice_max_tokens}): Context length — local models (LM Studio, Ollama, llama.cpp) are loaded with as much context as the conversation needs (16k, 32k, 64k… up to 128k or the model's most) unless a length is chosen; hosted models' windows are the provider's — and Longest reply / Longest spoken reply, each its own (Auto = 8k typed, 1.5k spoken; never more than the model can write — the list stops at "the model's most"; the effort popover has Longest reply too). Thinking comes on top of a reply ("Up to 8k reply + up to 4k thinking at Medium"): local models are loaded with room for both, and a chat counts it when it decides it's full. A reply that stops at its limit says so under it ("The reply hit its 8k-token limit.") with Continue, Raise limit and — when it spent all its room thinking — Lower effort; a tool call cut off mid-way is never run (the agent is told to split it), and a typed turn tries such a step once more with twice the room (or compacts first when the context window was full). Voice mode has the same ring at the top right. Compacting (chat_context {action:"compact"}, or automatically by Settings → Agents → Compact long chats: default when it's full — the next reply wouldn't fit any more — or at 70–95%, or never) folds the older turns into a summary written by the chat's model — a "Session compacted" card, expandable; the recent turns stay word for word and models read the summary instead of what came before. A harness chat starts a fresh session from the summary (DeepSeek Harness compacts its own session by the same setting — 95% when "full" — and when a request overflows). chat_context {action:"usage"} reads the numbers.

"Ask before generating" (a switch per chat) makes the agent describe a render and wait for the user's OK on an approval card before it starts — only the user turns it off and only the user answers approval cards. Each reply's work folds into one line above it, like ChatGPT ("Worked for 1m 12s · 8 actions", or "Thought for 6s"; live: what it's doing now and for how long) — open it to see every step in order: the thinking, what it said along the way and each action, which opens to show what it was given and what came back. Renders, approval cards and questions stay in view below it. Thinking models' reasoning is kept apart behind "Show thinking". Web search (Skills → Web search) gives every model web_search / open_page. Chats can be renamed, deleted and exported as Markdown from the chat list (dock → chats) or the chat header. A chat can be handed to another agent (agent chip in the header); harness agents (DeepSeek Harness, Hermes) work in workspaces with their own coding tools.`
  },
  {
    id: 'voice-chat',
    title: 'Voice chat',
    summary: 'Talking with the agent out loud, in real time',
    see: ['chat', 'voice'],
    body: `Voice chat is a live, full-duplex call with the chat's agent: the mic stays open, the agent answers in a voice as it writes, and talking over it cuts it off (it keeps what was heard). Start it with the send button while the composer is empty (or from the start page). The first time it downloads the listening models (about 680 MB: Silero VAD, Smart Turn, Parakeet) into the voice engine — only when the user starts it. It speaks with a local voice (Kokoro > Pocket TTS > Qwen3). Leaving the chat shrinks the call into a floating capsule (mute, speaker, end); it goes on until ended. Turns and replies are ordinary chat messages. Microphone and speaker: Settings → Sound. On the phone it runs through the PC. Subagents started in a call work in the background; when they finish, the agent tells the user at the next pause (never over them), and the results also land in the chat. A harness agent working on its own is announced the same way.`
  },
  {
    id: 'agents',
    title: 'Agents and workspaces',
    summary: 'Agents, their engines (Stitch, DeepSeek Harness, Hermes, Codex, Gemini CLI), workspaces, delegation',
    see: ['chat', 'skills'],
    body: `Agents (page /agents) are named helpers with instructions, an engine, a model, which app tool groups they may use, how their actions are approved (ask / auto / full — the default for their chats; each chat can change it) and an optional workspace (a project folder). Built-ins: Stitch (runs the whole app — every chat and voice chat without another agent), Coder, the Director (the video Studio's productions) and the System Director (changes anything in the app — see system-director).

Engines: Stitch's own loop (the chat's text model + app tools); DeepSeek Harness (bundled; coding tools, shell, files, subagents, plans, goals, background jobs, context compaction, checkpoints — runs Stitch's text models through a local bridge and gets every app tool over MCP as mcp__stitch__* — up to 96 listed directly, the rest (stories, music…) through stitch_tools / stitch_call, since model APIs take at most 128 tools a request); Hermes Agent (optional, if installed); Codex and Gemini CLI — the user's own subscriptions: an agent on Codex runs their installed OpenAI Codex (signed in with their ChatGPT account, so it uses their plan's limits) through its ACP connector codex-acp (bundled, or installed from the Agents page with Node.js's npm), an agent on Gemini CLI runs Gemini CLI (theirs, or a copy Stitch installs from npm on the Agents page, ~25 MB) signed in with their Google account; both get Stitch's app tools over MCP and their own tools; the sign-in is theirs — the Agents page's Sign in opens it in their browser, Stitch never sees it, and agents never press it; the chat's approval mode becomes the engine's own mode (Full access → its full-access / yolo mode). Anthropic doesn't allow other apps to use Claude subscriptions, so Claude runs with an API key (Connectors). Settings → Agents switches harnesses on / off, starts or stops them and "Carry on interrupted tasks" (agents.resume). Harness tool calls that need permission show a card the user answers (or Stitch answers in Approve for me / Full access).

Long tasks: a harness turn has no step or time limit; it keeps running when the chat or the window closes, keeps working on its own between turns (goal rounds, background jobs, subagents — "Working on its own"), and a task Stitch's quitting interrupted carries on at the next start (twice at most, else the chat notes where it stopped). Stop in the progress strip, the chat's stop button or chat {action:"stop"} ends it.

Subagents: spawn_subagents splits a job into helpers, each with a self-contained task, optional instructions, tool areas, model and workspace (no subagents of subagents). They run in parallel or in sequence under a memory plan: they share the loaded model through its parallel slots (llama.cpp / LM Studio), another model loads only when it fits next to the voice engine, ComfyUI and what is loaded (else a hosted model the user set up, else the chat's model); the user's own LM Studio / Ollama models are never unloaded, and what a batch loaded is let go after. Settings → Agents → Subagents at once (agents.subagents.maxParallel, 0 = auto). The chat shows a card per batch (each subagent's status, model, steps, tokens, time, Cancel; "2 running, 1 waiting for memory"); each subagent's whole conversation (its task, replies, thinking, tool calls with their results) is hidden until its chevron (or Show all) reveals it, and it is kept with the chat. DeepSeek Harness helper cards reveal their conversation the same way (read from dsh's session logs). Typed chats wait for the reports; voice chat and harness agents get them as a note in the chat. manage_subagents lists, waits for, or cancels them; cancelling the turn cancels its subagents. DeepSeek Harness agents also have their own subagent tools (subagent, subagent_fork, workflow, also helpers of helpers): they run inside dsh with its shell, file and web tools and Stitch's app tools, acting for the same chat (Stitch gives each new helper the app tools its parent has). They're sandboxed by the chat's approval mode (full access = unsandboxed) and never ask the user: what needs the user's yes (confirm, or a render in a chat that asks before generating) goes through only when the chat's approval mode allows it — otherwise the helper reports back and the main agent asks. Their renders land in the library and the job tray; their steps show in the helper's conversation on its card. A harness agent prefers spawn_subagents when several helpers would run on local models at once (Stitch plans which models fit).

Workspaces are folders (new ones under Documents\\Stitch Workspaces, or an existing folder) with sessions (chats working there) and a file browser. Listed on the Agents page and at the top of the chats list (dock → chats, phone drawer): "Workspaces" with search, sort / filter / view and new-or-add buttons; each workspace row folds open to "New session" (the start page with that folder chosen) and its sessions, newest first. A workspace's menu: open, new session, Explorer / VS Code, rename, use for new chats (settings agents.workspace), remove from Stitch (the folder stays), move the folder to the Recycle Bin (only on the user's explicit request). Tools: workspace (list, sessions, new_session, set_default, files, rename, add_folder, remove, trash_folder), create_workspace, delegate_task (hand a task to another agent in its own chat), create_agent / manage_agent.`
  },
  {
    id: 'generate',
    title: 'Generate page',
    summary: 'Images, video, audio and the Voice studio by hand, with every parameter',
    see: ['comfyui', 'models', 'jobs'],
    body: `Generate (/generate/image|video|audio|voice) is the manual studio. Pick a model (recipe), write a prompt, set parameters and render; the feed shows this page's renders (other features' renders live in the job tray). Image recipes share A1111-style sections: sampling (sampler, scheduler, steps, CFG, seed with lock / reuse / dice, variation seed), size (exact width × height or aspect × quality, batch), Hires. fix (latent / pixel / upscale-model second pass), SDXL refiner, CLIP skip, VAE, LoRAs, and img2img (init image, denoise, resize mode, an inpaint mask painted on the picture). Enhance rewrites the prompt with a text model. Video recipes take a first frame (animate a picture) and sound guides; audio covers music and sound effects; the Voice tab speaks, designs and clones voices.

Everywhere else Stitch paints pictures has the same settings panel (model or Automatic, checkpoint, LoRAs, sampling, size, Hires. fix, refiner, advanced): a story's stills (side panel → AI models → Scenes), the cover studio, Character Studio's Model node, the Studio's generate panel, and a "model & settings" button where pictures are made for you — character sheets, the profile avatar, song artwork, new scenarios' covers, location sheets, and the chat tray's Images. Settings → Images holds each of those kinds of picture in one place: chats & agents, image edits (the app's image editor — Qwen Image Edit unless another is chosen; every edit, sheet, repaint and Character Studio Edit uses it), character portraits, character sheets, location sheets, the Director (keyframes and reference sheets), story covers, song artwork and the avatar. On Automatic, the LoRAs (when they fit the model that runs) and the hires fix still apply. Whatever model a kind of picture uses paints the base picture; when that model can't take reference pictures and the picture has characters (or Character Studio's Portrait has a reference photo), the image editor — Qwen Image 2.1 Edit unless another is chosen — then puts them in from their sheets. Finding models: find_models searches what's installed (image models, checkpoints, LoRAs — by name or by a look such as anime or photo-real), search_civitai finds checkpoints and LoRAs on Civitai that Stitch's models run, download_model fetches one only after the user says yes; a LoRA only works on the model family it was made for and needs its trigger words in the prompt. Model families are matched exactly by Civitai's base model: Krea 2 (not Flux.1 Krea), Qwen 2 / 2.1 (not Qwen-Image 1.x), Flux.2 Klein 4B (not 9B), SDXL / Illustrious / NoobAI / Pony (not Pony V7). search_civitai's safe search also drops models whose pictures or trigger words are adult, and its tag search finds style LoRAs a word search misses.

Picture tags: in a prompt, @image1 means the first picture the render is given, @image2 the second, @audio1 the first sound, @video1 the reference clip — shown as a chip with a little thumbnail (Generate's prompt box, the lightbox). Typing @ in Generate's prompt lists the pictures and sounds set below it; their thumbnails carry the same numbers, and removing one moves the tags along. Stitch writes each tag the way the model that runs reads it (Qwen Image Edit <image1>, Flux 2 Klein "image 1", Flux Kontext the left / right image, MiniMax H3 <Picture 1> / <Audio 1> / <Video 1>); models that paint from words never see them. With a cast in Generate, the cast's pictures go first and your tags still point at your own pictures. Agents write tags too (edit_image: @image1… in asset_ids order).

Image styles: a look with its exact base model, LoRAs, sampler settings and prompt words, set up in one click. Built in: Anime (Plant Milk Walnut, an Illustrious checkpoint, with Fine Anime Screencap; Illustrious XL 2.0 from Stitch's catalog stands in until it's downloaded), Manga (the same checkpoint with Stylish Monochrome; optional pen hatching), Cinematic (Krea 2 Turbo with Cinematic Movie Still; optional Cinematic Shot) and Painterly fantasy (Krea 2 Turbo with Velvet's Mythic Fantasy and Modern Fantasy Paint Art). Each also offers the Qwen Image 2.1 Consistency LoRA for the image editor (keeps its repaints from shifting). A style's card says what it needs (Ready, Needs 6.7 GB, Downloading 42%); its dialog lists every file with its base model, size, licence and status, optional extras, one Download button (Civitai files need the user's own Civitai API key; the Krea 2 base comes from Stitch's catalog with no account) and "Use this style". Where: a story's side panel → AI models → Stills (its stills, portraits and sheets of its characters follow; the image editor gets the style's line, e.g. keep manga panels black and white), Settings → Images → One style for everything (portraits, covers, location sheets, chats, the Director, artwork, the avatar — sheets and edits keep the image editor), and the Generate page's Image tab. Agents: image_style (list / status / install — always the user's yes first / apply to story, settings or generate / save a new one from installed files / remove); a look none of the built-in styles has = search_civitai + download_model, then image_style save.

Agents: generate_image / edit_image / generate_video / animate_image cover the common cases — generate_image and edit_image take \`settings\` (sampler, steps, cfg, hires…) and otherwise use Settings → Images; recipe_params + generate_with_recipe reach every parameter of any recipe (installed skill workflows too). update_settings imageGen.<kind> = { recipeId, params } changes the defaults; update_story stills.settings / checkpoint / loras a story's; image_style apply sets a whole style at once.`
  },
  {
    id: 'comfyui',
    title: 'ComfyUI, recipes and the job queue',
    summary: 'How renders run: recipes, instances per GPU, linked PCs, waiting, outputs',
    see: ['jobs', 'gpus', 'computers', 'models'],
    body: `Every picture, clip and song is a ComfyUI workflow built from a recipe (built-in, or a skill's imported workflow). Recipes list the model files they need; a recipe is available when a ComfyUI that would take the job has them (Install missing models fetches them). ComfyUI usually comes from Stability Matrix; Stitch can run its own ComfyUI per GPU (ports 8190+, Settings → GPUs, "Start with Stitch") and use linked PCs' GPUs as extra instances.

The job queue (main process) routes each job to an instance that has the files, uploads inputs, follows progress (the step ComfyUI runs, e.g. "Hires. fix") and says why a job waits: no ComfyUI online, all busy, or missing models on a linked PC (fix: copy / download there, or run on this PC). Jobs survive closing the page; chained renders (a repaint or edit of the first picture) run as one chain. Results go into Stitch's library; ComfyUI's own copies are removed (renders never stay in Stability Matrix's Images). Seeds are recorded on each asset.

Extensions (custom nodes): comfy_extensions list shows what's installed in the ComfyUI Stitch runs (name, version, from the registry or a git checkout, the nodes each provides while a ComfyUI runs, which failed to load); comfy_extensions find tells, for the node classes a workflow needs, whether each is installed, built into ComfyUI, or which Comfy Registry pack provides it (with its page, downloads and stars). Stitch doesn't install extensions itself yet: install the pack with ComfyUI Manager in Stability Matrix, then restart ComfyUI.`
  },
  {
    id: 'jobs',
    title: 'Renders in progress',
    summary: 'The job tray, statuses, cancelling, waiting reasons',
    see: ['comfyui'],
    body: `The job tray — the generation queue in the bottom-right corner — lists every render: queued, running (with the step and progress), waiting (and why), done, failed. At rest it's one card (what's rendering now, its live preview and progress); hovering it, or a new job starting, fans the next cards out from under it with a count on its corner; with more cards than fit, the wheel (or a swipe on a touch screen) scrolls through them, a slim bar on the edge showing where you are. "View all" opens the whole list, "Minimize" folds it to a small pill (remembered; click the pill to bring the cards back). Cancel stops one (the × on a running card or in the list). A finished card (done, failed, canceled) goes away with its × or a swipe to the right, and Clear lets go of every finished card at once — they leave the tray only (the renders stay in the library; "Clear finished" in the full list also clears the job history). A job waiting for models on a linked PC offers Install there / Run on this PC. Agents: list_jobs, wait_for_jobs (when the next step needs the result), cancel_jobs, clear_finished_jobs. Renders started by a chat show in that chat; story stills attach to their turn; character sheets fill their slots — even when the page is closed.`
  },
  {
    id: 'models',
    title: 'Models page',
    summary: 'Installed models, Civitai, Hugging Face text models, storage',
    see: ['comfyui', 'text-models', 'text-engine'],
    body: `Models (/models) has tabs: Installed (checkpoints, LoRAs, diffusion models, VAEs, upscalers… found in the model folders; identify on Civitai, move to the Recycle Bin), Civitai (search and download; NSFW pictures blurred by default — the app-wide NSFW pictures setting, stories.nsfwThumbs; the user's Civitai key is entered by them), Text models (Hugging Face GGUF browser: search, staff picks, quant recommendations by fit on this PC, download into LM Studio's folder or Stitch's), Manage & storage (inventory, folders, what each feature needs). Model folders: Stability Matrix's / ComfyUI's, Settings → Models & storage (modelsDir, extraModelDirs). Downloads run in the background with resume. With linked PCs, "Install on" copies or downloads models to a node.`
  },
  {
    id: 'text-models',
    title: 'Text models and connectors',
    summary: 'Where text models come from, defaults, LM Studio loading, thinking',
    see: ['text-engine', 'connectors'],
    body: `Text models come from connectors (/connectors): LM Studio, Ollama, Stitch's llama.cpp engine (every local GGUF), OpenAI-compatible servers, OpenAI, Anthropic, OpenRouter, Gemini. The default model (Settings → General, or set_chat_model target default) is used by new chats, stories and prompt writing; each chat and each story can pick its own. LM Studio models are loaded on demand with the context the story or chat asks for (Stitch reloads only that model; instances Stitch loaded are its own). Samplers (temperature, top-p, min-p, repetition…) live in a story's model settings (OpenAI's reasoning models take none). Thinking models keep their reasoning separate from the reply (<think>, <thinking> and Mistral's [THINK] blocks, or the server's own reasoning field). How much they think follows the effort scale: models that think whatever they're told (QwQ, DeepSeek-R1, *-Thinking builds, Gemini Pro, Claude Opus 5.5) have no Off — their lowest level stands in; models that only switch thinking on or off are budget-forced (Stitch stops the thinking at the level's budget, or an exact budget a story sets, and the reply carries on from there — Off keeps a small budget for servers that ignore it); LM Studio and Ollama models that don't report thinking are known by name. Thinking gets room on top of the reply's limit, and a local model's automatic context grows to hold it; a reply is never asked for more than the model can write (a provider's "at most N tokens" is learned and retried once), and one that runs out while still thinking is carried on from its thinking when the loaded context has room — else the reply says it was cut off (by its limit, or by a full context, which compacts the chat). Ollama keeps the context a model is loaded with when a request needs less, so it isn't reloaded. Vision models can look at pictures (look_at_screen, view_asset).`
  },
  {
    id: 'connectors',
    title: 'Connectors',
    summary: 'Text, ComfyUI and voice services Stitch talks to',
    see: ['text-models', 'comfyui', 'voice'],
    body: `Connectors (/connectors) are the services: text (LM Studio, Ollama, llama.cpp, OpenAI-compatible, cloud), ComfyUI instances (URL, which jobs they take, Stitch-managed per GPU, linked PCs) and voice (Stitch Voice local engine, ElevenLabs…). Each can be switched on / off (set_connector_enabled), tested, edited or deleted. API keys are typed by the user and stored encrypted; agents never see or enter them.`
  },
  {
    id: 'text-engine',
    title: "Stitch's llama.cpp text engine",
    summary: 'Running GGUF models with llama.cpp: builds, GPUs, loading, limits',
    see: ['text-models', 'gpus', 'computers'],
    body: `Settings → Text engine runs llama.cpp itself (official Windows builds: CUDA 13 / 12, Vulkan or CPU; updates are tried before they're kept). Every local GGUF (Stitch's models folder, the models home, LM Studio's folders) is a model of the "llamacpp" connector. It loads just in time (one model at a time; a bigger context reloads), unloads after idle minutes, and can spread a model over GPUs: auto (one GPU if it fits, else this PC's GPUs, linked PCs last), priority, even, tensor, manual — llama.cpp fits the rest into RAM. The guardrail (strict / balanced / relaxed / off) refuses loads that would starve RAM. Vision GGUFs use an mmproj file next to them. Agents: text_engine (status / load / unload / logs), update_settings llama.*.`
  },
  {
    id: 'voice',
    title: 'Voices and the voice engine',
    summary: 'Speaking lines, designing and cloning voices, the local engine',
    see: ['voice-chat', 'characters'],
    body: `The local voice engine (installed on request with uv into Stitch's folder) runs Qwen3-TTS (voice design from a description, cloning from a clip, expressive speech), Kokoro and Pocket TTS (fast ready-made voices). Cloud voices (ElevenLabs…) work through connectors. The Voice studio (/generate/voice) speaks lines, designs and clones voices; saved voices can be given to characters (a character's voice sample is also the reference for clips with dialogue). Narration in stories reads with the narrator's voice and each speaker's own. The engine starts when needed, unloads idle models, can run on another GPU or a linked PC (Settings → GPUs, voice row). Agents: speak, design_voice, clone_voice, list_voices, set_character_voice, voice_engine (status / start / stop / install).`
  },
  {
    id: 'stories',
    title: 'Stories',
    summary: 'Scenarios, playing, turns, plot, cards, scripts, who the player is',
    see: ['story-media', 'characters', 'chub'],
    body: `A scenario is a story template (opening, plot, story cards, scripts, cover); playing one makes a story (adventure) with its own turns. Stories home lists both (its hero shows your stories in a bento grid that rearranges itself every few seconds — drag a tile onto another to swap them, click one to open it); New story offers templates, Generate with AI, the Scenario Composer (write a scenario with AI in conversation) and Chub.ai cards.

Playing (/play/<id>): each turn is Do (an action), Say (a line), Story (narration you write) or Continue; Retry rewrites the last reply (versions can be switched), Undo / Redo, edit or delete any turn. Who the player is: yourself (the profile persona), one of your characters, or the story's hero. The side panel holds Plot (AI instructions, Plot Essentials, Author's Note, Story Summary), Story cards (characters, places, lore; cast members follow their character), Memories, Details (title, tags, NSFW tag), the story model and samplers, Scenes (auto See / Animate, image / video model, bubbles, panels, continuity), Narration (voice, auto narrate, a voice for everyone), Scripts (AI Dungeon-compatible JavaScript hooks) and appearance. Covers: Paint from story or the cover studio.

Thinking (side panel → Gameplay → Thinking, or the effort pill by the turn input; only for models that think) sets the narrator's level on the chat's effort slider (Low recommended), about how many tokens it thinks (capped to fit the story's context), the helpers' level (scene director, who says what, summary & memories, story characters, covers — Off by default, or per helper), how thinking shows (folded / open / hidden), which passages keep it (the last few / all / none) and whether a script's reply format (Inner Self) wins over thinking — and thinking never reaches the story or what the model reads next.

Location sheets: a location card (or a custom card type for places) can get six views of the place with nobody in it — establishing, reverse angle, side, from above, closer, at night — painted from the card in the story's style (Settings → Images → Location sheets when chosen), the other views made from the first by the image editor. Paint them from the card (chip, menu, editor) or all at once (Story cards → Location sheets → Paint all; "Paint them automatically" does new location cards on their own). Stills and clips set in that place use the view that fits the shot as their place reference, so the place looks the same every time — even the first time it's seen.

Agents: create_story, start_story, story_turn, story_media, add/update_story_card, edit_story_turn, update_story (plot, details, settings), story_cast, story_cover, location_sheets, set_story_nsfw, open_story, delete_story.

NSFW pictures (Settings → General → NSFW pictures, the eye on Stories, the Models page switch; stories.nsfwThumbs blur | show) apply everywhere: a story tagged NSFW — or, untagged, with adult tags (its own or its Chub card's) or a mature rating — and everything made in it, characters from such stories or from NSFW Chub cards and their pictures (anywhere, incl. avatars), Chub cards, Civitai pictures rated R and above, mature Workshop wallpapers; in lists, the job queue, Generate, chats, the viewer, artwork and the phone. A tap on the NSFW pill shows one for the session; inside a story or a character's own page their own pictures show.`
  },
  {
    id: 'story-media',
    title: 'Story pictures, clips and narration',
    summary: 'See / Animate / Narrate, the scene director, consistency, bubbles, panels',
    see: ['stories', 'characters', 'automation'],
    body: `See paints a still of the turn, Animate makes a clip, Narrate reads it aloud — by hand or after every turn (Scenes / Narration settings). A clip that needs a start picture goes to the queue as one chain — the keyframe, the repaint that puts the characters in, then the clip — so it's finished even if Stitch's window closes; if the repaint fails the clip is made on the painting, and if the clip fails the keyframe stays as the turn's picture. A video model picked in the side panel (also a skill's ComfyUI workflow) is the one used; when no video model can run, Animate says what to install before anything is painted and automatic clips are skipped. Stills can also take an image style (side panel → AI models → Stills → Style): Anime, Manga, Cinematic or Painterly with their exact models and LoRAs. A scene director (the story model, one JSON call) plans place, time, light, camera, who is where and the moment itself; prompts are written for the model that really renders. Who is in a picture: only people the telling itself names (someone only spoken of, remembered or asked about isn't there; someone a line is said to or by is), or who stay from the shot just before (the last two passages) without walking out; through the player's eyes (POV) the player is never in frame. Names mean the story's own people — cast members first, an unlinked card naming one of your characters is that character (pictures and voice), a bare role ("the guard") or "Mira's mother" is nobody in particular and painted from words. A turn's own pick wins: story_media people { include, exclude } (names or character ids) is kept on the turn. Animate plans the shot once, so its keyframe and clip agree; the clip prompt says exactly who is on screen and marks off-screen speakers as voices only. Consistency: a still in the same place grows from the previous one — on an edit model only when that picture shows everyone in this moment, image to image on a model that paints from words only with the same people — and only from pictures made for their turn's current words (a Retry's old still is never used); otherwise the place's own picture is used: its location sheet's view that fits the shot, else a still there with nobody in it, else one with people, who are named and left out. Edit models are told exactly who is in the frame, left to right, and nobody else; whoever has no picture (or no room for one: Qwen Image Edit gets six pictures, Klein four) is described in words and still counted. Characters are repainted from their sheet references (the player from the profile avatar); when that repaint fails the painting stands as the still (a note says who couldn't be put in) and the other panels and the clip go on from it. Work with several pictures never goes to Flux Kontext (it edits one picture): Qwen / Klein do it. Speech / thought bubbles are lettered by Stitch on top (never by the model), placed away from faces; long exchanges split into up to three panels. Clips speak the shot's lines in each character's voice (voice guide), can continue from the previous clip's last frame (the clip of the turn just before with a shot, in the same place, showing everyone in this shot, with no newer still of that moment — else the clip starts on the turn's own still), and get a reference clip. Narration is full cast: the narrator reads the telling, each quote is read by whoever says it; characters without a voice get a stand-in voice that stays theirs. Send to Studio turns a story's media into a video timeline. All of it runs under one automation plan per story.`
  },
  {
    id: 'characters',
    title: 'Characters',
    summary: 'Profiles, portraits, sheets, voices, Character Studio, story characters',
    see: ['voice', 'stories'],
    body: `Characters (/characters) are reusable people: name, description, appearance, personality, tags, a portrait, a character sheet (angles, expressions and light from the portrait — the references that keep them consistent everywhere; Settings → Images → Character sheets may be any image model: an edit model paints each panel from the reference, any other paints it in its own look and the image editor (Qwen Image 2.1 Edit) then makes it the character), a voice and a voice sample. Lock a character to stop accidental changes. New from photo builds one from a picture; Character Studio (/characters/studio) is a node canvas (Idea → Portrait → Edit → Sheet → Character, LoRAs, models) whose workflows run as a whole or per node. Characters → Generations groups renders by character. Stories can make characters from their own cards ("From <story>"). Agents: list/get/create/update_character, generate_character_portrait, generate_character_sheet, make_character_voice, run_character_workflow, delete_character.`
  },
  {
    id: 'studio',
    title: 'Video Studio (editor)',
    summary: 'Timelines, tracks, clips, titles, extend, export',
    see: ['assets', 'story-media'],
    body: `Studio (/studio) lists video timelines; /studio/<id> is the editor: a timeline with video, audio and title tracks, monitors, an Inspector (clip timing, volume, fades, titles, resolution / fps), the assets panel (library stacked by where media came from — a story's stills, a character's clips, a song's artwork; drag onto the timeline) and a generate space that renders straight into the project — for MiniMax H3 video (FastH3, H3 Reference) it takes Characters (their sheet pictures keep them on-model: H3 Reference references them, FastH3 starts on a first frame the image editor paints from them) and Audio: a song or recording, the part of it the clip covers (2–15 s on its waveform; the clip is exactly that long and follows it from the first frame) and whether they sing it, say it (lips on the words; Lips picks who when there are several) or it's just music under the shot. Sung: "Lips on the vocals alone" (on when the stem splitter is installed) splits the song's vocals out once, cuts them at the same part as the guide, and the finished clip gets the whole song back as its sound (generate_video does the same with audio, audio_start / audio_end, lip_sync, singers, vocals, install_tools). Edit: split at the playhead, ripple delete, duplicate, trim, move between tracks, mute / hide / lock tracks, undo / redo. Extend continues a clip from its last frame (or an earlier one) with characters' voices, lines, music and references. Export renders an MP4 into the library (ffmpeg). Agents: list_timelines, get_timeline, create_timeline, timeline_edit (add / move / trim / split / remove / title / tracks / undo), export_timeline, extend_clip (Extend: carry a clip on from its last or an earlier frame, with characters, their lines and music — it lands right after the clip; retry / dismiss one that failed); fine drags through ui_snapshot / ui_act.`
  },
  {
    id: 'director',
    title: 'Director (video Studio)',
    summary: 'Chat with a director that plans and shoots music videos, films, episodes, anime and adverts',
    see: ['studio', 'characters', 'story-media'],
    body: `The Director is a built-in agent for the video Studio, in a floating window (Studio → Director, the clapperboard button in the editor's top bar, or the command palette) you can move by its header, resize from any edge and snap: drag it to the left or right edge to dock it full height, into a corner, or to the top to fill the window (double-click the header to fill / restore; open_director place: left / right / full / a corner / float). It's there on the PC and in the phone app on tablets (touch: drag the header, pull an edge, double-tap the header to fill / restore; it stays above the keyboard); a phone's screen is too small for the window, but its chats still have the Director agent and every Director tool. Finished clips are placed by the PC, and a timeline open in the editor on another device takes the change. Chat with it — type, attach pictures for it to use as references, or talk to it (the send button with an empty box starts voice chat; the voice agent is the Director with every app tool). Its text model is picked in the strip under the message box (with the thinking effort and how full the context is): the choice is this production's and every new production's (Agents → Director shows the same; set_chat_model target "director"), else the default text model; the sheets' helpers (prompt tags, designed voices) use it too. It asks what it needs (question cards with options), then runs a production: a kind (music video, movie, show episode, anime, advert), a logline, a look, an aspect, a target length and, for music videos, the song. Reference sheets come first, each in its own stack: the cast as real Stitch characters (portrait, sheet, voice), locations (six empty views: establishing, reverse, side, from above, closer, night) and props (front, three-quarter, side, back, top, detail). Then scenes (place, time, light, which side of the 180° line everyone stands) and the shot list: shot size, angle, lens, camera move and speed, who stands where facing which way, pose, action, expression, lines, lip sync, transition, continuity. The maths are worked out, not guessed: each shot's length from its lines (speaking pace + lead-in and tail), its camera move (a dolly needs ~3 s, an orbit ~4 s) and the kind's pace, snapped to the song's beat for music videos; checks flag jump cuts, crossing the line, missing establishing shots, eyelines, flat runs of one size, lenses that fight the framing and the runtime against the target. Keyframes and the place / prop / look sheets are painted with Settings → Images → Director (any image model; Automatic = the image editor from the sheets) unless a production picks its own (production image_model). The Director always works the same way: that model paints the first picture (a character's portrait, a place's establishing view, a prop's front, a shot's keyframe), it unloads from the GPU, and the image editor (Qwen Image 2.1 Edit unless Settings → Images → Image edits says otherwise) edits that picture — every panel of a character's sheet, the place's other views, the prop's other views, and a keyframe made on-model with the characters' sheets, the location sheet and the props (Settings → Images → Character sheets doesn't apply in the Director). Each shot gets a video model and path with a reason: a keyframe painted from the sheets with the image editor (exact framing and identity) then animated, references straight into a reference-to-video model for big moves around a subject and for lip-synced shots with people in them (H3 Reference starts on the keyframe, keeps their sheets as references and follows the shot's vocals), carry on from the previous shot's last frame for one continuous take; lip sync renders the clip on a spoken guide in each character's voice (or the song's vocals for sung lines). Every keyframe and reference-to-video clip gets only the pictures its shot needs: each person in it from their own sheet — the panel for how the camera sees them (the matching angle; a smiling face for a close-up of a smile; full body in a full shot; the other side, mirrored, when an angle is missing), then their face (their outfit in a wide shot) — the scene's place in the one view that fits the camera, the props the shot uses and your pictures for it; never another character's pictures, another place, a style frame or a painting of strangers, so nothing gets mixed up. Names are matched sensibly ("Windu" is Mace Windu) and cast members the action names ("Nova hands Rex the keys") are put in the shot. The image editor (Qwen Image 2.1 Edit unless Settings says otherwise) composes the keyframe straight from those pictures, told which person is in which picture; only a shot with nothing to reference is painted by the Director's image model. render_shots reports which pictures each shot got. Finished clips land on the production's timeline at their place in the cut (the song on the audio track). The Board tab shows the production: references, scenes and shots with their thumbnails, timing, camera, model, status and notes. Before making anyone or anywhere new it checks what already exists (reference_sheet check): your saved characters' portraits, sheets and voices, and places / props painted for other productions — then asks whether to use them as they are, regenerate them (paint again) or make new ones; anything already painted is never painted again unless you ask. Give it your own media to use: a photo for a character or place (the other views are made from it), a voice sample, footage to use as a shot as it is, a start frame, reference pictures, a reference video whose motion and camera a shot follows, and sounds. finish_production runs a whole production in one go in the background — sheets, the shot list (music videos are cut to the song automatically, with every moment you described as its own shot and the lead's lip-synced performance on the choruses), keyframes, clips (one retry each), then the cut on its timeline — posting progress notes in the chat; it can stop after the sheets, the shot list (to review it first), the keyframes or the clips, and carries on with finish_production again, also after a restart (a notice says so, with Stop). A run belongs to the chat that started it: while it works a bar above that chat's message box shows what it's doing with Stop, and Stop there, Stop on the reply that started it, the notice's Stop or finish_production action stop all stop it and cancel its renders still queued or running, the reference sheets being painted too (finished shots stay; finish_production again picks it up). Deleting that chat ends its run for good, and deleting a Studio project the Director made deletes its production too (its renders stop), so nothing comes back after a restart. Episodes and films work the same way once their shot list is written. Lip sync is cut from the song's vocals at each shot's exact place in the song (or the lines spoken in each character's voice). Agents: production, reference_sheet, scenes, shots, video_models, render_shots, assemble_cut, finish_production, open_director, ask_user.`
  },
  {
    id: 'music',
    title: 'Music studio',
    summary: 'Making songs, models, song actions, library, playlists, player',
    see: ['daw', 'voice'],
    body: `Music studio (/studio/music): Create has Simple (describe a song), Advanced (lyrics, style, title, instrumental, model, variations) and Sounds (effects and loops). Models: ACE-Step 1.5 (also audio-to-audio: covers, remix, remaster, extend, replace a section), MiniMax Music, YuE2 (melody covers), Stable Audio (sounds). Auto picks per request. Every song gets Artwork (its picture); "Cover" always means re-performing a song. + Voice converts the vocals to a saved singing voice after the render.

Song actions (song menu: Remix ▸ / Edit ▸ / Manage ▸): cover, remix, remaster, extend, replace section, add vocals / instrumental, mashup, sample, stems (vocals, drums, bass…), MIDI, crop / fade / speed / pitch, artwork, download (mp3 / wav / flac / mp4 video), send to a video timeline, open in the DAW. Library: Songs, Playlists (+ Liked), Workspaces, Studio Projects, Voices, Lyrics, Styles, Artwork, History, Trash. The player has a queue, shuffle, repeat and two radios: AI radio (Create → Radio: describe a station — "late-night lo-fi with rain" — and/or grow it from one of your songs; or a song's menu → Start Radio → New songs like this) where Stitch writes and renders the next song while the one before plays, always one ahead (the queue shows the song being made; if a song ends first the player waits and plays it the moment it's in; songs go to the Radio workspace; playing anything else ends the station), and song radio from your library (Start Radio → From your library). The Radio tab (/studio/music/radio) is free radio from the internet, no account: stations of free tracks from artists on Audius (Lo-fi, EDM, House, Deep House, Techno, Drum & Bass, Dubstep, Future Bass, Trance, Chill) that keep topping themselves up, For you (made from what you like — likes and dislikes of radio tracks and your own songs, plus what you listen to), an artist's station, and live internet radio from Radio Browser (EDM, lo-fi, house… https streams; save stations with the star). Like a track (thumbs up) and it's kept in your library and Liked songs; Not for me skips it and plays less like it; add it to any playlist; Download for offline keeps its file in the library — saved in the folder you choose on the Radio page ("Downloads go to … Change…", setting radio.downloadDir), else the library folder (only when its artist allows downloads — "Downloadable only" makes a station play just those; the rest stream). Kept tracks show under "Kept from the radio"; leaving the music studio keeps the song playing (Now Playing pops out in the corner). A split's stems show as one stack in every song list — the song's artwork as a little deck with its parts named in their Studio colours: click it to open the stack in place (Play all, Open in Studio = the song with a track per part, Song), its ⋯ menu plays, queues, moves, adds to a playlist or trashes every part, and dragging it onto the DAW lays each part on its own track. The Assets page stacks a split's stem files the same way. Agents: compose_song, generate_audio, list_songs, get_song, song_action, play_song, player, music_radio (start / status / stop / retry), free_radio (status / play / live / play_live / like / dislike / download / save_station / stop), like_song, rename_song, delete_songs, restore_songs, playlist, music_workspace, add_to_playlist, daw. A song that didn't render has Try again (the same settings and seed; song_action try-again); Remix ▸ Sing in a voice… (song_action sing-in-voice) has one of your voices sing an existing song's vocals; a song's row shows + Voice while it's applied and why it failed (with Try again). Trashing or deleting a song still being made stops its render, artwork and voice conversion; songs Stitch closed on mid-make show as failed (Try again).`
  },
  {
    id: 'daw',
    title: 'DAW (music projects)',
    summary: 'Multitrack projects: tracks, clips, effects, instruments, recording, export',
    see: ['music'],
    body: `/studio/music/project/<id> is a DAW laid out like Suno Studio: audio and MIDI tracks (synth, keys, bass, drum kit, sampler), clips with gain / fades / warp, 17 effects plus AI-made plugins (Add Track Effects → Create a plugin, or search for one that doesn't exist: the text model builds it from scratch — its own per-sample DSP code where nothing built-in fits — or starts from a built-in effect / a saved plugin, tests it on noise, drums and a voice, and gives it knobs; you hear it on the track or test loops with Original / With plugin, change it in words, step back through versions, save; the Studio Agent's create_plugin does the same, with an optional start_from), automation lanes, takes, recording from the mic, loop, metronome, tempo and time signature, undo / redo and saved versions. "Get stems" splits a song into tracks. Export renders the mix (or a range, or stems) to a file or back into the library as a song. Its Studio Agent edits the project in place. Agents: daw { project, tool, args } runs the same tools (get_project, add_track, update_track, add_effect, move_clip, split_clip, add_midi_clip, set_tempo, transport, undo…) — it opens the project first; anything else via ui_snapshot / ui_act.`
  },
  {
    id: 'assets',
    title: 'Assets (library)',
    summary: 'Every picture, clip and sound; stacks; deleting; importing',
    see: ['projects', 'studio'],
    body: `Assets (/assets) is the library: everything rendered, recorded, imported or exported, stored as files in the library folder (Settings → Models & storage, libraryDir). It stacks media by where it came from (a story's stills / clips / voices, a character's pictures, song artwork, a timeline's exports, a chat's renders; manual Generate work stays loose); search matches names and prompts. Select several to delete, add to a project or start a "New cut" timeline. Deleting something still in use (a character's portrait, a cover, a profile avatar) only hides it from the library; "delete files" moves files to the Recycle Bin. Agents: search_library, get_asset, view_asset (vision), open_asset, rename_asset, delete_assets, import_files.`
  },
  {
    id: 'projects',
    title: 'Projects',
    summary: 'Grouping work with a shared style and cast',
    see: ['assets', 'chat'],
    body: `Projects (/projects) group work: a name, a style note every chat in the project respects, a cast of characters and the assets added to it. New chats and timelines can belong to a project. Agents: project (list / create / update / add assets / delete).`
  },
  {
    id: 'skills',
    title: 'Skills (plugins)',
    summary: 'What skills add, permissions, installing',
    see: ['chat', 'generate'],
    body: `Skills (/skills; the hero's bento grid shows every skill and quick start, rearranging itself — drag tiles about, click to open) are plugins in the Agent Skills format (a folder with SKILL.md, optional tools as sandboxed JavaScript and ComfyUI workflows). A skill works in areas (chat, stories, composer, characters, generate, studio) and asks for capabilities (text model, web, generating, reading / writing collections, fetching hosts); switching it on approves them (high-risk ones are asked about). Install from a folder, .zip, pasted SKILL.md, a link or GitHub; edit or write your own in the skill editor; ComfyUI workflows import as Generate recipes. Web search is a built-in skill (bundled SearXNG). Agents: list_skills, set_skill_enabled; installing goes through Skills → Import (the user reviews permissions).`
  },
  {
    id: 'automation',
    title: 'Automation planner and GPU memory',
    summary: 'How "create with AI" picks and places models; freeing GPU memory',
    see: ['gpus', 'text-engine'],
    body: `Actions that need several models (make a character: text → portrait → sheet → voice; story stills and clips; covers; chat renders) start a flow: the planner reads every GPU (this PC's and linked PCs'), what holds memory (llama.cpp, the voice engine, each ComfyUI, LM Studio / Ollama models) and picks models by intent (anime → Anima / Illustrious, photo → Krea, lettering → Qwen Image, references → Qwen Edit). It costs each placement: free idle holders first, ask before unloading the user's own LM Studio / Ollama models (unless allowed), else take turns (text first, then pictures) or run partly from RAM. Settings → Automations sets the hardware per kind, make room, unload without asking, prefer loaded models, show the plan first, and music planning. Settings → GPUs → Free GPU memory lists holders and unloads them without killing anything (free_gpu_memory; always ask first — it may unload the user's own models).`
  },
  {
    id: 'gpus',
    title: 'GPUs',
    summary: 'Which GPU runs what, Stitch-managed ComfyUI, freeing memory',
    see: ['automation', 'computers', 'comfyui'],
    body: `Settings → GPUs: which GPUs Stitch may use, which one runs image / video / audio / voice work ('auto', a GPU index, or a linked PC's GPU), whether Stitch runs its own ComfyUI per GPU ("managed"; start / stop / logs per instance, start with Stitch), and Free GPU memory at the top. Changes apply at once (ComfyUI may restart). Agents: system_status (GPUs, holders, instances), update_settings gpu.*, comfyui (start / stop / logs), free_gpu_memory.`
  },
  {
    id: 'computers',
    title: 'Linked PCs (computers)',
    summary: 'Borrowing other PCs’ GPUs, models and voice on nodes',
    see: ['gpus', 'text-engine'],
    body: `Settings → Computers links Stitch PCs: the PC you work on is the main; a PC set to node lends its GPUs. Linking needs a 6-digit code shown on the node — the user types it (agents never do). Linked GPUs join the pool: ComfyUI jobs run there through a tunnel, llama.cpp spreads layers over them (RPC), the voice engine can run there. The main manages the node's model files: copy from this PC, download there, remove; transfers resume. A job whose models aren't on the node waits with Install there / Run on this PC. Unlinking or revoking is the user's call.`
  },
  {
    id: 'phone',
    title: 'Phone app and remote',
    summary: 'The Android app, pairing, access from anywhere, offline mode',
    see: ['settings'],
    body: `The Android app reuses Stitch's pages over a link to the PC (Settings → Phone: turn the remote on, port 47847, pair with a QR code + 6-digit code — pairing and revoking are done by the user). Access from anywhere: Cloudflare quick tunnel, Tailscale Funnel or a custom URL. Without the internet, phones find the PC on the LAN (UDP beacon) or join the PC's own Wi-Fi (direct Wi-Fi: off / auto / on). When the PC is away the phone runs an offline copy with its on-device model and voice; Chub, PC-only tools and renders wait for the PC. Harness agent turns always run on the PC. A phone never opens programs or files on the PC, reads PC files only from what it uploaded and the library, writes them only into the library's exports folder (then saves them onto itself), and never gets Stitch's own data files (chats, settings, keys) as media; a skill's web access from a phone is what it was granted on the PC.`
  },
  {
    id: 'chub',
    title: 'Chub.ai',
    summary: 'Browsing and importing character cards, lorebooks and presets',
    see: ['stories', 'characters'],
    body: `Chub.ai (Stories → Chub, Characters → Chub) browses character cards, lorebooks and presets with tags and filters; NSFW is off unless the user turns it on (Settings → Chub.ai; their account setting also applies). Import a card as a new story (greetings become the opening or its choices), as a character, or into an existing story (cast + lorebook as story cards); presets become story model settings. Local card files (PNG / JSON / CharX, SillyTavern lorebooks and chats) import the same way. Sign-in (OAuth or a pasted key) is done by the user. Agents: chub_search, chub_import.`
  },
  {
    id: 'appearance',
    title: 'Appearance and wallpapers',
    summary: 'Accent colours, backgrounds, see-through, Wallpaper Engine, glass, button opacity',
    see: ['settings'],
    body: `Settings → Appearance: background (the Sunset gradient, plain, a picture or video, a Wallpaper Engine wallpaper — scenes are drawn live, web wallpapers run sandboxed, audio-reactive ones can hear Stitch's own sound — or Desktop: Stitch turns see-through and Windows 11 frosts whatever is behind it, Frosted (acrylic: your wallpaper or other windows, blurred) or Tinted (mica: only the wallpaper's colours, calmer); accents follow the desktop wallpaper; while Stitch isn't the active window Windows pauses the frost and the wallpaper stands in; older Windows and the phone app show the PC's wallpaper, frosted), dim and blur, accent colours (picked, or taken from the background), panel glass opacity and frost, button opacity. Wallpaper Engine: My wallpapers (installed) and Discover (Steam Workshop search; "download" opens it in the Steam client). Agents: set_theme, wallpaper (list / apply).`
  },
  {
    id: 'updates',
    title: 'Updates',
    summary: 'Update channels, downloading and restarting',
    see: ['settings'],
    body: `Settings → Updates: Stitch checks for new versions, downloads in the background (auto-download setting) and asks to restart; it always jumps straight to the newest release. Channel: Stable (public releases) or Dev (the user's private builds, signed in by the user). The phone app offers new APKs in a banner. Agents: updates (status / check / download / install — install restarts Stitch, so ask first).`
  },
  {
    id: 'system-director',
    title: 'System Director',
    summary: 'The agent that knows every page, button and setting and changes anything, in a window over any page',
    see: ['backups', 'agents', 'ui-control'],
    body: `The System Director is a built-in agent (Agents → System Director) in its own floating window over any page — the story player too: Ctrl+J, the command palette's "System Director" or open_system_director. Ask it to change anything in Stitch (a setting, a story's image style, an engine, the app's look), set something up or explain how something works. Every step it's told where you are (the page and what's open on it, dialogs, the focused control, selected text), so "this" and "here" mean what's on your screen; the window shows "Looking at: …". It uses the dedicated tools first, then settings, then the app's manual, then operates the screen like a person (ui_snapshot / ui_act). Before its first change in a reply a restore point is saved, and "Undo last reply" (or asking it to undo) takes back only what that reply changed. It never types into passwords, keys or sign-ins, never approves its own actions, and asks before downloads, installs and big changes. The window: drag it by its header, resize or snap it like the Director's; its menu switches conversations or starts a new one; the clock button opens Settings → Backups.`
  },
  {
    id: 'backups',
    title: 'Restore points',
    summary: 'Backups of your data before agents change it, undoing an agent’s reply, restoring an earlier state',
    see: ['agents', 'settings'],
    body: `Stitch keeps restore points of your stories, characters, chats, music, studio projects, the Director's productions, agents and workspaces, library items, skills, connections and settings — never API keys or tokens. One is made before an agent's first change in each reply (and one after it), once a day, before every restore, and whenever you make one (Settings → Backups → Make a restore point, optionally named). A point that would equal the one before isn't made again, and a collection that didn't change costs no space.

Settings → Backups lists them by day (Before an agent / After an agent / Made by you / Daily / Before a restore) with what changed, Pin (keep it until deleted), Delete and Restore…: the dialog shows, area by area, how many things differ, were deleted since (they come back) or were made since, with a box per area (chats are off unless you tick them); "Also remove what was made since" never removes chats, characters, productions, timelines, DAW projects or library items. A restore never changes folders, phone access, linked PCs or update settings, never brings back a library item whose file is gone, leaves chats an agent is working in as they are, and makes a restore point of how things were first — so a restore can be undone too. Agent points are kept 7 days (one a day after the newest 30), up to 2 GB; both are settings there.

"Undo that" after an agent's reply takes back only what that reply changed (and nothing that was changed again since), keeping the chat itself and anything it rendered. Agents: restore_points list / create / diff / restore / changes / undo_turn / delete / pin / settings — restore and undo_turn always need your yes first.`
  },
  {
    id: 'ui-control',
    title: 'Operating the screen',
    summary: 'ui_snapshot and ui_act: doing anything a person can do on screen',
    see: ['navigation'],
    body: `When no dedicated tool fits, operate the screen like a person. ui_snapshot lists the controls on screen with refs (e12), labels, values and states, grouped by dialog / menu and section; query and within narrow it; text: true adds the words on screen; look_at_screen (vision models) shows a picture. ui_act does one step or several: click, type (replaces; append adds; submit presses Enter), select (a select's or menu's option by label), check / uncheck / toggle, set_value (sliders), press (Escape closes menus and dialogs), scroll, hover (tooltips), drag. It answers with what changed (opened dialogs and their controls, new page, changed values, notices). Refs stay valid while the control lives; after a page change take a new snapshot.

Rules: dedicated tools first. Never into passwords, keys, tokens, sign-in or pairing — the user does those. Approval cards and harness permission prompts are the user's. Delete / remove / reset / stop controls need the user's yes (confirm: true), and so do download / install buttons, every time, whatever the chat's approval mode (as install_models, voice_engine install and download_model); renders in ask-first chats need approved: true.`
  },
  {
    id: 'tasks',
    title: 'Common tasks',
    summary: 'Step-by-step recipes for frequent requests',
    see: ['ui-control'],
    body: `Make a character and use them in a story: create_character (look + personality) → generate_character_portrait → generate_character_sheet → make_character_voice → create_story or start_story with them in the cast (story_cast add).
Play a story for the user: start_story (scenario or idea) → story_turn (do / say / story / continue) → story_media (see / animate / narrate) → open_story to show it.
Picture → clip → video: generate_image → animate_image (or generate_video) → create_timeline with the clips → export_timeline.
Song with artwork and a video: compose_song (wait) → song_action share_video, or song_action send_to_timeline.
Change the look of Stitch: set_theme (accent, background, glass, buttons); wallpapers: wallpaper list / apply.
Switch models: list_text_models → set_chat_model (chat or default); image models: list_image_models; install what a recipe needs: Models page (install_models asks first).
Free GPU memory before a big job: system_status → free_gpu_memory (ask first).
Something on a page without a tool: navigate → ui_snapshot → ui_act.
Code in a project folder: workspace list (or create_workspace / add_folder) → workspace new_session with the task as message (or delegate_task) → the user follows it in that session; workspace set_default makes new chats work there.
Where is a setting: get_settings (all sections with meanings) or app_guide topic settings.`
  },
  {
    id: 'troubleshooting',
    title: 'Troubleshooting',
    summary: 'Common problems and what to do',
    see: ['comfyui', 'jobs', 'text-models'],
    body: `Render waits "no ComfyUI": Settings → GPUs → start the managed ComfyUI (or check the ComfyUI connector); comfyui start. Waits for models: Install missing models on the recipe, or on a linked PC: install there / run here. Recipe not available: its model files aren't installed (Models → Manage shows what each feature needs). Out of memory / very slow: free_gpu_memory, smaller model, lower resolution or context; Settings → Automations make room. Text model doesn't answer: list_text_models refresh; LM Studio / Ollama must be running; llama.cpp: text_engine status / logs. Voice engine missing: voice_engine install (downloads) or pick a cloud voice. Voice chat silent: Settings → Sound (microphone / speaker). Phone can't connect: Settings → Phone (remote on, same network / Tailscale / anywhere, direct Wi-Fi). Web search off: Skills → Web search. Logs: comfyui logs, text_engine logs.`
  }
]

const TOPIC_BY_ID = new Map(MANUAL.map((t) => [t.id, t]))

export function manualTopic(id: string, extra: ManualTopic[] = []): ManualTopic | undefined {
  const k = id.trim().toLowerCase().replace(/[\s_]+/g, '-')
  return TOPIC_BY_ID.get(k) ?? extra.find((t) => t.id === k) ?? [...MANUAL, ...extra].find((t) => t.title.toLowerCase() === id.trim().toLowerCase())
}

/** Paragraphs that match the words, best first (topic + the paragraph). */
export function searchManual(query: string, topics: ManualTopic[], limit = 5): { topic: string; title: string; text: string; score: number }[] {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}.]+/u)
    .filter((w) => w.length > 1 && !STOP.has(w))
  if (!words.length) return []
  const hits: { topic: string; title: string; text: string; score: number }[] = []
  for (const t of topics) {
    const head = `${t.title} ${t.summary}`.toLowerCase()
    for (const para of t.body.split(/\n+/)) {
      const p = para.toLowerCase()
      let score = 0
      for (const w of words) {
        if (p.includes(w)) score += 2 + (p.split(w).length - 2) * 0.25
        if (head.includes(w)) score += 1.5
      }
      if (score > 0) hits.push({ topic: t.id, title: t.title, text: para.length > 900 ? `${para.slice(0, 899)}…` : para, score })
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit)
}

const STOP = new Set(['the', 'and', 'for', 'how', 'what', 'where', 'can', 'does', 'with', 'this', 'that', 'into', 'from', 'are', 'you', 'its', 'set', 'get', 'use', 'make', 'do', 'to', 'of', 'in', 'on', 'is', 'it', 'my', 'me', 'a', 'an', 'i'])

/**
 * The short map every agent prompt carries: the areas, what runs underneath and how to learn more. `voice` is the
 * spoken version (shorter); `prefix` names the tools as the agent sees them (harnesses: mcp__stitch__).
 */
export function appMap(
  opts: {
    voice?: boolean
    prefix?: string
    /** The agent has the app group (app_guide, ui_*); default yes. */
    tools?: boolean
    /** Leave out the "learn more / operate the screen" line (the caller says it already). */
    pointer?: boolean
  } = {}
): string {
  const p = opts.prefix ?? ''
  const tools = opts.tools !== false
  if (opts.voice) {
    return `Stitch's areas: Chat, Stories, Characters, Generate, Studio (video + music + DAW), Assets, Projects, Agents, Models, Skills, Connectors, Settings.${tools ? ` ${p}app_guide explains any part; dedicated tools first, else ${p}ui_snapshot + ${p}ui_act operate whatever is on screen.` : ''}`
  }
  if (!tools) return 'Stitch’s pages: Chat, Stories, Characters, Generate, Studio (video editor, music studio, DAW), Assets, Projects, Agents, Models, Skills, Connectors, Settings.'
  return [
    'Stitch map — pages: Chat (/), Stories (scenarios, playing /play/<id>, Composer, Chub.ai), Characters (+ Character Studio node workflows), Generate (image / video / audio / Voice studio), Studio (video editor) and Music studio (Create, library, player, DAW), Assets (library), Projects, Agents (agents, workspaces), Models (installed, Civitai, GGUF text models), Skills, Connectors, Settings (General, Appearance, Sound, Images, GPUs, Computers, Text engine, Agents, Automations, Models & storage, Chub.ai, Phone, Updates).',
    'Underneath: ComfyUI renders everything visual and musical through recipes and a job queue (Stitch-managed instances per GPU, linked PCs); a local voice engine (Qwen3-TTS, Kokoro, Pocket TTS); text connectors (LM Studio, Ollama, the llama.cpp engine, cloud APIs); an automation planner that places models on GPUs for multi-model actions.',
    opts.pointer === false
      ? ''
      : `Learn more with ${p}app_guide (a topic, or search: "how do panels work", "where is the GPU layout"). Use dedicated tools first; for anything else ${p}ui_snapshot lists the controls on screen and ${p}ui_act clicks / types / chooses / toggles them by ref.`
  ]
    .filter(Boolean)
    .join('\n')
}
