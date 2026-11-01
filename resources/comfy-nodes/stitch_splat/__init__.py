# Stitch — Gaussian splats for the 3D studio (Idol, and splats people import).
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# Idol (Speridlabs, Apache-2.0) is TripoSplat's network with its own weights, so ComfyUI's native TripoSplat nodes run it:
# its denoiser loads as it is (same keys and shapes; the positions it stores are the Sobol sequence ComfyUI makes itself).
# What they can't read is how it ships its decoder, as two files.
#
# StitchIdolModel: the denoiser at 16-bit, as Speridlabs runs it. Its file is 32-bit and ComfyUI keeps it so, or, under
#   dynamic VRAM, converts every layer again on every step: 3.6 s a step on an RTX 4080, against 0.85 s converted once here.
# StitchIdolDecoder: <models>/Idol/decoder.safetensors + decoder_gs.safetensors as the one VAE "TripoSplat Decode" takes
#   (ComfyUI knows it by its `octree.` and `gs.` keys).
# StitchSaveSplat: a SPLAT saved as a standard 3DGS .ply and reported like ComfyUI's own Save 3D nodes do, so Stitch's
#   queue collects it. ComfyUI's Save Splat is a viewport widget that needs its frontend's state.
# StitchLoadSplat: a splat file Stitch uploaded (.ply, .splat, .ksplat, .spz) as a SPLAT, for "Extract Mesh from Splat".

import os

import torch

import comfy.sd
import comfy.utils
import folder_paths

if "idol" not in folder_paths.folder_names_and_paths:
    folder_paths.add_model_folder_path("idol", os.path.join(folder_paths.models_dir, "Idol"))


def _half(path, prefix=""):
    """A safetensors file's weights at 16-bit (`pos_pe`: the denoiser's stored positions, which ComfyUI makes itself)."""
    return {prefix + k: v.half() if v.is_floating_point() else v for k, v in comfy.utils.load_torch_file(path).items() if k != "pos_pe"}


def _decoder_files():
    for root in folder_paths.get_folder_paths("idol"):
        octree, gs = os.path.join(root, "decoder.safetensors"), os.path.join(root, "decoder_gs.safetensors")
        if os.path.isfile(octree) and os.path.isfile(gs):
            return octree, gs
    raise FileNotFoundError("Idol's decoder isn't installed (Idol/decoder.safetensors, Idol/decoder_gs.safetensors) — install Idol from Stitch's 3D models window.")


class StitchIdolModel:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"unet_name": (folder_paths.get_filename_list("diffusion_models"),)}}

    RETURN_TYPES = ("MODEL",)
    RETURN_NAMES = ("model",)
    FUNCTION = "load"
    CATEGORY = "Stitch"

    def load(self, unet_name):
        path = folder_paths.get_full_path_or_raise("diffusion_models", unet_name)
        return (comfy.sd.load_diffusion_model_state_dict(_half(path), model_options={"dtype": torch.float16}, disable_dynamic=True),)


class StitchIdolDecoder:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {}}

    RETURN_TYPES = ("VAE",)
    RETURN_NAMES = ("vae",)
    FUNCTION = "load"
    CATEGORY = "Stitch"

    def load(self):
        octree, gs = _decoder_files()
        vae = comfy.sd.VAE(sd={**_half(octree, "octree."), **_half(gs, "gs.")})
        vae.throw_exception_if_invalid()
        return (vae,)


class StitchSaveSplat:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"splat": ("SPLAT",), "filename_prefix": ("STRING", {"default": "stitch/3d/splat"})}}

    RETURN_TYPES = ()
    FUNCTION = "save"
    OUTPUT_NODE = True
    CATEGORY = "Stitch"

    def save(self, splat, filename_prefix):
        from comfy_extras.nodes_gaussian_splat import SplatToFile3D

        out_dir, name, counter, subfolder, _ = folder_paths.get_save_image_path(filename_prefix, folder_paths.get_output_directory())
        file = f"{name}_{counter:05}_.ply"
        SplatToFile3D.execute(splat, "ply").result[0].save_to(os.path.join(out_dir, file))
        return {"ui": {"3d": [{"filename": file, "subfolder": subfolder, "type": "output"}]}}


class StitchLoadSplat:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"file": ("STRING", {"default": ""})}}

    RETURN_TYPES = ("SPLAT",)
    RETURN_NAMES = ("splat",)
    FUNCTION = "load"
    CATEGORY = "Stitch"

    def load(self, file):
        from comfy_api.latest import Types
        from comfy_extras.nodes_gaussian_splat import File3DToSplat

        name = (file or "").strip().replace("\\", "/")
        if not name:
            raise ValueError("No splat file given")
        path = folder_paths.get_annotated_filepath(name)
        if not os.path.isfile(path):
            raise FileNotFoundError(f"Splat file not found: {name}")
        return (File3DToSplat.execute(Types.File3D(path, os.path.splitext(path)[1].lstrip(".").lower())).result[0],)


NODE_CLASS_MAPPINGS = {"StitchIdolModel": StitchIdolModel, "StitchIdolDecoder": StitchIdolDecoder, "StitchSaveSplat": StitchSaveSplat, "StitchLoadSplat": StitchLoadSplat}
NODE_DISPLAY_NAME_MAPPINGS = {"StitchIdolModel": "Idol Model (Stitch)", "StitchIdolDecoder": "Idol Decoder (Stitch)", "StitchSaveSplat": "Save Splat as PLY (Stitch)", "StitchLoadSplat": "Load Splat File (Stitch)"}
