# Stitch — MSFlow text → human motion, for the 3D studio's Animate step.
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# StitchMSFlow: MotionSpaceFlow (Qing Yu and Kent Fujiwara, LY Corporation; its generation code in ./msflow, CC0 1.0)
#   generates a motion as joint positions — HumanML3D's 22-joint body, metres, Y up, the person starting at the origin
#   facing +Z, 20 frames a second — and saves it as a small GLB: one node per joint, its translation animated. Stitch's
#   3D studio turns those positions into rotations on the rigged character.
#
# Files (Stitch's catalog entry "msflow" puts them there, laid out as on Hugging Face):
# <models>/MSFlow/MMDiT_xyz_pretrained/model/latest.tar (the checkpoint, Apache-2.0) and
# <models>/MSFlow/distilbert-base-uncased/ (the text encoder, Apache-2.0).
#
# The model stays in RAM between runs and is on the GPU only while it generates (about 1 GB), so ComfyUI's own models
# and "Free GPU memory" never have to know about it.

import json
import os
import struct
import threading

import numpy as np
import torch

import comfy.model_management as mm
import folder_paths

HERE = os.path.dirname(os.path.abspath(__file__))
MEAN_STD = os.path.join(HERE, "msflow", "utils", "22x3_mean_std", "t2m")
FPS = 20
MIN_FRAMES, MAX_FRAMES = 40, 196  # what it was trained on: 2 to 9.8 seconds
JOINTS = ["pelvis", "left_hip", "right_hip", "spine1", "left_knee", "right_knee", "spine2", "left_ankle", "right_ankle", "spine3",
          "left_foot", "right_foot", "neck", "left_collar", "right_collar", "head", "left_shoulder", "right_shoulder", "left_elbow",
          "right_elbow", "left_wrist", "right_wrist"]

if "msflow" not in folder_paths.folder_names_and_paths:
    folder_paths.add_model_folder_path("msflow", os.path.join(folder_paths.models_dir, "MSFlow"))


def _find_files():
    """The checkpoint and the DistilBERT folder in any `msflow` model folder."""
    ckpt = bert = None
    for root in folder_paths.get_folder_paths("msflow"):
        for name in (os.path.join("model", "latest.tar"), os.path.join("model", "latest.pt"), "latest.tar", "latest.pt"):
            p = os.path.join(root, "MMDiT_xyz_pretrained", name)
            if not ckpt and os.path.isfile(p):
                ckpt = p
        b = os.path.join(root, "distilbert-base-uncased")
        if not bert and os.path.isfile(os.path.join(b, "model.safetensors")) and os.path.isfile(os.path.join(b, "config.json")):
            bert = b
    if not ckpt:
        raise FileNotFoundError("MSFlow's checkpoint isn't installed (MSFlow/MMDiT_xyz_pretrained/model/latest.tar) — install MSFlow from Stitch's Models page.")
    if not bert:
        raise FileNotFoundError("MSFlow's text encoder isn't installed (MSFlow/distilbert-base-uncased) — install MSFlow from Stitch's Models page.")
    return ckpt, bert


class _Engine:
    lock = threading.Lock()
    model = None
    key = None
    mean = std = None

    @classmethod
    def get(cls):
        ckpt, bert = _find_files()
        if cls.model is not None and cls.key == (ckpt, bert):
            return cls.model
        from .msflow.models.MMDiT_xyz import build_model
        from .msflow.utils.raw_joint_utils import load_raw_joint_mean_std

        # the settings of MSFlow's own demo for the xyz model (sample/demo_msflow_xyz.py)
        model = build_model(
            input_dim=22 * 3, raw_joint_dim=3, raw_joint_count=22, patch_size=(1, 22), stride_size=(1, 22), max_length=1024,
            is_causal=False, num_frame_per_block=1, use_single_token_refiner=True, bert_model_path=bert, noise_scale=5.0,
            flow_output_type="x", flow_t_sampler="uniform", sigma_min=0.01, sampler="myheun2",
        )
        try:
            state = torch.load(ckpt, map_location="cpu", weights_only=True)
        except Exception:
            # Stitch's download checks the file's published SHA-256
            state = torch.load(ckpt, map_location="cpu", weights_only=False)
        missing, unexpected = model.load_state_dict(state["ema_model"], strict=False)
        bad = [k for k in missing if not k.startswith("clip_model.")]
        if bad or unexpected:
            raise RuntimeError(f"MSFlow's checkpoint doesn't match its code ({len(bad)} missing, {len(unexpected)} unexpected weights)")
        del state
        model.eval()
        cls.mean, cls.std = load_raw_joint_mean_std(
            "t2m", mean_path=os.path.join(MEAN_STD, "22x3_mean.npy"), std_path=os.path.join(MEAN_STD, "22x3_std.npy"), normalization="shared_xyz"
        )
        cls.model, cls.key = model, (ckpt, bert)
        return model


