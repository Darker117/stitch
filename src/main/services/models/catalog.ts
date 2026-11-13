// Curated model catalog: the exact Hugging Face files each built-in recipe
// needs (repo + path + size + sha256, verified against the Hub API on
// 2026-09-25), install plans (what's there, what's missing, how big) and
// installs into the default models path or a folder the user picks.
import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { CatalogEntry, CatalogFile, DownloadState, InstallPlan, InstallPlanFile, InstallRequest } from '@shared/types'
import { getSettings, updateSettings } from '../../settings'
import { knownModels } from '../comfy/jobs'
import { scanModelsDir } from '../comfy/process'
import { fileArch, recipeById, type Requirement } from '../comfy/recipes'
import { archFromName } from '@shared/model-arch'
import { catalogDest, downloadFor, startHfDownload } from './downloads'
import { knownBase, modelsHome, normalizeBase } from './home'
import { hfToken } from './hf'

// ─── Files ───────────────────────────────────────────────────────────────────

const f = (folder: string, repo: string, path: string, size: number, sha256: string, name = basename(path)): CatalogFile => ({ folder, name, repo, path, size, sha256 })

const ACE = 'Comfy-Org/ace_step_1.5_ComfyUI_files'
const SA3 = 'Comfy-Org/stable-audio-3'
const MMM3 = 'Comfy-Org/MiniMax-Music-3'
const H3 = 'Comfy-Org/MiniMax-H3'
const H3_IMAGE = 'Comfy-Org/MiniMax-H3-Image'

