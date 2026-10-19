# MSFlow (generation code only)

MotionSpaceFlow (MSFlow) by Qing Yu and Kent Fujiwara, LY Corporation — https://github.com/lycorp-jp/MSFlow, CC0 1.0
(see `LICENSE.txt`; the third-party code it builds on is listed in `NOTICE.txt`). Only the files that generate motion
are here; training, evaluation and demo files are left out.

Changed for Stitch's ComfyUI node: the imports between these files are package-relative (ComfyUI has its own top-level
`utils` package), empty `__init__.py` files make the folders packages, and `torchdiffeq` is imported only by the
adaptive ODE integrators that use it (the node samples with MSFlow's fixed-step Heun, as its demo does).

The weights (`MMDiT_xyz_pretrained`, Apache-2.0, trained on HumanML3D — follow its license too) and the DistilBERT text
encoder (Apache-2.0) aren't stored here: Stitch's Models page downloads them into `<models>/MSFlow/`.