def _write_glb(path, joints, fps, extras):
    """Joint positions [T, 22, 3] → a GLB: a node per joint (children of one root), each one's translation animated."""
    frames = joints.shape[0]
    buf = bytearray()
    views, accessors = [], []

    def accessor(arr, kind, bounds=False):
        data = np.ascontiguousarray(arr, dtype=np.float32).tobytes()
        views.append({"buffer": 0, "byteOffset": len(buf), "byteLength": len(data)})
        buf.extend(data)
        while len(buf) % 4:
            buf.append(0)
        a = {"bufferView": len(views) - 1, "componentType": 5126, "count": int(arr.shape[0]), "type": kind}
        if bounds:
            a["min"], a["max"] = [float(arr.min())], [float(arr.max())]
        accessors.append(a)
        return len(accessors) - 1

    times = accessor(np.arange(frames, dtype=np.float32) / fps, "SCALAR", True)
    nodes, samplers, channels = [], [], []
    for j, name in enumerate(JOINTS):
        nodes.append({"name": name, "translation": [float(v) for v in joints[0, j]]})
        samplers.append({"input": times, "output": accessor(joints[:, j, :], "VEC3"), "interpolation": "LINEAR"})
        channels.append({"sampler": j, "target": {"node": j, "path": "translation"}})
    nodes.append({"name": "msflow_joints", "children": list(range(len(JOINTS)))})
    doc = {
        "asset": {"version": "2.0", "generator": "Stitch · MSFlow"},
        "scene": 0,
        "scenes": [{"nodes": [len(nodes) - 1], "extras": extras}],
        "nodes": nodes,
        "animations": [{"name": "msflow", "samplers": samplers, "channels": channels}],
        "buffers": [{"byteLength": len(buf)}],
        "bufferViews": views,
        "accessors": accessors,
    }
    js = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    js += b" " * (-len(js) % 4)
    total = 12 + 8 + len(js) + 8 + len(buf)
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total))
        f.write(struct.pack("<II", len(js), 0x4E4F534A) + js)
        f.write(struct.pack("<II", len(buf), 0x004E4942) + bytes(buf))


class StitchMSFlow:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "prompt": ("STRING", {"multiline": True, "default": "a person walks forward and waves"}),
                "seconds": ("FLOAT", {"default": 4.0, "min": MIN_FRAMES / FPS, "max": MAX_FRAMES / FPS, "step": 0.05}),
                "guidance": ("FLOAT", {"default": 3.0, "min": 1.0, "max": 10.0, "step": 0.1}),
                "steps": ("INT", {"default": 50, "min": 4, "max": 200}),
                "seed": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFF}),
                "filename_prefix": ("STRING", {"default": "stitch/3d/msflow"}),
            }
        }

    RETURN_TYPES = ()
    FUNCTION = "generate"
    OUTPUT_NODE = True
    CATEGORY = "Stitch"

    def generate(self, prompt, seconds, guidance, steps, seed, filename_prefix):
        text = (prompt or "").strip()[:400]
        if not text:
            raise ValueError("Describe the motion first")
        frames = int(round(min(MAX_FRAMES, max(MIN_FRAMES, float(seconds) * FPS))))
        device = mm.get_torch_device()
        with _Engine.lock:
            model = _Engine.get()
            model.sampling_timesteps = max(2, int(steps))
            if device.type == "cuda":
                mm.free_memory(1.5 * 1024 ** 3, device)
            model.to(device)
            try:
                torch.manual_seed(int(seed))
                np.random.seed(int(seed) % (2 ** 32))
                with torch.no_grad():
                    pred = model.generate([text], torch.tensor([frames], dtype=torch.long, device=device), cond_scale=float(guidance))
                if pred.ndim == 4:
                    pred = pred[:, :, 0, :]
                norm = pred.detach().float().cpu().numpy()
            finally:
                model.to("cpu")
                mm.soft_empty_cache()
        joints = norm.reshape(norm.shape[0], norm.shape[1], 22, 3)[0, :frames] * _Engine.std + _Engine.mean
        out_dir, name, counter, subfolder, _ = folder_paths.get_save_image_path(filename_prefix, folder_paths.get_output_directory())
        file = f"{name}_{counter:05}_.glb"
        _write_glb(os.path.join(out_dir, file), joints.astype(np.float32), FPS,
                   {"stitch": {"model": "msflow", "fps": FPS, "frames": frames, "prompt": text, "seed": int(seed), "joints": "humanml3d-22"}})
        return {"ui": {"3d": [{"filename": file, "subfolder": subfolder, "type": "output"}]}}


NODE_CLASS_MAPPINGS = {"StitchMSFlow": StitchMSFlow}
NODE_DISPLAY_NAME_MAPPINGS = {"StitchMSFlow": "MSFlow Text to Motion (Stitch)"}