const F = {
  // ACE-Step 1.5 (Apache-2.0 repackage of ACE-Step/Ace-Step1.5, MIT; sizes / hashes from the Hub API 2026-09-28)
  aceXlTurbo: f('diffusion_models', ACE, 'split_files/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors', 9974719892, '86a1afb0a1f711f0e3304ff65d874df3ae6783db683dcf982513fb9b6d14ae71'),
  aceXlSft: f('diffusion_models', ACE, 'split_files/diffusion_models/acestep_v1.5_xl_sft_bf16.safetensors', 9974719930, '3c05ae268353b3540fb1fd7db4fd77ffbda9802ec641b624e15648e030ecf3ce'),
  aceXlBase: f('diffusion_models', ACE, 'split_files/diffusion_models/acestep_v1.5_xl_base_bf16.safetensors', 9974719930, '56bf816fc9a69a5f45635e867b2ad742e1e648eb51fadb7d124cb8332d2e0940'),
  aceTurbo: f('diffusion_models', ACE, 'split_files/diffusion_models/acestep_v1.5_turbo.safetensors', 4787825604, '3f6e0797fad420a39bd33979eb6e840e30989e34a3794e843d23b60ec6e422d7'),
  aceBase: f('diffusion_models', ACE, 'split_files/diffusion_models/acestep_v1.5_base.safetensors', 4787825604, '4177f600501a6d4bd81cadaa0abac557ffd15c54e5c8cb52053cdb24a0844d6b'),
  aceAio: f('checkpoints', ACE, 'checkpoints/ace_step_1.5_turbo_aio.safetensors', 10025478736, '67b0f43aa5c51c840bd0228e6a935d8ff416ec87e5df2fc0637da17a561252bc'),
  ace06: f('text_encoders', ACE, 'split_files/text_encoders/qwen_0.6b_ace15.safetensors', 1191588248, 'fd4590c82153b8ddb67e15a2e7aaa8afa8b83a858c8a9b82a4831063156aa7a7'),
  ace17b: f('text_encoders', ACE, 'split_files/text_encoders/qwen_1.7b_ace15.safetensors', 3708523360, 'ed63e9247d1f55f3ace04fa11e95b085fc82d459c82c5626f0b2e37b91ebd710'),
  ace4b: f('text_encoders', ACE, 'split_files/text_encoders/qwen_4b_ace15.safetensors', 8379154232, 'ffe5ffb855086c2ab55e467e9859fb01894781020a0376484dd19de166b79873'),
  aceVae: f('vae', ACE, 'split_files/vae/ace_1.5_vae.safetensors', 337431732, '6de92e3a862acd287e08b024ac90f0783a8635451b728721a33ff03565bcb2bb'),
  // YuE2 (m-a-p/YuE2-3B repackaged by Comfy-Org: model + lyrics encoder + audio VAE in one checkpoint; CC BY-NC 4.0)
  yue2Int8: f('checkpoints', 'Comfy-Org/YuE2', 'checkpoints/yue2_3b_int8_convrot.safetensors', 3960938800, '96fe199377309001ed8cd26a944baeee8cc31a20ba7c36d1d3c0a7e1f4149db6'),
  yue2Bf16: f('checkpoints', 'Comfy-Org/YuE2', 'checkpoints/yue2_3b_bf16.safetensors', 7799983228, '33765adbf9813c9a50318218760b2fd819a319862460a04884607581961c6fee'),
  // SheetSage2 (m-a-p): transcribes a song's melody (and chords) to ABC for YuE2 covers
  sheetSage: f('audio_encoders', 'Comfy-Org/YuE2', 'audio_encoders/sheetsage2_bf16.safetensors', 1386868122, '5fd960ce3df281e3f3a889d174584d88f96247711480cf96377b12d7e8b6adc5'),
  // MiniMax Music 3 (Apache-2.0 repackage of MiniMaxAI/MiniMax-Music3)
  mmm3Int8: f('diffusion_models', MMM3, 'diffusion_models/minimax_music3_dit_int8_convrot.safetensors', 2502161682, 'd6b959633e69899f99f3a92d6741c0fe79f26958a30811e50e372ef978b24d5f'),
  mmm3Fp16: f('diffusion_models', MMM3, 'diffusion_models/minimax_music3_dit_fp16.safetensors', 4914197682, '45494a2b6b69af115902ff28eaf54118d19067aa54da01000f3e3efce7ba0e34'),
  mmm3Te: f('text_encoders', MMM3, 'text_encoders/minimax_music3_text_encoder_pruned_int8_convrot.safetensors', 9196611886, '010b7416d2336a08c711bc22ee65849c9623069ddb7d89bec011a75699e52014'),
  mmm3Vae: f('vae', MMM3, 'vae/minimax_music3_dav.safetensors', 216696128, '2a32155b769be01445fcc2a8663b910fc9e1751e18dc1c3ec528064512d9ef0c'),
  // Stable Audio 3 (ungated Comfy-Org repackage; stabilityai/stable-audio-3-medium itself is gated)
  sa3Medium: f('checkpoints', SA3, 'checkpoints/stable_audio_3_medium.safetensors', 9222116660, '48d9c65e290e7bcd5194e0633bfc2424a59ee9683f5c2d58762d997b7d8ce0b5'),
  sa3MediumBase: f('checkpoints', SA3, 'checkpoints/stable_audio_3_medium_base.safetensors', 9222116660, 'c443fcc4d491475064cd0ff3eb92459b1e5f5060e86d96d016f048e528e24195'),
  sa3SmallSfx: f('checkpoints', SA3, 'checkpoints/stable_audio_3_small_sfx.safetensors', 2270384940, 'ed9cf1b6172f1a8c2921a9560c21109ff3239524563ced9dce6dcdef41e2f515'),
  sa3SmallMusic: f('checkpoints', SA3, 'checkpoints/stable_audio_3_small_music.safetensors', 2270384940, 'da85866b11b01d0694d990785f6abbd79c8064df1b0e6f8aea52935e0ef84b64'),
  t5gemma: f('text_encoders', SA3, 'text_encoders/t5gemma_b_b_ul2.safetensors', 1187264003, '1e1eba25be8872edb0d3c6335c6658fd6388e7b14b60da6e454e404cfcd8150e'),
  // Krea 2
  krea2Turbo: f('diffusion_models', 'Comfy-Org/Krea-2', 'diffusion_models/krea2_turbo_int8_convrot.safetensors', 13492686496, '8e4eeda70dd5037ab1ba2bef6b417f9f901e26093117cf397f741fc1fdaaf3f1'),
  qwen3vl4b: f('text_encoders', 'Comfy-Org/Krea-2', 'text_encoders/qwen3vl_4b_fp8_scaled.safetensors', 5242467968, '54bd5144df0bbc25dd6ccadfcb826b521445a1b06ae5a42570bdd2974ca87094'),
  qwenImageVae: f('vae', 'Comfy-Org/Krea-2', 'vae/qwen_image_vae.safetensors', 253806246, 'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f'),
  // Qwen Image 2.1
  qwen21: f('diffusion_models', 'Comfy-Org/Qwen-Image-2.1', 'diffusion_models/qwen_image_2.1_int8_convrot.safetensors', 7256783064, 'cb74113cb03faecd79611b01fd7fd642f0aa60d6f0b95086abee214d75eaa57d'),
  // Qwen Image 2.1 Turbo (Qwen/Qwen-Image-2.1-Turbo: 8 steps, CFG 1; hub API 2026-10-10) — runs on the Qwen Image 2.1 recipes
  qwen21Turbo: f('diffusion_models', 'Comfy-Org/Qwen-Image-2.1', 'diffusion_models/qwen_image_2.1_turbo_int8_convrot.safetensors', 7256787829, '8144a0182964aa8403ad6dbc011db837304167d235161b9aabaa8532e967314c'),
  qwen3vl8b: f('text_encoders', 'Comfy-Org/Qwen-Image-2.1', 'text_encoders/qwen3vl_8b_int8_convrot.safetensors', 9350798360, '8bfd0f6e12abf2d2d697ecc888e5e90b0d6741d6708f05799f53afa560452e8f'),
  qwen21Vae: f('vae', 'Comfy-Org/Qwen-Image-2.1', 'vae/qwen_image_2.1_vae_bf16.safetensors', 675509688, 'bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9'),
  // Flux 2 Klein 4B
  klein4b: f('diffusion_models', 'Comfy-Org/vae-text-encorder-for-flux-klein-4b', 'split_files/diffusion_models/flux-2-klein-4b.safetensors', 7751105712, 'ec3d4e733a771f61c052fb4856c48b336c55eaf2c65487c2a1faeb9bbda7a343'),
  qwen3_4b: f('text_encoders', 'Comfy-Org/vae-text-encorder-for-flux-klein-4b', 'split_files/text_encoders/qwen_3_4b.safetensors', 8044982048, '6c671498573ac2f7a5501502ccce8d2b08ea6ca2f661c458e708f36b36edfc5a'),
  flux2Vae: f('vae', 'Comfy-Org/vae-text-encorder-for-flux-klein-4b', 'split_files/vae/flux2-vae.safetensors', 336211292, '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3'),
  // MOSS-Image (OpenMOSS, Apache-2.0) and Ideogram 4 (Ideogram 4 Non-Commercial), Comfy-Org's repackages
  mossSftInt8: f('diffusion_models', 'Comfy-Org/MOSS-Image', 'diffusion_models/moss_image_sft_int8_convrot.safetensors', 5413698958, 'b4d1475bc7eeffd7b809e82ea13a1fba1fb85c4e18365af3813722faa5c0fe4f'),
  mossSftBf16: f('diffusion_models', 'Comfy-Org/MOSS-Image', 'diffusion_models/moss_image_sft_bf16.safetensors', 10164655808, 'f96738d8116d78b7316b57c663d8c98591ddafab7488f48e3099b7655e34ab6f'),
  mossBaseInt8: f('diffusion_models', 'Comfy-Org/MOSS-Image', 'diffusion_models/moss_image_base_int8_convrot.safetensors', 5413698958, 'f601c1e1161915fb3fea003da0c1782e374dd960fbb3978bc0e4e3fa1f2d8e6f'),
  qwen35_9bW4a8: f('text_encoders', 'Comfy-Org/MOSS-Image', 'text_encoders/qwen3.5_9b_w4a8_gptq.safetensors', 7343591088, '4cc6a1543ad2061806da46f35f90cadb4801dcba246c44782cf42ec0feb6407c'),
  flux2VaeSmall: f('vae', 'Comfy-Org/MOSS-Image', 'vae/flux2-vae_small.safetensors', 249521340, 'd8d52ba036475f5fb07c8b435e176d3d97ebfa82f0d1a1c317f9cc1e25bd013b'),
  ideogram4Int8: f('diffusion_models', 'Comfy-Org/Ideogram-4', 'diffusion_models/ideogram4_int8_convrot.safetensors', 9583465712, 'a9164002943463b4c7b2abd88c82a488c088acc35762651e4d8604d6ce4a163d'),
  ideogram4UncondInt8: f('diffusion_models', 'Comfy-Org/Ideogram-4', 'diffusion_models/ideogram4_unconditional_int8_convrot.safetensors', 9583465712, 'cd03ed94f244c9cb705e7d30ca0f40b5f5b004bb20674117adff88d16416c23d'),
  ideogram4Nvfp4: f('diffusion_models', 'Comfy-Org/Ideogram-4', 'diffusion_models/ideogram4_nvfp4_mixed.safetensors', 5490550037, 'e7923b4b0a1129ae5afcc09e63046185688c8b09eb9a1a748cccdbde5d381609'),
  ideogram4UncondNvfp4: f('diffusion_models', 'Comfy-Org/Ideogram-4', 'diffusion_models/ideogram4_unconditional_nvfp4_mixed.safetensors', 5490550037, '639e37bd1dd7ee35e23c7cfccf93a518ddc7f4587818956ec42b31e659fd6ac0'),
  qwen3vl8bFp8: f('text_encoders', 'Comfy-Org/Ideogram-4', 'text_encoders/qwen3vl_8b_fp8_scaled.safetensors', 10588637512, '4ba424cf62e51392e4d1a39933e803706f4e823c1065f36aaf149c6453f66bcd'),
  qwen3vl8bNvfp4: f('text_encoders', 'Comfy-Org/Ideogram-4', 'text_encoders/qwen3vl_8b_nvfp4.safetensors', 6305221764, 'e462e9e0c3b9313ae17f82040d7c77beb92d7aef3e40692d7803228dab7c3b98'),
  // Flux.1 Kontext dev
  kontext: f('diffusion_models', 'Comfy-Org/flux1-kontext-dev_ComfyUI', 'split_files/diffusion_models/flux1-dev-kontext_fp8_scaled.safetensors', 11904640136, '630ba795ec64283b4230ea23cf79406c2c68b7c578229ed139f30043eadb30a2'),
  clipL: f('text_encoders', 'comfyanonymous/flux_text_encoders', 'clip_l.safetensors', 246144152, '660c6f5b1abae9dc498ac2d21e1347d2abdb0cf6c0c0c8576cd796491d9a6cdd'),
  t5xxlFp8: f('text_encoders', 'comfyanonymous/flux_text_encoders', 't5xxl_fp8_e4m3fn_scaled.safetensors', 5157348688, 'a498f0485dc9536735258018417c3fd7758dc3bccc0a645feaa472b34955557a'),
  fluxAe: f('vae', 'Comfy-Org/Lumina_Image_2.0_Repackaged', 'split_files/vae/ae.safetensors', 335304388, 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38'),
  // Anima
  animaBase: f('diffusion_models', 'circlestone-labs/Anima', 'split_files/diffusion_models/anima-base-v1.0.safetensors', 4182218328, 'bd43b7cffe1ed1153d9c41e7beb2f18cb1273eafbaa3af3edd6a173dc90a006e'),
  qwen3_06b: f('text_encoders', 'circlestone-labs/Anima', 'split_files/text_encoders/qwen_3_06b_base.safetensors', 1192135096, 'cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba'),
  animaTurbo: f('loras', 'circlestone-labs/Anima-Official-LoRAs', 'anima-turbo-lora-v0.2.safetensors', 148902616, '1b55e40bdb1d0e5a78cb498f245fccfdaae97823265db957d2aabdcf4cd3caf1'),
  // MiniMax H3
  fastH3: f('diffusion_models', 'FastVideo/FastVideo-FastH3-Comfy', 'diffusion_models/fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', 22128378696, '0922785978dc9bfe1adf27d8b291b0ca763f9f165f882e6cb297c72fbb6deda8'),
  // FastH3 Omni (FastVideo, 8-step reference to video; hub listing 2026-10-25) — took the place of MiniMax's ref2va model and its turbo LoRA
  fastH3Omni: f('diffusion_models', 'FastVideo/FastH3-Omni-Comfy', 'diffusion_models/fasth3_omniref_8step_pruned_int8_convrot.safetensors', 22213723064, '851b2dc9670ed864b7f1e951ac9da047d83b1c04ded9bfcc1a9e5bba0ee33f80'),
  fastH3OmniNvfp4: f('diffusion_models', 'FastVideo/FastH3-Omni-NVFP4-QAD-Comfy', 'fasth3_omniref_qad_nvfp4_comfy.safetensors', 13773998700, 'bf25ee58df65b4dfee349d612f7ac62a2fea0dddd1e68eb37e75c8ce8b166f5a'),
  h3Te: f('text_encoders', H3, 'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 15687142551, '35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6'),
  // MiniMax H3 Image (Comfy-Org's repackage; MiniMax-H3-Image Community License; sizes / hashes from the Hub API 2026-11-11). Its encoder is H3's.
  h3ImageInt8: f('diffusion_models', H3_IMAGE, 'diffusion_models/minimax_h3_image_pruned_int8_convrot.safetensors', 20979314802, '83eb140f1ff95c068f8a6886e6d3f3d0d4ab2e07bb2fe6d2ef992a51146ee622'),
  h3ImageW4a8: f('diffusion_models', H3_IMAGE, 'diffusion_models/minimax_h3_image_pruned_w4a8.safetensors', 12549794530, '517cc19b85348386f4df7c806dce80d839d0899e7cdaa3e1dbb09de964381dbb'),
  h3ImageBf16: f('diffusion_models', H3_IMAGE, 'diffusion_models/minimax_h3_image_pruned_bf16.safetensors', 40234657162, 'a767f5325db019588b3491a93d80288d336c826a7aeb87bec67675e554367222'),
  h3ImageVae: f('vae', H3_IMAGE, 'vae/minimax_h3_image_vae_fp16.safetensors', 1168505312, 'd80e9c2e5cfc9844869961ff5a58c9a9e52182df6bfb30b26018dd7f348721af'),
  h3VideoVae: f('vae', H3, 'vae/minimax_h3_video_vae_fp16.safetensors', 5207808496, '7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522'),
  h3AudioVae: f('vae', H3, 'vae/minimax_h3_audio_vae_fp32.safetensors', 605254808, '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48'),
  // MiniMax's own reference model (H3 Reference) and its 4-step turbo LoRA
  h3Ref2va: f('diffusion_models', H3, 'diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors', 20970379616, '9255f52b6677845ad238f20dfaafa94727053694127ab7f255c048f0f9365779'),
  h3RefTurbo: f('loras', H3, 'loras/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors', 1956193000, '5b9ab5ade15d0775676d01a907268a69a1468dc6033b3b0d3ded5502f3ebb84c'),
  // LatentSync 1.6 (ByteDance, openrail++) for the lip-sync pass: its UNet and Whisper tiny, and the SD VAE it encodes
  // with (stabilityai/sd-vae-ft-mse, MIT) — all under checkpoints/LatentSync-1.6/, where its node looks (hub API 2026-10-12)
  latentsyncUnet: f('checkpoints', 'ByteDance/LatentSync-1.6', 'latentsync_unet.pt', 5072222488, '0a478e89eb660f82da4c35dbdde8a5adfb27f99d1b4e50edd03729e1e98316d3', 'LatentSync-1.6/latentsync_unet.pt'),
  latentsyncWhisper: f('checkpoints', 'ByteDance/LatentSync-1.6', 'whisper/tiny.pt', 75572083, '65147644a518d12f04e32d6f3b26facc3f8dd46e5390956a9424a650c0ce22b9', 'LatentSync-1.6/whisper/tiny.pt'),
  latentsyncVae: f('checkpoints', 'stabilityai/sd-vae-ft-mse', 'diffusion_pytorch_model.safetensors', 334643276, 'a1d993488569e928462932c8c38a0760b874d166399b14414135bd9c42df5815', 'LatentSync-1.6/vae/diffusion_pytorch_model.safetensors'),
  latentsyncVaeConfig: { ...f('checkpoints', 'stabilityai/sd-vae-ft-mse', 'config.json', 547, '', 'LatentSync-1.6/vae/config.json'), sha256: undefined, role: 'VAE config' },
  // TRELLIS.2 (microsoft/TRELLIS.2-4B, MIT) and Pixal3D (TencentARC/Pixal3D, MIT), repackaged by Comfy-Org for ComfyUI's
  // native nodes; both use TRELLIS.2's shape / texture VAEs, DINOv3 (Pixal3D's copy bundles its NAF upsampler), MoGe 2
  // for Pixal3D's camera and BiRefNet to cut the subject out (hub API 2026-10-18)
  trellis2Int8: f('diffusion_models', 'Comfy-Org/TRELLIS.2', 'diffusion_models/trellis_2_int8_convrot.safetensors', 5253048192, 'd01952ad137213f6a868f86b6b877026276f84af5eec23069217475a0bad3a31'),
  trellis2Bf16: f('diffusion_models', 'Comfy-Org/TRELLIS.2', 'diffusion_models/trellis_2_bf16.safetensors', 10338297616, 'bf8ebe29f2d73722ca8a17b7aa65ef07650eb26d04799ae600482058f96921b5'),
  pixal3dInt8: f('diffusion_models', 'Comfy-Org/Pixal3D', 'diffusion_models/pixal3d_int8_convrot.safetensors', 5584555824, '4621eac3b715484f79303c7152af641fe0b2b14f4d0e3d394fd6922d00f955ec'),
  pixal3dBf16: f('diffusion_models', 'Comfy-Org/Pixal3D', 'diffusion_models/pixal3d_bf16.safetensors', 10999317704, '5f3cd67b7ff9104d810754bcd89e47a6c2393e41f8c0a808d0dead37802d85fe'),
  pixal3dMvInt8: f('diffusion_models', 'Comfy-Org/Pixal3D', 'diffusion_models/pixal3d_multiview_int8_convrot.safetensors', 5584555824, '6b1eb3328930d921d3b57508d9c46cceec1c174dcedeebc14f176ab67d49f477'),
  pixal3dMvBf16: f('diffusion_models', 'Comfy-Org/Pixal3D', 'diffusion_models/pixal3d_multiview_bf16.safetensors', 10999317704, '302d00adb453f089c87ea083ebde2c9087bc259170d17910136ad1d8231f49a3'),
  trellis2ShapeVae: f('vae', 'Comfy-Org/TRELLIS.2', 'vae/trellis_2_shape_vae_bf16.safetensors', 1095844024, 'de0cb4949a76c59ee5c091a995a69bcc8c51d5aeda939f0c641a50d2a72341f4'),
  trellis2TextureVae: f('vae', 'Comfy-Org/TRELLIS.2', 'vae/trellis_2_texture_vae_bf16.safetensors', 948461364, '714e5ebf094a610e12a8e3b5175c18a62f37f6ea4218acb6073644456b73ab0e'),
  dinoV3Naf: f('clip_vision', 'Comfy-Org/Pixal3D', 'clip_vision/dino_v3_L_naf_fp32.safetensors', 1215214176, '4ad2ec4e0879a5b5b04cd97325cc37da954a7b6edca5170b86510f17f2b2290f'),
  moge2: f('geometry_estimation', 'Comfy-Org/MoGe', 'geometry_estimation/moge_2_vitl_normal_fp16.safetensors', 661859924, 'cb1a692d03235671e959e81360d7b4d9f44aefadb1f852d6ca6aa17799d5e31f'),
  birefnet: f('background_removal', 'Comfy-Org/BiRefNet', 'background_removal/birefnet.safetensors', 444473596, '9ab37426bf4de0567af6b5d21b16151357149139362e6e8992021b8ce356a154'),
  // HY-Motion 1.0 (tencent/HY-Motion-1.0, Tencent Hunyuan Community License) with the text encoders its ComfyUI
  // extension reads: Qwen3-8B pre-quantized to 4-bit (unsloth, Apache-2.0) and CLIP-L (OpenAI, MIT) — all under
  // <models>/HY-Motion/ckpts/ where ComfyUI-HY-Motion1 looks (hub API 2026-10-19)
  hyMotion: f('hymotion', 'tencent/HY-Motion-1.0', 'HY-Motion-1.0/latest.ckpt', 4171703514, '4fa91c6085f30c49bccda150b28d6c8d0887dc07e6d5d4ec0055482732635f10', 'ckpts/tencent/HY-Motion-1.0/latest.ckpt'),
  hyMotionConfig: { ...f('hymotion', 'tencent/HY-Motion-1.0', 'HY-Motion-1.0/config.yml', 956, '', 'ckpts/tencent/HY-Motion-1.0/config.yml'), sha256: undefined, role: 'config' },
  hyMotionLite: f('hymotion', 'tencent/HY-Motion-1.0', 'HY-Motion-1.0-Lite/latest.ckpt', 1843542538, 'd83f118f8d74db76249db86dcf9982a8229f43ef4e9fa11f683019d6230dd486', 'ckpts/tencent/HY-Motion-1.0-Lite/latest.ckpt'),
  hyMotionLiteConfig: { ...f('hymotion', 'tencent/HY-Motion-1.0', 'HY-Motion-1.0-Lite/config.yml', 955, '', 'ckpts/tencent/HY-Motion-1.0-Lite/config.yml'), sha256: undefined, role: 'config' },
  qwen3_8bBnb: f('hymotion', 'unsloth/Qwen3-8B-bnb-4bit', 'model.safetensors', 6073558089, '2d7930212c1a43efade360fa2d66cc0188ebda793b08fb4f8ec1143299147381', 'ckpts/Qwen3-8B-bnb-4bit/model.safetensors'),
  clipL14: f('hymotion', 'openai/clip-vit-large-patch14', 'model.safetensors', 1710540580, 'a2bf730a0c7debf160f7a6b50b3aaf3703e7e88ac73de7a314903141db026dcb', 'ckpts/clip-vit-large-patch14/model.safetensors'),
  // MSFlow (ly-corporation/MSFlow's MMDiT_xyz_pretrained, Apache-2.0, trained on HumanML3D) and the DistilBERT it reads
  // the words with (distilbert/distilbert-base-uncased, Apache-2.0) — laid out as on the hub under <models>/MSFlow/
  // Idol (speridlabs/idol, Apache-2.0; its BiRefNet is the one TRELLIS.2 uses, so that file stays on the hub), and the
  // DINOv3 ViT-H+ it reads pictures with: facebook/dinov3-vith16plus is gated with manual approval, TripoSplat's makers
  // (VAST-AI, the network Idol is built on) publish the same encoder in ComfyUI's format under the DINOv3 License.
  idolDenoiser: { ...f('diffusion_models', 'speridlabs/idol', 'denoiser.safetensors', 1482258308, 'ded2cacf671bf3978ebc62729087abdbd318ef4752e6805b4c9fc8ffa51fe716', 'idol_denoiser.safetensors'), revision: '2731c2291fc65a797c5cb627a5e5526fc1490902' },
  idolDecoder: { ...f('idol', 'speridlabs/idol', 'decoder.safetensors', 203171696, '9da4d7676bfcadb1c3fdfbff796e6257dadf82d26ec05be7717c79b2b13a1c4e'), revision: '2731c2291fc65a797c5cb627a5e5526fc1490902' },
  idolDecoderGs: { ...f('idol', 'speridlabs/idol', 'decoder_gs.safetensors', 949083036, '3087eb8ee5763206a53e4078acf2a1bf382dab5147d407ec13a2cf39c04cc544'), revision: '2731c2291fc65a797c5cb627a5e5526fc1490902' },
  dinoV3H: { ...f('clip_vision', 'VAST-AI/TripoSplat', 'clip_vision/dino_v3_vit_h.safetensors', 1681247696, 'a29ef35101a16966972a0d50732a6f3a608ff7cfffb2afa9bbe9007cb842cc53'), revision: '56a96e603204ec410c4da60c13ea4fa09a2169a9' },
  msflowCkpt: { ...f('msflow', 'ly-corporation/MSFlow', 'checkpoints/t2m/MMDiT_xyz_pretrained/model/latest.tar', 548761266, '5e6da1dfc23cf20e45a40bc9a5f150caa0c88fa53052de62926b460c786f946c', 'MMDiT_xyz_pretrained/model/latest.tar'), revision: 'e272ad6d023a18af53d248ffdd7b36560d1cea4a' },
  msflowConfig: { ...f('msflow', 'ly-corporation/MSFlow', 'checkpoints/t2m/MMDiT_xyz_pretrained/config.yaml', 951, '18bd99f504ae86c68f2b3dc90d59054a5d726f51c3e09229a2832f9a09e60074', 'MMDiT_xyz_pretrained/config.yaml'), revision: 'e272ad6d023a18af53d248ffdd7b36560d1cea4a', role: 'config' },
  msflowLicense: { ...f('msflow', 'ly-corporation/MSFlow', 'LICENSE', 11356, '43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1', 'MMDiT_xyz_pretrained/LICENSE'), revision: 'e272ad6d023a18af53d248ffdd7b36560d1cea4a', role: 'license' },
  distilbert: { ...f('msflow', 'distilbert/distilbert-base-uncased', 'model.safetensors', 267954768, '5e3f1108e3cb34ee048634875d8482665b65ac713291a7e32396fb18f6ff0063', 'distilbert-base-uncased/model.safetensors'), revision: '12040accade4e8a0f71eabdb258fecc2e7e948be' },
  distilbertConfig: { ...f('msflow', 'distilbert/distilbert-base-uncased', 'config.json', 483, '69c94b0222d5d1f4b0ad027ca7416cdafb98378cbbb8305d0bf47c9365c60c83', 'distilbert-base-uncased/config.json'), revision: '12040accade4e8a0f71eabdb258fecc2e7e948be', role: 'config' },
  distilbertTokenizer: { ...f('msflow', 'distilbert/distilbert-base-uncased', 'tokenizer.json', 466062, 'ce64fce797c24f68df90b40a3f74f579b336a493db14bd583fd520ea0d8c9a98', 'distilbert-base-uncased/tokenizer.json'), revision: '12040accade4e8a0f71eabdb258fecc2e7e948be', role: 'config' },
  distilbertTokenizerConfig: { ...f('msflow', 'distilbert/distilbert-base-uncased', 'tokenizer_config.json', 48, 'a025160ef0431f1a392f6f050c1310f4c5d9fb6f275932dbccba73c4d214bf10', 'distilbert-base-uncased/tokenizer_config.json'), revision: '12040accade4e8a0f71eabdb258fecc2e7e948be', role: 'config' },
  distilbertVocab: { ...f('msflow', 'distilbert/distilbert-base-uncased', 'vocab.txt', 231508, '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3', 'distilbert-base-uncased/vocab.txt'), revision: '12040accade4e8a0f71eabdb258fecc2e7e948be', role: 'config' },
  // SDXL / Illustrious
  illustrious2: f('checkpoints', 'OnomaAIResearch/Illustrious-XL-v2.0', 'Illustrious-XL-v2.0.safetensors', 6938040674, 'c2a1a3eaa13d4c107dc7e00c3fe830cab427aa026362740ea094745b3422a331'),
  // ── more video models (sizes / hashes from the Hub API 2026-11-03) ──
  // LTX-2.3 (Lightricks; LTX-2 Community License) as unsloth's GGUF + Comfy-Org's Gemma 3 12B — all ungated
  ltx23Q4: f('diffusion_models', 'unsloth/LTX-2.3-GGUF', 'distilled-1.1/ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf', 14194441248, '5d09efdc0b8ec2054c44a05366cd7c6634ffa333b379b1f8baf018a78974b73d'),
  ltx23Q3: f('diffusion_models', 'unsloth/LTX-2.3-GGUF', 'distilled-1.1/ltx-2.3-22b-distilled-1.1-Q3_K_M.gguf', 10629508128, 'f58cbbe86bffecc5779170142fcacf13b1eadf31940ea6945a03f07f2791940d'),
  ltx23Connectors: f('text_encoders', 'unsloth/LTX-2.3-GGUF', 'text_encoders/ltx-2.3-22b-distilled_embeddings_connectors.safetensors', 2312144712, 'c61cbb396e2a8175d8b2da51f0fdac885a4ccd22c9f64dafa5aa2c455dc8a507'),
  ltx23VideoVae: f('vae', 'unsloth/LTX-2.3-GGUF', 'vae/ltx-2.3-22b-distilled_video_vae.safetensors', 1452256522, 'e68d6d8f8a42942ac9b862cc315beb3bc30805a8876c7ad63ba5bf7a2b8e168a'),
  ltx23AudioVae: f('vae', 'unsloth/LTX-2.3-GGUF', 'vae/ltx-2.3-22b-distilled_audio_vae.safetensors', 364853140, '3cd6a6eb8cb28f5ecc12f1f3126952b2a3d2b0b42ad3270e63cefafafe0d9b57'),
  ltx23Upscaler: f('latent_upscale_models', 'Lightricks/LTX-2.3', 'ltx-2.3-spatial-upscaler-x2-1.1.safetensors', 995743560, '5f416311fa8172b65af67530758964708d29a317b830d689a51143b7f91913ed'),
  gemma3Fp4: f('text_encoders', 'Comfy-Org/ltx-2', 'split_files/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors', 9447702218, 'aaca463d11e6d8d2a4bdb0d6299214c15ef78a3f73e0ef8113d5a9d0219b3f6d'),
  // LTX-2.5: Lightricks' own files are gated (accept the licence with your Hugging Face account; the Hub hides their
  // hashes until then); unsloth's GGUF repo is open and carries the bf16 encoder, the conv-decoder VAE, audio VAE, upscaler
  ltx25Int8: { ...f('diffusion_models', 'Lightricks/LTX-2.5', 'diffusion_models/ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors', 21504034224, ''), sha256: undefined, gated: true },
  ltx25Nvfp4: { ...f('diffusion_models', 'Lightricks/LTX-2.5', 'diffusion_models/ltx-2.5-22b-distilled-transformer-nvfp4.safetensors', 18721548408, ''), sha256: undefined, gated: true },
  ltx25TeInt8: { ...f('text_encoders', 'Lightricks/LTX-2.5', 'text_encoders/gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors', 15372969374, ''), sha256: undefined, gated: true },
  ltx25VideoVae: { ...f('vae', 'Lightricks/LTX-2.5', 'vae/ltx-2.5-video-vae-bf16.safetensors', 1472223346, ''), sha256: undefined, gated: true },
  ltx25Q4: f('diffusion_models', 'unsloth/LTX-2.5-GGUF', 'distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf', 14000234880, '55442750eb0013d94fffaa4dadb577c5f4dc07107ec04389d41444f6e517d980'),
  ltx25TeBf16: f('text_encoders', 'unsloth/LTX-2.5-GGUF', 'text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors', 26263858182, 'ef7243612fdae7a75cb4d5cee9433e81380675fb6c213bd98ae74a9cd16561d1'),
  ltx25ConvVae: f('vae', 'unsloth/LTX-2.5-GGUF', 'vae/ltx-2.5-video-vae-conv-bf16.safetensors', 1452269922, '685b06ee3d9b2039647698fc4ea33175112462fc374e2777312c907897dfce8d'),
  ltx25AudioVae: f('vae', 'unsloth/LTX-2.5-GGUF', 'vae/ltx-2.5-audio-vae-bf16.safetensors', 364866540, 'c52733d37f6a7fb7949c3dc0fb468c6cb2169e4d836983a73babb9f0d54837a5'),
  ltx25Upscaler: f('latent_upscale_models', 'unsloth/LTX-2.5-GGUF', 'latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors', 995778752, 'eb5a71fe4068ee87ccdb1c3aa635e547ca76bd2d30ae20ae889f2c325c0677e8'),
  // LTX-Video 0.9.8 2B distilled: the light one (its VAE inside), on the T5-XXL above
  ltxv2b: f('checkpoints', 'Lightricks/LTX-Video', 'ltxv-2b-0.9.8-distilled.safetensors', 6340744492, '76aa8c4786af752fa6f951947129d5290c3c6c0b2fadcadea6b5e114ae2cad8f'),
  // Wan 2.2 (Apache-2.0, Comfy-Org's repackage) + lightx2v's 4-step LoRAs
  wan22Ti2v5b: f('diffusion_models', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors', 9999658848, '456f901338bd9eadbded3828b819109a9b68e8a525ca5cf8d0049a69fcfeca1e'),
  wan22Vae: f('vae', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/vae/wan2.2_vae.safetensors', 1409400960, 'e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156'),
  wan22I2vHigh: f('diffusion_models', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors', 14294742832, '6122e79d55e0f235698d11d657f3b196c5273c830da00b2b013c5a048d5e6a42'),
  wan22I2vLow: f('diffusion_models', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors', 14294742832, '5471a457b6ac404202a5fbe6c11595a3d5641fc766b00f38763f72303fffc21e'),
  wan22T2vHigh: f('diffusion_models', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors', 14293923632, 'cad711ae211c8b23455ec68cd6a190a33a3d874234a77eb57266d73f8f0e6c9f'),
  wan22T2vLow: f('diffusion_models', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors', 14293923632, 'e71b96d7c82e638694c5e7fb98fac4bfb0e4ddc5fbbb4b1df40da8f0f1278a97'),
  wan22I2vFastHigh: f('loras', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors', 1226977424, 'd176c808d6fc461999b68e321efcb7501b20b8c3797523ed0df14f7d1deff11e'),
  wan22I2vFastLow: f('loras', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors', 1226977424, '024f21de095bc8fad9809ded3e9e49a2e170dcf27075da8145ba7d60d8aab7f9'),
  wan22T2vFastHigh: f('loras', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors', 1226977424, '698321cb86bd30c4af06c9b84e656a1048c8cb54e06d50694536fb5de37fde41'),
  wan22T2vFastLow: f('loras', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors', 1226977424, 'ec95216e614b3c132c11bfb387b11feedf62163150ccc9068bca8a189771e75a'),
  // Ditto (EzioBy/Ditto, CVPR'26; CC BY-NC-SA 4.0): video editing with words — four LoRAs on Wan 2.1 VACE 14B (Apache-2.0;
  // QuantStack's GGUFs, Comfy-Org's fp16) + Kijai's CausVid 14B LoRA for its 4-step setting. Sizes / hashes from the Hub API 2026-11-13.
  vace14bQ5: f('diffusion_models', 'QuantStack/Wan2.1_14B_VACE-GGUF', 'Wan2.1_14B_VACE-Q5_K_M.gguf', 13037336480, '40dc6bf86a8b2541607be57b2c8f50f423f104ff0955fda13ae7d52a910d28f0'),
  vace14bQ8: f('diffusion_models', 'QuantStack/Wan2.1_14B_VACE-GGUF', 'Wan2.1_14B_VACE-Q8_0.gguf', 18663274400, '3c5e7ff7718e65df4940a0dbf4dcd986e0f63f6e46ee2b397a7173f3461fb0f8'),
  vace14bFp16: f('diffusion_models', 'Comfy-Org/Wan_2.1_ComfyUI_repackaged', 'split_files/diffusion_models/wan2.1_vace_14B_fp16.safetensors', 34675323640, 'f202a5c59b8a91ada1862c46a038214f1f7f216c61ec8350d25f69b919da4307'),
  causvid14b: f('loras', 'Kijai/WanVideo_comfy', 'Wan21_CausVid_14B_T2V_lora_rank32_v2.safetensors', 204551064, '3d6853cb7e7e9d6d35fb6c7163a85dab98e6c91d1341e8a3cf0bfb4e66dd68cc'),
  dittoGlobal: f('loras', 'QingyanBai/Ditto_models', 'models/ditto_global.safetensors', 245386240, '109ab7835d5f488ad5ecc7b9b9d6cd1ac5c26840fde2bfab5dfe39987dadee70', 'Ditto/ditto_global.safetensors'),
  dittoStyle: f('loras', 'QingyanBai/Ditto_models', 'models/ditto_global_style.safetensors', 245386240, '69a4d58228447a3438b0fc4d4a7b09a4ab9d2faa214c4e4d5a0d4aef7e9feb4e', 'Ditto/ditto_global_style.safetensors'),
  dittoLocal: f('loras', 'QingyanBai/Ditto_models', 'models/ditto_local.safetensors', 245386240, 'a167f810878a680685d2d64375d91d2f027dfb25ca8930ba27106592dc3f5648', 'Ditto/ditto_local.safetensors'),
  dittoReal: f('loras', 'QingyanBai/Ditto_models', 'models/ditto_sim2real.safetensors', 245386240, '2224e4c4a77913ca51857a54decf68e6e275d1cd639765ee7607067157ab017d', 'Ditto/ditto_sim2real.safetensors'),
  umt5Fp8: f('text_encoders', 'Comfy-Org/Wan_2.1_ComfyUI_repackaged', 'split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors', 6735906897, 'c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68'),
  wan21Vae: f('vae', 'Comfy-Org/Wan_2.1_ComfyUI_repackaged', 'split_files/vae/wan_2.1_vae.safetensors', 253815318, '2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b'),
  // HunyuanVideo 1.5 (Tencent Hunyuan Community License; Comfy-Org's repackage)
  hy15I2v: f('diffusion_models', 'Comfy-Org/HunyuanVideo_1.5_repackaged', 'split_files/diffusion_models/hunyuanvideo1.5_480p_i2v_step_distilled_fp8_scaled.safetensors', 8335127098, '302636263ad01e2659a18b78e96e95f44433b92def7cae1dab29b5105eeb63b1'),
  hy15T2v: f('diffusion_models', 'Comfy-Org/HunyuanVideo_1.5_repackaged', 'split_files/diffusion_models/hunyuanvideo1.5_480p_t2v_cfg_distilled_fp8_scaled.safetensors', 8330399746, 'e1dbece6b36d4a3baf7a371e655c127db11233195c5dde44ce0c08831f92b7df'),
  hy15Fast: f('loras', 'Comfy-Org/HunyuanVideo_1.5_repackaged', 'split_files/loras/hunyuanvideo1.5_t2v_480p_lightx2v_4step_lora_rank_32_bf16.safetensors', 341065682, '8fef6f9b9f2f6aa5259166e78b10a022485391dababc6a8c68585fddd31d5d62'),
  hy15Vae: f('vae', 'Comfy-Org/HunyuanVideo_1.5_repackaged', 'split_files/vae/hunyuanvideo15_vae_fp16.safetensors', 2521292758, 'e7c3091949c27e2d55ae6d5df917b99dadfebbf308e5a50d0ade0d16c90297ae'),
  qwen25vlFp8: f('text_encoders', 'Comfy-Org/HunyuanVideo_1.5_repackaged', 'split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors', 9384670680, 'cb5636d852a0ea6a9075ab1bef496c0db7aef13c02350571e388aea959c5c0b4'),
  byt5: f('text_encoders', 'Comfy-Org/HunyuanVideo_1.5_repackaged', 'split_files/text_encoders/byt5_small_glyphxl_fp16.safetensors', 438643184, '516910bb4c9b225370290e40585d1b0e6c8cd3583690f7eec2f7fb593990fb48'),
  sigclip: f('clip_vision', 'Comfy-Org/HunyuanVideo_1.5_repackaged', 'split_files/clip_vision/sigclip_vision_patch14_384.safetensors', 856505640, '1fee501deabac72f0ed17610307d7131e3e9d1e838d0363aa3c2b97a6e03fb33'),
  // Kandinsky 5 Lite (MIT) + HunyuanVideo's VAE
  k5T2v: f('diffusion_models', 'kandinskylab/Kandinsky-5.0-T2V-Lite-sft-5s', 'model/kandinsky5lite_t2v_sft_5s.safetensors', 4573130528, '9bd1cb1e67d07de19458b9ad288b906815411c68dad7910d042ceb66f61f9f44'),
  k5I2v: f('diffusion_models', 'kandinskylab/Kandinsky-5.0-I2V-Lite-5s', 'model/kandinsky5lite_i2v_5s.safetensors', 4573130528, '0bfa417e53d1da3f4d3be1fb33b79e3692edb60404154e9dbeb78e29e21c8f55'),
  hyVae: f('vae', 'Comfy-Org/HunyuanVideo_repackaged', 'split_files/vae/hunyuan_video_vae_bf16.safetensors', 492984198, 'e8f8553275406d84ccf22e7a47601650d8f98bdb8aa9ccfdd6506b57a9701aed')
}

/** A model repo's small side files (configs, tokenizers) under the same folder as its weights: no hashes on the hub. */
const sideFiles = (folder: string, repo: string, dir: string, names: [string, number][]): CatalogFile[] =>
  names.map(([n, size]) => ({ ...f(folder, repo, n, size, '', `${dir}/${n}`), sha256: undefined, role: 'config' }))

const QWEN3_8B_SIDE = sideFiles('hymotion', 'unsloth/Qwen3-8B-bnb-4bit', 'ckpts/Qwen3-8B-bnb-4bit', [
  ['added_tokens.json', 707], ['chat_template.jinja', 4673], ['config.json', 1330], ['generation_config.json', 237], ['merges.txt', 1671853],
  ['special_tokens_map.json', 614], ['tokenizer.json', 11422654], ['tokenizer_config.json', 10534], ['vocab.json', 2776833]
])
const CLIP_L14_SIDE = sideFiles('hymotion', 'openai/clip-vit-large-patch14', 'ckpts/clip-vit-large-patch14', [
  ['config.json', 4519], ['merges.txt', 524619], ['preprocessor_config.json', 316], ['special_tokens_map.json', 389], ['tokenizer.json', 2224003], ['tokenizer_config.json', 905], ['vocab.json', 961143]
])
const GGUF_EXT = [{ id: 'ComfyUI-GGUF', name: 'ComfyUI-GGUF', classes: ['UnetLoaderGGUF'], url: 'https://github.com/city96/ComfyUI-GGUF' }]
const LTX_LICENSE = 'LTX-2 Community License (free under $10M annual revenue)'
const HY_MOTION_EXT = [{ id: 'ComfyUI-HY-Motion1', name: 'ComfyUI HY-Motion1', classes: ['HYMotionGenerate'], url: 'https://github.com/jtydhr88/ComfyUI-HY-Motion1' }]

// ─── Entries ─────────────────────────────────────────────────────────────────

/** First entry listing a recipe is its default; later ones are alternatives. */
export const CATALOG: CatalogEntry[] = [
  {
    id: 'latentsync-1.6',
    name: 'LatentSync 1.6 lip sync',
    description: 'Syncs mouths to a voice line or a song’s vocals after any video model — for models that can’t take a voice themselves. The ComfyUI node (installed with ComfyUI Manager) plus the lip-sync model, its audio encoder and VAE. About 5.5 GB.',
    recipes: ['lipsync-latentsync'],
    files: [F.latentsyncUnet, F.latentsyncWhisper, F.latentsyncVae, F.latentsyncVaeConfig],
    extensions: [{ id: 'comfyui-latentsync-enhanced', name: 'ComfyUI LatentSync Enhanced', classes: ['LatentSyncEnhanced'], url: 'https://github.com/GuardSkill/ComfyUI-LatentSyncEnhanced' }],
    license: 'OpenRAIL++ (LatentSync) · MIT (SD VAE) · Apache-2.0 (node)',
    url: 'https://huggingface.co/ByteDance/LatentSync-1.6'
  },
  {
    id: 'ace-step-1.5-turbo',
    name: 'ACE-Step 1.5 Turbo',
    description: 'Fast songs with vocals in 8 steps: the 2B turbo model, the 0.6B text encoder, the 1.7B song planner and the audio VAE. About 10 GB.',
    recipes: ['ace-step-music'],
    files: [F.aceTurbo, F.ace06, F.ace17b, F.aceVae],
    license: 'MIT / Apache-2.0',
    url: `https://huggingface.co/${ACE}`
  },
  {
    id: 'ace-step-1.5-xl-turbo',
    name: 'ACE-Step 1.5 XL Turbo',
    description: 'The XL turbo model with the 4B song planner — richer songs in 8 steps, about 20 GB.',
    recipes: ['ace-step-music'],
    files: [F.aceXlTurbo, F.ace06, F.ace4b, F.aceVae],
    license: 'MIT / Apache-2.0',
    url: `https://huggingface.co/${ACE}`
  },
  {
    id: 'ace-step-1.5-xl-sft',
    name: 'ACE-Step 1.5 XL SFT (Max quality)',
    description: 'The fine-tuned XL model Max quality uses: 50 steps with real guidance, so “Exclude styles” works. With the 4B planner.',
    recipes: ['ace-step-music'],
    files: [F.aceXlSft, F.ace06, F.ace4b, F.aceVae],
    license: 'MIT / Apache-2.0',
    url: `https://huggingface.co/${ACE}`
  },
  {
    id: 'ace-step-1.5-xl-base',
    name: 'ACE-Step 1.5 XL Base',
    description: 'The XL base model (50 steps, real guidance) — the most varied, a good start for fine-tunes.',
    recipes: ['ace-step-music'],
    files: [F.aceXlBase, F.ace06, F.ace4b, F.aceVae],
    license: 'MIT / Apache-2.0',
    url: `https://huggingface.co/${ACE}`
  },
  {
    id: 'ace-step-1.5-base',
    name: 'ACE-Step 1.5 Base (2B)',
    description: 'The standard-size base model for Max quality on smaller GPUs, with the 1.7B planner.',
    recipes: ['ace-step-music'],
    files: [F.aceBase, F.ace06, F.ace17b, F.aceVae],
    license: 'MIT / Apache-2.0',
    url: `https://huggingface.co/${ACE}`
  },
  {
    id: 'ace-step-1.5-turbo-aio',
    name: 'ACE-Step 1.5 Turbo (all in one)',
    description: 'Turbo model, encoder, 1.7B planner and VAE in a single checkpoint file.',
    recipes: ['ace-step-music'],
    files: [F.aceAio],
    license: 'MIT / Apache-2.0',
    url: `https://huggingface.co/${ACE}`
  },
  {
    id: 'yue2-3b-int8',
    name: 'YuE2 3B (int8)',
    description: 'YuE2 songs with vocals — the official ComfyUI checkpoint, int8 weights with an fp16 audio VAE — plus SheetSage2 for melody-true covers.',
    recipes: ['yue2-music'],
    files: [F.yue2Int8, F.sheetSage],
    license: 'CC BY-NC 4.0 (creators may monetise their songs; companies need a licence)',
    url: 'https://huggingface.co/Comfy-Org/YuE2'
  },
  {
    id: 'yue2-3b-bf16',
    name: 'YuE2 3B (bf16, full precision)',
    description: 'Full-precision YuE2 (what Max quality prefers) — twice the size, marginally cleaner audio. With SheetSage2 for covers.',
    recipes: ['yue2-music'],
    files: [F.yue2Bf16, F.sheetSage],
    license: 'CC BY-NC 4.0 (creators may monetise their songs; companies need a licence)',
    url: 'https://huggingface.co/Comfy-Org/YuE2'
  },
  {
    id: 'minimax-music-3',
    name: 'MiniMax Music 3',
    description: 'Studio-quality songs up to 5 minutes: the int8 DiT, the pruned int8 text encoder and the DAV audio decoder. About 12 GB.',
    recipes: ['minimax-music3'],
    files: [F.mmm3Int8, F.mmm3Te, F.mmm3Vae],
    license: 'Apache-2.0',
    url: `https://huggingface.co/${MMM3}`
  },
  {
    id: 'minimax-music-3-fp16',
    name: 'MiniMax Music 3 (fp16 DiT)',
    description: 'The half-precision DiT instead of int8 — what Max quality prefers.',
    recipes: ['minimax-music3'],
    files: [F.mmm3Fp16, F.mmm3Te, F.mmm3Vae],
    license: 'Apache-2.0',
    url: `https://huggingface.co/${MMM3}`
  },
  {
    id: 'stable-audio-3-small',
    name: 'Stable Audio 3 Small (SFX + music)',
    description: 'Both small models — sound effects / one-shots and music / loops — with the T5Gemma text encoder. About 5.7 GB.',
    recipes: ['stable-audio-sfx'],
    files: [F.sa3SmallSfx, F.sa3SmallMusic, F.t5gemma],
    license: 'Stability AI Community License',
    url: `https://huggingface.co/${SA3}`
  },
  {
    id: 'stable-audio-3-medium',
    name: 'Stable Audio 3 Medium',
    description: 'The medium model for richer music beds, loops and cues, plus the T5Gemma text encoder.',
    recipes: ['stable-audio-sfx'],
    files: [F.sa3Medium, F.t5gemma],
    license: 'Stability AI Community License',
    url: `https://huggingface.co/${SA3}`
  },
  {
    id: 'stable-audio-3-medium-base',
    name: 'Stable Audio 3 Medium Base (Max quality)',
    description: 'The non-distilled medium model: 50 steps with real guidance, so “Exclude” works.',
    recipes: ['stable-audio-sfx'],
    files: [F.sa3MediumBase, F.t5gemma],
    license: 'Stability AI Community License',
    url: `https://huggingface.co/${SA3}`
  },
  {
    id: 'stable-audio-3-small-sfx',
    name: 'Stable Audio 3 Small SFX (lighter)',
    description: 'Just the small sound-effects model — tuned for SFX and one-shots.',
    recipes: ['stable-audio-sfx'],
    files: [F.sa3SmallSfx, F.t5gemma],
    license: 'Stability AI Community License',
    url: `https://huggingface.co/${SA3}`
  },
  {
    id: 'moss-image',
    name: 'MOSS-Image',
    description: 'OpenMOSS’s 5B text-to-image model with layout boxes (int8), its Qwen3.5 9B encoder and the Flux 2 VAE. About 13 GB; needs ComfyUI 0.42 or newer.',
    recipes: ['moss-image'],
    files: [F.mossSftInt8, F.qwen35_9bW4a8, F.flux2VaeSmall],
    license: 'Apache-2.0',
    url: 'https://huggingface.co/Comfy-Org/MOSS-Image'
  },
  {
    id: 'moss-image-bf16',
    name: 'MOSS-Image (bf16)',
    description: 'The full-precision MOSS-Image weights — a little more faithful, about 4.8 GB more.',
    recipes: ['moss-image'],
    files: [F.mossSftBf16, F.qwen35_9bW4a8, F.flux2VaeSmall],
    license: 'Apache-2.0',
    url: 'https://huggingface.co/Comfy-Org/MOSS-Image'
  },
  {
    id: 'moss-image-base',
    name: 'MOSS-Image Base',
    description: 'The pre-training checkpoint, kept for fine-tuning (LoRAs) — for pictures, the SFT model above is the one to use.',
    recipes: ['moss-image'],
    files: [F.mossBaseInt8, F.qwen35_9bW4a8, F.flux2VaeSmall],
    license: 'Apache-2.0',
    url: 'https://huggingface.co/Comfy-Org/MOSS-Image'
  },
  {
    id: 'ideogram-4',
    name: 'Ideogram 4',
    description: 'Ideogram’s open 9.3B model (int8, any NVIDIA card) with its unconditional model, the Qwen3-VL 8B encoder (the one Qwen Image 2.1 uses — shared) and the Flux 2 VAE. About 29 GB, 19 GB with Qwen Image 2.1 installed.',
    recipes: ['ideogram4'],
    files: [F.ideogram4Int8, F.ideogram4UncondInt8, F.qwen3vl8b, F.flux2Vae],
    license: 'Ideogram 4 Non-Commercial License — personal and research use only',
    url: 'https://huggingface.co/Comfy-Org/Ideogram-4'
  },
  {
    id: 'ideogram-4-nvfp4',
    name: 'Ideogram 4 (nvfp4, RTX 50-series)',
    description: 'The 4-bit build for Blackwell cards (RTX 50-series): about 17.6 GB and much lighter on the GPU. Other cards: the int8 build.',
    recipes: ['ideogram4'],
    files: [F.ideogram4Nvfp4, F.ideogram4UncondNvfp4, F.qwen3vl8bNvfp4, F.flux2Vae],
    license: 'Ideogram 4 Non-Commercial License — personal and research use only',
    url: 'https://huggingface.co/Comfy-Org/Ideogram-4'
  },
  {
    id: 'minimax-h3-image',
    name: 'MiniMax H3 Image',
    description: 'MiniMax’s open 33B image model (int8, any NVIDIA card): pictures up to 16 MP in 6 steps and edits with up to 16 reference pictures. With H3’s Qwen3-VL 32B encoder (the one FastH3 uses — shared) and its image VAE: about 38 GB, 22 GB with FastH3 installed. Needs ComfyUI 0.45 or newer.',
    recipes: ['minimax-h3-image'],
    files: [F.h3ImageInt8, F.h3Te, F.h3ImageVae],
    license: 'MiniMax-H3-Image Community License — ask MiniMax first above 1M USD a year in revenue, or to host it for others',
    url: `https://huggingface.co/${H3_IMAGE}`
  },
  {
    id: 'minimax-h3-image-w4a8',
    name: 'MiniMax H3 Image (w4a8, lighter)',
    description: 'The 4-bit build: 12.5 GB instead of 21 — the one for 12–16 GB cards, a little less faithful.',
    recipes: ['minimax-h3-image'],
    files: [F.h3ImageW4a8, F.h3Te, F.h3ImageVae],
    license: 'MiniMax-H3-Image Community License — ask MiniMax first above 1M USD a year in revenue, or to host it for others',
    url: `https://huggingface.co/${H3_IMAGE}`
  },
  {
    id: 'minimax-h3-image-bf16',
    name: 'MiniMax H3 Image (bf16)',
    description: 'The full-precision weights, 40 GB — for 48 GB cards, or patience.',
    recipes: ['minimax-h3-image'],
    files: [F.h3ImageBf16, F.h3Te, F.h3ImageVae],
    license: 'MiniMax-H3-Image Community License — ask MiniMax first above 1M USD a year in revenue, or to host it for others',
    url: `https://huggingface.co/${H3_IMAGE}`
  },
  {
    id: 'krea-2-turbo',
    name: 'Krea 2 Turbo',
    description: 'Krea 2 Turbo (int8), the Qwen3-VL 4B encoder and the Qwen Image VAE.',
    recipes: ['krea2-t2i'],
    files: [F.krea2Turbo, F.qwen3vl4b, F.qwenImageVae],
    license: 'Krea 2 Community License',
    url: 'https://huggingface.co/Comfy-Org/Krea-2'
  },
  {
    id: 'qwen-image-2.1',
    name: 'Qwen Image 2.1',
    description: 'Qwen Image 2.1 (int8) for text-to-image and editing, with its encoder and VAE.',
    recipes: ['qwen21-t2i', 'qwen21-edit'],
    files: [F.qwen21, F.qwen3vl8b, F.qwen21Vae],
    license: 'Qwen Research License (non-commercial)',
    url: 'https://huggingface.co/Comfy-Org/Qwen-Image-2.1'
  },
  {
    id: 'qwen-image-2.1-turbo',
    name: 'Qwen Image 2.1 Turbo',
    description: 'Qwen Image 2.1 Turbo (int8): text-to-image and editing in 8 steps, with the Qwen Image 2.1 encoder and VAE. Pick it as the model of Qwen Image 2.1 or Qwen Image 2.1 Edit.',
    recipes: ['qwen21-t2i', 'qwen21-edit'],
    files: [F.qwen21Turbo, F.qwen3vl8b, F.qwen21Vae],
    license: 'Qwen Research License (non-commercial)',
    url: 'https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo'
  },
  {
    id: 'flux-2-klein-4b',
    name: 'Flux 2 Klein 4B',
    description: 'Flux 2 Klein 4B with the Qwen3 4B encoder and the Flux 2 VAE.',
    recipes: ['flux2-klein'],
    files: [F.klein4b, F.qwen3_4b, F.flux2Vae],
    license: 'Apache-2.0',
    url: 'https://huggingface.co/Comfy-Org/vae-text-encorder-for-flux-klein-4b'
  },
  {
    id: 'flux-1-kontext-dev',
    name: 'Flux.1 Kontext dev',
    description: 'Kontext dev (fp8), CLIP-L + T5-XXL encoders and the Flux VAE.',
    recipes: ['flux-kontext'],
    files: [F.kontext, F.clipL, F.t5xxlFp8, F.fluxAe],
    license: 'FLUX.1 [dev] Non-Commercial License',
    url: 'https://huggingface.co/Comfy-Org/flux1-kontext-dev_ComfyUI'
  },
  {
    id: 'anima-base',
    name: 'Anima',
    description: 'Anima base model with its Qwen3 0.6B encoder and the Qwen Image VAE.',
    recipes: ['anima-t2i'],
    files: [F.animaBase, F.qwen3_06b, { ...F.qwenImageVae }],
    license: 'CircleStone Labs Non-Commercial License',
    url: 'https://huggingface.co/circlestone-labs/Anima'
  },
  {
    id: 'anima-turbo-lora',
    name: 'Anima Turbo LoRA',
    description: 'Optional 8-step turbo LoRA for Anima (the “Turbo LoRA” switch).',
    recipes: [],
    files: [F.animaTurbo],
    url: 'https://huggingface.co/circlestone-labs/Anima-Official-LoRAs'
  },
  {
    id: 'minimax-h3-fast',
    name: 'FastH3 (MiniMax H3)',
    description: 'FastH3 8-step video model plus the H3 text encoder and video/audio VAEs.',
    recipes: ['h3-fast'],
    files: [F.fastH3, F.h3Te, F.h3VideoVae, F.h3AudioVae],
    license: 'MiniMax H3 Community License',
    url: 'https://huggingface.co/FastVideo/FastVideo-FastH3-Comfy'
  },
  {
    id: 'fasth3-omni',
    name: 'FastH3 Omni (MiniMax H3)',
    description: 'FastVideo’s 8-step reference-to-video H3 (int8): up to 9 pictures, 3 clips and 3 voices keep people, places and voices the same; with the H3 encoder and VAEs (shared with FastH3).',
    recipes: ['h3-reference'],
    files: [F.fastH3Omni, F.h3Te, F.h3VideoVae, F.h3AudioVae],
    license: 'MiniMax H3 Community License',
    url: 'https://huggingface.co/FastVideo/FastH3-Omni-Comfy'
  },
  {
    id: 'fasth3-omni-nvfp4',
    name: 'FastH3 Omni NVFP4 (Blackwell)',
    description: 'The same model in NVFP4 (13.8 GB) for RTX 50-series / Blackwell GPUs — faster there; other GPUs use the int8 one.',
    recipes: ['h3-reference'],
    files: [F.fastH3OmniNvfp4, F.h3Te, F.h3VideoVae, F.h3AudioVae],
    license: 'MiniMax H3 Community License',
    url: 'https://huggingface.co/FastVideo/FastH3-Omni-NVFP4-QAD-Comfy'
  },
  {
    id: 'minimax-h3-ref2va',
    name: 'MiniMax H3 Reference (ref2va)',
    description: 'MiniMax’s own reference-to-video model with its 4-step turbo LoRA (20 steps at Best), the H3 encoder and VAEs (shared with FastH3). Slower than FastH3 Omni.',
    recipes: ['h3-ref2va'],
    files: [F.h3Ref2va, F.h3Te, F.h3VideoVae, F.h3AudioVae, F.h3RefTurbo],
    license: 'MiniMax H3 Community License',
    url: `https://huggingface.co/${H3}`
  },
  {
    id: 'ltx-2.3-gguf',
    name: 'LTX-2.3 GGUF (12–16 GB GPUs)',
    description: 'Lightricks’ 22B video-with-sound model, distilled (8 + 3 steps), as unsloth’s Q4_K_M GGUF (14.2 GB), with Gemma 3 12B (fp4), its connectors, VAEs and the ×2 latent upscaler. No account needed. Installs ComfyUI-GGUF.',
    recipes: ['ltx2-video'],
    files: [F.ltx23Q4, F.gemma3Fp4, F.ltx23Connectors, F.ltx23VideoVae, F.ltx23AudioVae, F.ltx23Upscaler],
    extensions: GGUF_EXT,
    license: LTX_LICENSE,
    url: 'https://huggingface.co/unsloth/LTX-2.3-GGUF'
  },
  {
    id: 'ltx-2.3-gguf-small',
    name: 'LTX-2.3 GGUF, smaller (8–12 GB GPUs)',
    description: 'The same at Q3_K_M (10.6 GB) for smaller GPUs — a little less detail.',
    recipes: ['ltx2-video'],
    files: [F.ltx23Q3, F.gemma3Fp4, F.ltx23Connectors, F.ltx23VideoVae, F.ltx23AudioVae, F.ltx23Upscaler],
    extensions: GGUF_EXT,
    license: LTX_LICENSE,
    url: 'https://huggingface.co/unsloth/LTX-2.3-GGUF'
  },
  {
    id: 'ltx-2.5',
    name: 'LTX-2.5 (int8, 16 GB+)',
    description: 'Lightricks’ newest: 22B distilled in int8 (21.5 GB — fast on CUDA 13 kernels), Gemma 4 12B (int8), VAEs and the upscaler. Gated: accept its licence on Hugging Face and add your token (Connectors → Keys).',
    recipes: ['ltx2-video'],
    files: [F.ltx25Int8, F.ltx25TeInt8, F.ltx25VideoVae, F.ltx25AudioVae, F.ltx25Upscaler],
    license: LTX_LICENSE,
    url: 'https://huggingface.co/Lightricks/LTX-2.5'
  },
  {
    id: 'ltx-2.5-nvfp4',
    name: 'LTX-2.5 NVFP4 (RTX 50-series)',
    description: 'The same in NVFP4 (18.7 GB) for Blackwell GPUs. Gated like LTX-2.5.',
    recipes: ['ltx2-video'],
    files: [F.ltx25Nvfp4, F.ltx25TeInt8, F.ltx25VideoVae, F.ltx25AudioVae, F.ltx25Upscaler],
    license: LTX_LICENSE,
    url: 'https://huggingface.co/Lightricks/LTX-2.5'
  },
  {
    id: 'ltx-2.5-gguf',
    name: 'LTX-2.5 GGUF (no account)',
    description: 'LTX-2.5 distilled as unsloth’s UD-Q4_K_XL GGUF (14 GB) with its open copies of the parts: the text encoder is the bf16 one (26 GB, needs 32 GB of RAM or more). Installs ComfyUI-GGUF.',
    recipes: ['ltx2-video'],
    files: [F.ltx25Q4, F.ltx25TeBf16, F.ltx25ConvVae, F.ltx25AudioVae, F.ltx25Upscaler],
    extensions: GGUF_EXT,
    license: LTX_LICENSE,
    url: 'https://huggingface.co/unsloth/LTX-2.5-GGUF'
  },
  {
    id: 'ltx-video-2b',
    name: 'LTX-Video 2B distilled (fast, 8 GB GPUs)',
    description: 'Lightricks’ small LTX-Video 0.9.8 (2B, distilled to 8 steps): a few seconds of video in well under a minute, no sound. With the T5-XXL text encoder (fp8).',
    recipes: ['any-ltxv'],
    files: [F.ltxv2b, F.t5xxlFp8],
    license: 'LTX-Video Open Weights License',
    url: 'https://huggingface.co/Lightricks/LTX-Video'
  },
  {
    id: 'wan-2.2-5b',
    name: 'Wan 2.2 5B (text / picture to video, 8 GB+)',
    description: 'Alibaba’s Wan 2.2 TI2V 5B at 720p 24 fps (10 GB), its VAE and the UMT5 text encoder (fp8). Apache-2.0.',
    recipes: ['any-wan'],
    files: [F.wan22Ti2v5b, F.umt5Fp8, F.wan22Vae],
    license: 'Apache-2.0',
    url: 'https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged'
  },
  {
    id: 'wan-2.2-14b-i2v',
    name: 'Wan 2.2 14B picture to video (fast, 16 GB)',
    description: 'Wan 2.2’s 14B image to video (its high- and low-noise halves, fp8) with lightx2v’s 4-step LoRAs, the UMT5 encoder and Wan 2.1’s VAE. First and last pictures too.',
    recipes: ['any-wan'],
    files: [F.wan22I2vHigh, F.wan22I2vLow, F.wan22I2vFastHigh, F.wan22I2vFastLow, F.umt5Fp8, F.wan21Vae],
    license: 'Apache-2.0',
    url: 'https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged'
  },
  {
    id: 'wan-2.2-14b-t2v',
    name: 'Wan 2.2 14B text to video (fast, 16 GB)',
    description: 'Wan 2.2’s 14B text to video (both halves, fp8) with lightx2v’s 4-step LoRAs, the UMT5 encoder and Wan 2.1’s VAE.',
    recipes: ['any-wan'],
    files: [F.wan22T2vHigh, F.wan22T2vLow, F.wan22T2vFastHigh, F.wan22T2vFastLow, F.umt5Fp8, F.wan21Vae],
    license: 'Apache-2.0',
    url: 'https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged'
  },
  {
    id: 'ditto',
    name: 'Ditto — edit a clip with words',
    description: 'Edit any clip by saying what to change (restyle it, change the scene, swap or remove things, make it real): Ditto’s four LoRAs on Wan 2.1 VACE 14B (GGUF Q5_K_M — fits a 16 GB card), the CausVid speed LoRA, the UMT5 encoder and Wan 2.1’s VAE. About 21 GB.',
    recipes: ['ditto-edit'],
    files: [F.vace14bQ5, F.dittoLocal, F.dittoStyle, F.dittoGlobal, F.dittoReal, F.causvid14b, F.umt5Fp8, F.wan21Vae],
    extensions: GGUF_EXT,
    license: 'CC BY-NC-SA 4.0 (Ditto — research and personal use only) · Apache-2.0 (Wan 2.1)',
    url: 'https://github.com/EzioBy/Ditto'
  },
  {
    id: 'ditto-q8',
    name: 'Ditto (Q8, best quality)',
    description: 'The same with VACE 14B at Q8_0 (18.7 GB): a little more faithful; on a 16 GB card part of it streams from RAM each step, so slower.',
    recipes: ['ditto-edit'],
    files: [F.vace14bQ8, F.dittoLocal, F.dittoStyle, F.dittoGlobal, F.dittoReal, F.causvid14b, F.umt5Fp8, F.wan21Vae],
    extensions: GGUF_EXT,
    license: 'CC BY-NC-SA 4.0 (Ditto — research and personal use only) · Apache-2.0 (Wan 2.1)',
    url: 'https://github.com/EzioBy/Ditto'
  },
  {
    id: 'ditto-fp16',
    name: 'Ditto (fp16, 24 GB+ cards)',
    description: 'The same with Comfy-Org’s full-precision VACE 14B (34.7 GB) — no GGUF extension, for cards with 24 GB or more.',
    recipes: ['ditto-edit'],
    files: [F.vace14bFp16, F.dittoLocal, F.dittoStyle, F.dittoGlobal, F.dittoReal, F.causvid14b, F.umt5Fp8, F.wan21Vae],
    license: 'CC BY-NC-SA 4.0 (Ditto — research and personal use only) · Apache-2.0 (Wan 2.1)',
    url: 'https://github.com/EzioBy/Ditto'
  },
  {
    id: 'hunyuan-video-1.5',
    name: 'HunyuanVideo 1.5 (480p, fast)',
    description: 'Tencent’s 8.3B HunyuanVideo 1.5: picture to video step-distilled (8 steps) and text to video with lightx2v’s 4-step LoRA, both fp8, with Qwen 2.5 VL 7B (fp8), ByT5, SigLIP and its VAE.',
    recipes: ['hunyuan-video-15'],
    files: [F.hy15I2v, F.hy15T2v, F.hy15Fast, F.qwen25vlFp8, F.byt5, F.hy15Vae, F.sigclip],
    license: 'Tencent Hunyuan Community License',
    url: 'https://huggingface.co/Comfy-Org/HunyuanVideo_1.5_repackaged'
  },
  {
    id: 'kandinsky-5-lite',
    name: 'Kandinsky 5 Lite (2B)',
    description: 'Kandinsky 5 Lite text to video and picture to video (4.6 GB each), Qwen 2.5 VL 7B (fp8), CLIP-L and HunyuanVideo’s VAE. MIT.',
    recipes: ['kandinsky5-video'],
    files: [F.k5T2v, F.k5I2v, F.qwen25vlFp8, F.clipL, F.hyVae],
    license: 'MIT',
    url: 'https://huggingface.co/kandinskylab/Kandinsky-5.0-T2V-Lite-sft-5s'
  },
  {
    id: 'trellis-2',
    name: 'TRELLIS.2 (image to 3D)',
    description: 'Microsoft’s 4B image-to-3D model for the 3D studio (int8), with its shape and texture VAEs, the DINOv3 image encoder and the BiRefNet background remover. About 8.9 GB; runs on 12 GB+ GPUs, best on 16 GB+.',
    recipes: ['trellis2-3d'],
    files: [F.trellis2Int8, F.trellis2ShapeVae, F.trellis2TextureVae, F.dinoV3Naf, F.birefnet],
    license: 'MIT',
    url: 'https://huggingface.co/microsoft/TRELLIS.2-4B'
  },
  {
    id: 'trellis-2-bf16',
    name: 'TRELLIS.2 (bf16)',
    description: 'The full-precision TRELLIS.2 weights — a little more faithful, about 5 GB more on disk and in memory.',
    recipes: ['trellis2-3d'],
    files: [F.trellis2Bf16, F.trellis2ShapeVae, F.trellis2TextureVae, F.dinoV3Naf, F.birefnet],
    license: 'MIT',
    url: 'https://huggingface.co/microsoft/TRELLIS.2-4B'
  },
  {
    id: 'pixal3d',
    name: 'Pixal3D (image to 3D)',
    description: 'TencentARC’s pixel-aligned image-to-3D model for the 3D studio (int8), with the TRELLIS.2 VAEs, DINOv3 + NAF, MoGe 2 (it estimates the picture’s camera) and BiRefNet. About 9.9 GB; 12 GB+ GPUs, best on 16 GB+.',
    recipes: ['pixal3d-3d'],
    files: [F.pixal3dInt8, F.trellis2ShapeVae, F.trellis2TextureVae, F.dinoV3Naf, F.moge2, F.birefnet],
    license: 'MIT',
    url: 'https://huggingface.co/TencentARC/Pixal3D'
  },
  {
    id: 'pixal3d-bf16',
    name: 'Pixal3D (bf16)',
    description: 'The full-precision Pixal3D weights — a little more faithful, about 5.4 GB more.',
    recipes: ['pixal3d-3d'],
    files: [F.pixal3dBf16, F.trellis2ShapeVae, F.trellis2TextureVae, F.dinoV3Naf, F.moge2, F.birefnet],
    license: 'MIT',
    url: 'https://huggingface.co/TencentARC/Pixal3D'
  },
  {
    id: 'pixal3d-multiview',
    name: 'Pixal3D multi-view (views to 3D)',
    description: 'Pixal3D trained on up to four views of one subject (front, left, back, right — a character’s sheet, a turnaround) for the 3D studio (int8), with the TRELLIS.2 VAEs, DINOv3 + NAF, MoGe 2 and BiRefNet. About 9.9 GB (5.6 GB when Pixal3D is already installed); 12 GB+ GPUs, best on 16 GB+.',
    recipes: ['pixal3d-mv-3d'],
    files: [F.pixal3dMvInt8, F.trellis2ShapeVae, F.trellis2TextureVae, F.dinoV3Naf, F.moge2, F.birefnet],
    license: 'MIT',
    url: 'https://huggingface.co/TencentARC/Pixal3D'
  },
  {
    id: 'pixal3d-multiview-bf16',
    name: 'Pixal3D multi-view (bf16)',
    description: 'The full-precision multi-view weights — a little more faithful, about 5.4 GB more.',
    recipes: ['pixal3d-mv-3d'],
    files: [F.pixal3dMvBf16, F.trellis2ShapeVae, F.trellis2TextureVae, F.dinoV3Naf, F.moge2, F.birefnet],
    license: 'MIT',
    url: 'https://huggingface.co/TencentARC/Pixal3D'
  },
  {
    id: 'idol',
    name: 'Idol (image to 3D splat)',
    description: 'Speridlabs’ image-to-3D model for the 3D studio: a photoreal 3D Gaussian splat from one picture in under a minute, with the DINOv3 ViT-H+ image encoder, the Flux 2 VAE and BiRefNet. About 5.1 GB; about 5 GB of GPU memory. ComfyUI’s TripoSplat nodes and Stitch’s own node run it — nothing to install in ComfyUI.',
    recipes: ['idol-3d'],
    files: [F.idolDenoiser, F.idolDecoder, F.idolDecoderGs, F.dinoV3H, F.flux2Vae, F.birefnet],
    license: 'Apache-2.0 (Idol, Flux 2 VAE) · DINOv3 License (image encoder) · MIT (BiRefNet)',
    url: 'https://huggingface.co/speridlabs/idol'
  },
  {
    id: 'hy-motion-1',
    name: 'HY-Motion 1.0 (text to motion)',
    description: 'Tencent’s 1B text-to-motion model for the 3D studio’s Animate step, with its text encoders (Qwen3-8B 4-bit, CLIP-L) and the ComfyUI node (installed with ComfyUI Manager). About 12 GB; needs ~12 GB of GPU memory. Not licensed for use in the EU, UK or South Korea.',
    recipes: ['hy-motion'],
    files: [F.hyMotion, F.hyMotionConfig, F.qwen3_8bBnb, ...QWEN3_8B_SIDE, F.clipL14, ...CLIP_L14_SIDE],
    extensions: HY_MOTION_EXT,
    license: 'Tencent Hunyuan Community (HY-Motion) · Apache-2.0 (Qwen3) · MIT (CLIP)',
    url: 'https://huggingface.co/tencent/HY-Motion-1.0'
  },
  {
    id: 'hy-motion-1-lite',
    name: 'HY-Motion 1.0 Lite (text to motion)',
    description: 'The 0.46B HY-Motion — lighter on the GPU — with the same text encoders and ComfyUI node. About 9.7 GB.',
    recipes: ['hy-motion'],
    files: [F.hyMotionLite, F.hyMotionLiteConfig, F.qwen3_8bBnb, ...QWEN3_8B_SIDE, F.clipL14, ...CLIP_L14_SIDE],
    extensions: HY_MOTION_EXT,
    license: 'Tencent Hunyuan Community (HY-Motion) · Apache-2.0 (Qwen3) · MIT (CLIP)',
    url: 'https://huggingface.co/tencent/HY-Motion-1.0'
  },
  {
    id: 'msflow',
    name: 'MSFlow (text to motion)',
    description: 'LY Corporation’s MotionSpaceFlow for the 3D studio’s Animate step: quick, light human motion (2–9.8 s) from a description, with its DistilBERT text encoder. About 820 MB; runs in about 1 GB of GPU memory. Stitch’s own ComfyUI node runs it — nothing to install in ComfyUI. Trained on HumanML3D: follow its license too.',
    recipes: ['msflow-motion'],
    files: [F.msflowCkpt, F.msflowConfig, F.msflowLicense, F.distilbert, F.distilbertConfig, F.distilbertTokenizer, F.distilbertTokenizerConfig, F.distilbertVocab],
    license: 'Apache-2.0 (MSFlow weights, DistilBERT) · CC0 (MSFlow code) · HumanML3D’s terms (training data)',
    url: 'https://huggingface.co/ly-corporation/MSFlow'
  },
  {
    id: 'illustrious-xl-2',
    name: 'Illustrious XL 2.0',
    description: 'A general SDXL-based anime/illustration checkpoint to start the SDXL recipe with.',
    recipes: ['sdxl-checkpoint'],
    files: [F.illustrious2],
    license: 'CreativeML Open RAIL-M',
    url: 'https://huggingface.co/OnomaAIResearch/Illustrious-XL-v2.0'
  }
]

// Dev builds only: extra entries for download tests (STITCH_TEST_CATALOG=<json file of CatalogEntry[]>).
if (!app.isPackaged && process.env.STITCH_TEST_CATALOG) {
  try {
    CATALOG.push(...(JSON.parse(readFileSync(process.env.STITCH_TEST_CATALOG, 'utf8')) as CatalogEntry[]))
  } catch (err) {
    console.warn('[models] test catalog', err)
  }
}

export function catalogEntry(id: string): CatalogEntry | undefined {
  return CATALOG.find((e) => e.id === id)
}

/** Catalog entry that ships a given file (folder + name). */
export function catalogIdFor(folder: string, name: string): string | undefined {
  const n = name.toLowerCase()
  return CATALOG.find((e) => e.files.some((x) => x.folder === folder && x.name.toLowerCase() === n))?.id
}

// ─── Plans ───────────────────────────────────────────────────────────────────

const fileName = (name: string): string => name.split('/').pop() ?? name

function satisfies(req: Requirement, name: string, folder = req.folder): boolean {
  // a whole model of the recipe's family: read from the file when the library has it, else by its name (catalog files)
  if (req.arch) return req.arch.includes(fileArch(folder, name)?.arch ?? archFromName(fileName(name)))
  return req.name ? name === req.name || name.endsWith('/' + req.name) : !!req.match?.test(name)
}

/** The folders a requirement's file can be in, and the name ComfyUI lists a downloaded file under (GGUF: ComfyUI-GGUF's own list). */
const reqFolders = (req: Requirement): string[] => req.folders ?? [req.folder]
const listedUnder = (folder: string, name: string): string => (/\.gguf$/i.test(name) && folder === 'diffusion_models' ? 'unet_gguf' : folder)

/** Files per folder on disk (every Stitch root) and as ComfyUI lists them. */
function inventory(): { comfy: Record<string, string[]>; disk: (folder: string) => string[] } {
  const comfy = knownModels()
  const cache = new Map<string, string[]>()
  const disk = (folder: string): string[] => {
    if (!cache.has(folder)) cache.set(folder, scanModelsDir(folder))
    return cache.get(folder)!
  }
  return { comfy, disk }
}

/** Plan for a catalog entry on its own (Model manager → Catalog). */
function entryPlan(entryId: string): InstallPlan {
  const entry = catalogEntry(entryId)
  if (!entry) throw new Error(`Unknown catalog entry ${entryId}`)
  const { comfy, disk } = inventory()
  const files: InstallPlanFile[] = entry.files.map((x) => {
    const n = fileName(x.name).toLowerCase()
    const inComfy = (comfy[x.folder] ?? []).some((m) => fileName(m).toLowerCase() === n)
    const onDisk = disk(x.folder).some((m) => fileName(m).toLowerCase() === n)
    let dest: string | undefined
    try {
      dest = catalogDest(x)
    } catch {
      dest = undefined
    }
    const dl = dest ? downloadFor(dest) : undefined
    const status: InstallPlanFile['status'] = inComfy ? 'installed' : onDisk ? 'hidden' : dl ? (dl.status === 'queued' ? 'queued' : 'downloading') : 'missing'
    return { ...x, label: '', status, dest, downloadId: dl?.id }
  })
  return {
    recipeId: '',
    entryId,
    alternatives: [{ id: entry.id, name: entry.name, description: entry.description, bytes: entry.files.reduce((n, x) => n + x.size, 0) }],
    files,
    bytes: files.filter((x) => x.status === 'missing').reduce((n, x) => n + x.size, 0),
    unknown: [],
    // its ComfyUI extensions (ComfyUI-GGUF for a GGUF build) come with it
    ...(entry.extensions?.length ? { extensions: entry.extensions.map((x) => ({ ...x, status: x.classes.some((c) => (comfy.__nodes ?? []).includes(c)) ? ('installed' as const) : ('missing' as const) })) } : {}),
    gated: files.some((x) => x.gated && x.status === 'missing'),
    hasHfToken: !!hfToken(),
    home: modelsHome()
  }
}

/** What a recipe (or, with an empty recipe id, a catalog entry) still needs. */
export function installPlan(recipeId: string, entryId?: string): InstallPlan {
  if (!recipeId && entryId) return entryPlan(entryId)
  const recipe = recipeById(recipeId)
  if (!recipe) throw new Error(`Unknown recipe ${recipeId}`)
  const entries = CATALOG.filter((e) => e.recipes.includes(recipeId))
  const entry = (entryId ? entries.find((e) => e.id === entryId) : undefined) ?? entries[0]
  const { comfy, disk } = inventory()
  const home = modelsHome()
  const files: InstallPlanFile[] = []
  const unknown: string[] = []
  const seen = new Set<string>()
  const extensions: NonNullable<InstallPlan['extensions']> = []
  for (const req of recipe.requires) {
    if (req.optional) continue
    // Nodes from a ComfyUI extension: installed when a ComfyUI lists one of its classes.
    if (req.folder === '__nodes') {
      const have = (comfy.__nodes ?? []).some((c) => req.match!.test(c)) || (!!req.or && (comfy[req.or.folder] ?? []).some((c) => req.or!.match.test(c)))
      const ext = entry?.extensions?.find((x) => x.classes.some((c) => req.match!.test(c)))
      if (ext) extensions.push({ ...ext, status: have ? 'installed' : 'missing' })
      else if (!have) unknown.push(req.label)
      continue
    }
    const folders = reqFolders(req)
    const src = entry?.files.find((x) => (folders.includes(x.folder) && satisfies(req, x.name, x.folder)) || (!!req.or && x.folder === req.or.folder && req.or.match.test(x.name)))
    // a family model: the entry's own file when it names one (choosing the GGUF build downloads the GGUF, even with another
    // build of the family installed), else any file of the family
    const ownFile = req.arch && src ? (comfy[listedUnder(src.folder, src.name)] ?? []).find((n) => fileName(n).toLowerCase() === fileName(src.name).toLowerCase()) : undefined
    const have = req.arch
      ? src
        ? ownFile
        : folders.flatMap((f) => (comfy[f] ?? []).filter((n) => satisfies(req, n, f)))[0]
      : ((comfy[req.folder] ?? []).find((n) => satisfies(req, n)) ?? (req.or ? (comfy[req.or.folder] ?? []).find((n) => req.or!.match.test(n)) : undefined))
    if (have) {
      const key = `${req.folder}|${have}`
      if (seen.has(key)) continue
      seen.add(key)
      files.push({ ...(src ?? { folder: req.folder, repo: '', path: '', size: 0 }), name: have, label: req.label, status: 'installed' })
      continue
    }
    if (!src) {
      unknown.push(req.label)
      continue
    }
    const key = `${src.folder}|${src.name}`
    if (seen.has(key)) continue
    seen.add(key)
    const onDisk = src.folder === req.folder && !req.arch ? disk(req.folder).find((n) => satisfies(req, n)) : disk(src.folder).find((n) => fileName(n).toLowerCase() === fileName(src.name).toLowerCase())
    if (onDisk) {
      files.push({ ...src, name: onDisk, label: req.label, status: 'hidden' })
      continue
    }
    let dest: string | undefined
    try {
      dest = catalogDest(src)
    } catch {
      dest = undefined
    }
    const dl = dest ? downloadFor(dest) : undefined
    files.push({ ...src, label: req.label, status: dl ? (dl.status === 'queued' ? 'queued' : 'downloading') : 'missing', dest, downloadId: dl?.id })
  }
  // Extra files an entry ships beyond the requirements (e.g. H3's turbo LoRA).
  for (const x of entry?.files ?? []) {
    const key = `${x.folder}|${x.name}`
    if (seen.has(key) || files.some((p) => p.folder === x.folder && p.name === x.name)) continue
    if (recipe.requires.some((r) => !r.optional && ((reqFolders(r).includes(x.folder) && satisfies(r, x.name, x.folder)) || (!!r.or && r.or.folder === x.folder && r.or.match.test(x.name))))) continue
    seen.add(key)
    // A file in a subfolder (LatentSync-1.6/vae/config.json) is that file there, not any config.json.
    const same = (n: string): boolean => (x.name.includes('/') ? n.replace(/\\/g, '/').toLowerCase().endsWith(x.name.toLowerCase()) : fileName(n) === fileName(x.name))
    const present = (comfy[x.folder] ?? []).some(same) || disk(x.folder).some(same)
    let dest: string | undefined
    try {
      dest = catalogDest(x)
    } catch {
      dest = undefined
    }
    const dl = dest ? downloadFor(dest) : undefined
    files.push({ ...x, label: x.role ?? 'Recommended extra', status: present ? 'installed' : dl ? (dl.status === 'queued' ? 'queued' : 'downloading') : 'missing', dest, downloadId: dl?.id })
  }
  // an entry's extensions no requirement names (ComfyUI-GGUF for a GGUF build): installed with it
  for (const x of entry?.extensions ?? []) if (!extensions.some((e) => e.id === x.id)) extensions.push({ ...x, status: x.classes.some((c) => (comfy.__nodes ?? []).includes(c)) ? 'installed' : 'missing' })
  const bytes = files.filter((x) => x.status === 'missing').reduce((n, x) => n + x.size, 0)
  const alternatives = entries.map((e) => ({
    id: e.id,
    name: e.name,
    description: e.description,
    bytes: e.files.reduce((n, x) => n + x.size, 0)
  }))
  return { recipeId, entryId: entry?.id, files, bytes, unknown, ...(extensions.length ? { extensions } : {}), gated: files.some((x) => x.gated && x.status === 'missing'), hasHfToken: !!hfToken(), home, alternatives }
}

// ─── Installs ────────────────────────────────────────────────────────────────

/** Resolve (and remember) the base folder an install goes to. */
function installBase(dest: string | undefined): string | undefined {
  if (!dest?.trim()) return undefined
  const base = normalizeBase(dest)
  if (!knownBase(base)) {
    const extras = getSettings().extraModelDirs ?? []
    if (!extras.some((d) => d.toLowerCase() === base.toLowerCase())) updateSettings({ extraModelDirs: [...extras, base] })
  }
  return base
}

export function install(req: InstallRequest, onDone: () => void): DownloadState[] {
  const base = installBase(req.dest)
  let targets: { file: CatalogFile; label: string }[] = []
  let group: string
  if (req.recipeId) {
    const plan = installPlan(req.recipeId, req.entryId)
    if (plan.unknown.length && !plan.files.some((x) => x.status === 'missing')) {
      throw new Error(`Stitch has no download source for: ${plan.unknown.join(', ')}. Get these from Civitai or the model's page.`)
    }
    targets = plan.files.filter((x) => x.status === 'missing').map((x) => ({ file: x, label: x.name }))
    group = `recipe:${req.recipeId}`
  } else if (req.entryId) {
    targets = entryPlan(req.entryId)
      .files.filter((x) => x.status === 'missing')
      .map((x) => ({ file: x, label: x.name }))
    group = `entry:${req.entryId}`
  } else throw new Error('Nothing to install.')
  if (!targets.length) return []
  const out: DownloadState[] = []
  for (const t of targets) {
    try {
      out.push(startHfDownload(t.file, { base, group, label: fileName(t.label) }, onDone))
    } catch (err) {
      // Already there / already queued: skip, the rest still downloads.
      console.warn('[models] skip', t.file.name, err instanceof Error ? err.message : err)
    }
  }
  return out
}
