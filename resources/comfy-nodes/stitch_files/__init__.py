# Stitch — small file helpers for recipes that drive other extensions' nodes.
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# StitchFilePath: an uploaded input (e.g. "stitch/character.glb") as an absolute path, for nodes that take a file path
#   string — wherever this ComfyUI keeps its input folder (Stitch-run ComfyUIs have their own folders).
# StitchKeep3D: 3D files another node wrote into the output folder (a path string, one per line, relative to the output
#   folder or absolute inside it) reported like ComfyUI's own Save 3D nodes do — so Stitch's queue collects them.
#   Notes that other node left next to each file (".txt") go.

import os
import shutil

import folder_paths


class StitchFilePath:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"file": ("STRING", {"default": ""})}}

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("path",)
    FUNCTION = "resolve"
    CATEGORY = "Stitch"

    def resolve(self, file):
        name = (file or "").strip().replace("\\", "/")
        if not name:
            raise ValueError("No file given")
        path = folder_paths.get_annotated_filepath(name)
        if not os.path.isfile(path):
            raise FileNotFoundError(f"Input file not found: {name}")
        return (path,)


class StitchKeep3D:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"paths": ("STRING", {"forceInput": True}), "subfolder": ("STRING", {"default": "stitch/3d"})}}

    RETURN_TYPES = ()
    FUNCTION = "keep"
    OUTPUT_NODE = True
    CATEGORY = "Stitch"

    def keep(self, paths, subfolder):
        out_root = os.path.abspath(folder_paths.get_output_directory())
        dest_dir = os.path.join(out_root, subfolder.strip("/\\") or "stitch/3d")
        os.makedirs(dest_dir, exist_ok=True)
        results = []
        for line in str(paths or "").splitlines():
            line = line.strip()
            if not line or not line.lower().endswith((".glb", ".gltf", ".fbx", ".obj")):
                continue
            src = os.path.abspath(line if os.path.isabs(line) else os.path.join(out_root, line))
            if not src.startswith(out_root + os.sep) or not os.path.isfile(src):
                continue
            dest = os.path.join(dest_dir, os.path.basename(src))
            if os.path.abspath(dest) != src:
                shutil.move(src, dest)
            note = os.path.splitext(src)[0] + ".txt"
            if os.path.isfile(note):
                os.remove(note)
            results.append({"filename": os.path.basename(dest), "subfolder": os.path.relpath(dest_dir, out_root).replace("\\", "/"), "type": "output"})
        if not results:
            raise RuntimeError(f"No 3D file was made ({str(paths)[:200]})")
        return {"ui": {"3d": results}}


NODE_CLASS_MAPPINGS = {"StitchFilePath": StitchFilePath, "StitchKeep3D": StitchKeep3D}
NODE_DISPLAY_NAME_MAPPINGS = {"StitchFilePath": "Input File Path (Stitch)", "StitchKeep3D": "Keep 3D Files (Stitch)"}
