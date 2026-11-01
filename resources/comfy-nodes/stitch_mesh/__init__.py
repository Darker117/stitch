# Stitch — clean up a finished 3D model (the 3D studio's "Rebuild the mesh").
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# StitchLoadMesh: a model file Stitch uploaded (e.g. "stitch/helmet.glb") as a MESH, parsed by ComfyUI's own
#   Get 3D Components — textures and UVs included — for the mesh nodes (fill holes, remesh, decimate, unwrap, bake).
# StitchBakeFromMesh: the colours of the original, textured model baked onto a rebuilt one's new UV layout — every
#   texel of the new atlas takes the colour (and metallic / roughness) of the closest point on the original's surface.
#   ComfyUI's own bakers do normal and ambient-occlusion maps from a high-poly mesh, not its colours; this reuses their
#   UV rasteriser, closest-point BVH and gutter fill (ComfyUI 0.41+).
# StitchPlainMesh + StitchSaveUnlit: for a splat's mesh (the "Make a mesh" recipe), whose baked colours hold their lighting.

import copy
import json
import os
import struct

import numpy as np
import torch

import comfy.model_management as mm
import folder_paths

QUERY_CHUNK = 1 << 18  # texels per closest-point pass (its stack is 64 ints a query)


class StitchLoadMesh:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"file": ("STRING", {"default": ""})}}

    RETURN_TYPES = ("MESH",)
    RETURN_NAMES = ("mesh",)
    FUNCTION = "load"
    CATEGORY = "Stitch"

    def load(self, file):
        from comfy_api.latest import Types
        from comfy_extras.nodes_mesh_io import Get3DComponents

        name = (file or "").strip().replace("\\", "/")
        if not name:
            raise ValueError("No model file given")
        path = folder_paths.get_annotated_filepath(name)
        if not os.path.isfile(path):
            raise FileNotFoundError(f"Model file not found: {name}")
        ext = os.path.splitext(path)[1].lstrip(".").lower()
        out = Get3DComponents.execute(Types.File3D(path, ext))
        return (out.result[0],)


def _sample(img_bhwc, uv):
    """Bilinear samples of an image (B,H,W,C in [0,1]) at UVs [K,2] (glTF: v down, wrapping) → [K,C]."""
    tex = img_bhwc[0].to(uv.device).float().permute(2, 0, 1)[None]  # 1,C,H,W
    uvw = torch.remainder(uv, 1.0)
    grid = (uvw * 2.0 - 1.0)[None, None]  # 1,1,K,2 (x = u, y = v; -1 = the top row)
    return torch.nn.functional.grid_sample(tex, grid, mode="bilinear", padding_mode="border", align_corners=False)[0, :, 0].T


def _to_srgb(c):
    return torch.where(c <= 0.0031308, c * 12.92, 1.055 * c.clamp_min(1e-8) ** (1 / 2.4) - 0.055)


class StitchPlainMesh:
    """A mesh without its vertex colours, before a baked texture goes on: glTF multiplies the two, which darkens it."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"mesh": ("MESH",)}}

    RETURN_TYPES = ("MESH",)
    RETURN_NAMES = ("mesh",)
    FUNCTION = "plain"
    CATEGORY = "Stitch"

    def plain(self, mesh):
        out = copy.copy(mesh)
        out.vertex_colors = None
        out.unlit = False
        return (out,)


def _mark_unlit(glb):
    """A GLB's bytes with every material marked KHR_materials_unlit (its JSON chunk rewritten, its binary chunk as it was)."""
    size = struct.unpack_from("<I", glb, 12)[0]
    doc = json.loads(glb[20:20 + size])
    for material in doc.get("materials", []):
        material.setdefault("extensions", {})["KHR_materials_unlit"] = {}
    used = doc.setdefault("extensionsUsed", [])
    if "KHR_materials_unlit" not in used:
        used.append("KHR_materials_unlit")
    text = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    text += b" " * (-len(text) % 4)
    rest = glb[20 + size:]
    return b"".join([struct.pack("<4sII", b"glTF", 2, 20 + len(text) + len(rest)), struct.pack("<II", len(text), 0x4E4F534A), text, rest])


