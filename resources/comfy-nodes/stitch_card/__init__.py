# Stitch — keep ComfyUI's models in an AMD card's own memory.
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# A Radeon that is part of the processor (Ryzen AI) with a lot of memory set aside: AMD's runtime gives a program only
# part of that memory before it starts taking the PC's instead (see core.py). Stitch asks this node to take the card's
# memory in two big blocks right before a render — sizes it measured on this PC — and to give them back when it frees
# GPU memory. ComfyUI then loads its models whole into memory that is already the card's.
#
# Only when Stitch starts ComfyUI with STITCH_CARD=1 (an AMD card that shares the PC's memory, and the check passed
# on this PC); it adds no nodes.
import logging
import os

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}

if os.environ.get("STITCH_CARD"):
    try:
        from . import node

        node.install()
    except Exception as e:  # ComfyUI runs as it would without it
        logging.getLogger("stitch_card").warning("Stitch card memory: not active (%s)", e)
