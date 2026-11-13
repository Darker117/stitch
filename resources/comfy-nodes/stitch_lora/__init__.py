# Stitch — LoRAs saved without the "diffusion_model." prefix.
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# StitchLoraBare: loads a LoRA whose keys name the model's own modules bare ("vace_blocks.0.self_attn.q.lora_A.default
#   .weight" — what DiffSynth-Studio / PEFT save, e.g. Ditto's video-editing LoRAs for Wan 2.1 VACE 14B). ComfyUI's own
#   LoRA loader maps bare keys for some families but not Wan, so those LoRAs loaded nothing ("lora key not loaded").
#   Keys whose first part is a module of the diffusion model get the prefix; the rest are left as they are, so ordinary
#   LoRAs load here exactly as with Load LoRA (model only).

import logging

import comfy.sd
import comfy.utils
import folder_paths

KNOWN_PREFIXES = ("diffusion_model.", "lora_unet_", "lycoris_", "transformer.", "unet.", "model.")


def _prefixed(lora, diffusion_model):
    out = {}
    moved = 0
    for k, v in lora.items():
        head = k.split(".", 1)[0]
        if not k.startswith(KNOWN_PREFIXES) and hasattr(diffusion_model, head):
            out["diffusion_model." + k] = v
            moved += 1
        else:
            out[k] = v
    return out, moved


class StitchLoraBare:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "lora_name": (folder_paths.get_filename_list("loras"),),
                "strength_model": ("FLOAT", {"default": 1.0, "min": -100.0, "max": 100.0, "step": 0.01}),
            }
        }

    RETURN_TYPES = ("MODEL",)
    FUNCTION = "load"
    CATEGORY = "Stitch"
    DESCRIPTION = "Load LoRA (model only) that also takes LoRAs saved with bare module names (DiffSynth / PEFT), e.g. Ditto's."

    def load(self, model, lora_name, strength_model):
        if strength_model == 0:
            return (model,)
        path = folder_paths.get_full_path_or_raise("loras", lora_name)
        lora = comfy.utils.load_torch_file(path, safe_load=True)
        lora, moved = _prefixed(lora, model.model.diffusion_model)
        if moved:
            logging.info(f"[stitch] {lora_name}: {moved} keys named with diffusion_model.")
        model_lora, _ = comfy.sd.load_lora_for_models(model, None, lora, strength_model, 0)
        return (model_lora,)


NODE_CLASS_MAPPINGS = {"StitchLoraBare": StitchLoraBare}
NODE_DISPLAY_NAME_MAPPINGS = {"StitchLoraBare": "Load LoRA, bare keys (Stitch)"}