class StitchSaveUnlit:
    """Saves a textured mesh whose colours already hold their lighting (a splat's), marked unlit so nothing lights them
    again and washes them out. ComfyUI's own Save 3D Model only marks vertex colours unlit, never a texture."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"mesh": ("MESH",), "filename_prefix": ("STRING", {"default": "stitch/3d/mesh"})}}

    RETURN_TYPES = ()
    FUNCTION = "save"
    OUTPUT_NODE = True
    CATEGORY = "Stitch"

    def save(self, mesh, filename_prefix):
        from comfy_extras.nodes_save_3d import mesh_item_to_glb_bytes

        glb = mesh_item_to_glb_bytes(mesh, 0)
        if glb is None:
            raise ValueError("The mesh is empty")
        out_dir, name, counter, subfolder, _ = folder_paths.get_save_image_path(filename_prefix, folder_paths.get_output_directory())
        file = f"{name}_{counter:05}_.glb"
        with open(os.path.join(out_dir, file), "wb") as f:
            f.write(_mark_unlit(glb))
        return {"ui": {"3d": [{"filename": file, "subfolder": subfolder, "type": "output"}]}}


class StitchBakeFromMesh:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "low_poly": ("MESH", {"tooltip": "The rebuilt, UV-unwrapped mesh to bake onto."}),
                "high_poly": ("MESH", {"tooltip": "The original model, with its textures or vertex colours."}),
                "resolution": ("INT", {"default": 2048, "min": 64, "max": 8192, "step": 64}),
            }
        }

    RETURN_TYPES = ("IMAGE", "IMAGE", "IMAGE")
    RETURN_NAMES = ("base_color", "metallic", "roughness")
    FUNCTION = "bake"
    CATEGORY = "Stitch"

    def bake(self, low_poly, high_poly, resolution):
        try:
            from comfy_extras import nodes_mesh_postprocess as mp
            from comfy_extras.nodes_save_3d import get_mesh_batch_item
        except ImportError as e:
            raise RuntimeError("Baking a model's colours needs ComfyUI 0.41 or newer (its mesh nodes)") from e

        dev = mm.get_torch_device()
        size = int(resolution)
        lv, lf, _lc, luv, _ln = get_mesh_batch_item(low_poly, 0)
        if luv is None:
            raise ValueError("The rebuilt mesh has no UVs — unwrap it first")
        uv_np = mp._normalize_uvs_to_unit(luv.detach().cpu().numpy())
        face_idx, bary, mask = mp._rasterize_uv_barycentric(lf.detach().cpu().numpy(), uv_np, size)
        lverts = lv.to(dev).float()
        lfaces = lf.to(dev).long()
        pos = mp._interp_vertex_attr(lverts, lfaces, face_idx, bary, mask)  # H,W,3
        del face_idx, bary

        hv, hf, hcol, huv, _hn = get_mesh_batch_item(high_poly, 0)
        hverts = hv.to(dev).float()
        hfaces = hf.to(dev).long()
        tri = hverts[hfaces]
        bvh = mp._build_triangle_bvh(tri)
        texture = high_poly.texture
        orm = high_poly.metallic_roughness
        has_tex = texture is not None and huv is not None
        huv = huv.to(dev).float() if huv is not None else None
        # vertex colours are linear (glTF's COLOR_0), a base colour texture is sRGB; blended as sRGB between vertices,
        # because a linear blend of a splat's fine light and dark comes out paler than the splat
        hcol = _to_srgb(hcol.to(dev).float()[..., :3].clamp(0, 1)) if hcol is not None else None

        query = pos[mask]
        base = torch.empty((query.shape[0], 3), device=dev)
        metal = torch.zeros((query.shape[0], 1), device=dev)
        rough = torch.full((query.shape[0], 1), 0.9, device=dev)
        for s in range(0, query.shape[0], QUERY_CHUNK):
            q = query[s:s + QUERY_CHUNK]
            cp, fi = mp._closest_points_on_mesh_bvh(q, tri, bvh, return_face=True)
            fi = fi.clamp_min(0)
            bc = mp._barycentric(cp, tri[fi])  # K,3
            corners = hfaces[fi]  # K,3
            if has_tex:
                uv = (bc[:, :, None] * huv[corners]).sum(1)
                base[s:s + QUERY_CHUNK] = _sample(texture, uv)[:, :3]
                if orm is not None:
                    o = _sample(orm, uv)
                    rough[s:s + QUERY_CHUNK] = o[:, 1:2]
                    metal[s:s + QUERY_CHUNK] = o[:, 2:3]
            elif hcol is not None:
                base[s:s + QUERY_CHUNK] = (bc[:, :, None] * hcol[corners]).sum(1).clamp(0, 1)
            else:
                base[s:s + QUERY_CHUNK] = 0.8
        del tri, bvh, query

        mask_np = mask.cpu().numpy()

        def image(values):
            img = torch.zeros((size, size, values.shape[1]), device=dev)
            img[mask] = values.clamp(0, 1)
            filled = mp._seam_fill(img.cpu().numpy(), mask_np)  # gutters take their nearest texel, so seams don't go dark
            t = torch.from_numpy(np.ascontiguousarray(filled)).float()
            if t.shape[-1] == 1:
                t = t.expand(-1, -1, 3)
            return t[None].contiguous()

        return (image(base), image(metal), image(rough))


NODE_CLASS_MAPPINGS = {"StitchLoadMesh": StitchLoadMesh, "StitchPlainMesh": StitchPlainMesh, "StitchSaveUnlit": StitchSaveUnlit, "StitchBakeFromMesh": StitchBakeFromMesh}
NODE_DISPLAY_NAME_MAPPINGS = {"StitchLoadMesh": "Load Model as Mesh (Stitch)", "StitchPlainMesh": "Drop Vertex Colours (Stitch)", "StitchSaveUnlit": "Save Unlit 3D Model (Stitch)", "StitchBakeFromMesh": "Bake Colours from Mesh (Stitch)"}
