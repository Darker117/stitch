# Stitch — small video helpers for Stitch's recipes.
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# StitchFrameRate: a clip's frames at a lower frame rate — the nearest frame for each moment, nothing blended. Ditto's
#   video edits run on Wan 2.1 (trained at 16 fps): editing a 24 or 30 fps clip at 16 fps means a third to half fewer
#   frames to render, and the edit comes out at 16 fps. A rate at or above the clip's own passes the frames through.

import math


class StitchFrameRate:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
                "fps": ("FLOAT", {"default": 24.0, "min": 0.0, "max": 240.0, "step": 0.001, "tooltip": "The clip's own frame rate."}),
                "rate": ("FLOAT", {"default": 16.0, "min": 0.0, "max": 240.0, "step": 0.001, "tooltip": "The frame rate wanted."}),
            }
        }

    RETURN_TYPES = ("IMAGE", "FLOAT")
    RETURN_NAMES = ("images", "fps")
    FUNCTION = "resample"
    CATEGORY = "Stitch"
    DESCRIPTION = "A clip's frames at a lower frame rate (the nearest frame for each moment)."

    def resample(self, images, fps, rate):
        fps = float(fps)
        rate = float(rate)
        n = int(images.shape[0])
        if n == 0 or fps <= 0 or rate <= 0 or rate >= fps:
            return (images, fps if fps > 0 else rate)
        count = max(1, int(math.floor(n * rate / fps + 1e-6)))
        index = [min(n - 1, int(round(i * fps / rate))) for i in range(count)]
        return (images[index], rate)


NODE_CLASS_MAPPINGS = {"StitchFrameRate": StitchFrameRate}
NODE_DISPLAY_NAME_MAPPINGS = {"StitchFrameRate": "Frame rate (Stitch)"}
