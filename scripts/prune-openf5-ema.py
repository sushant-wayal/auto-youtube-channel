"""Prune an OpenF5-TTS-Base training checkpoint (5.15 GB) to EMA inference weights only (~0.67 GB fp16 / ~1.34 GB fp32).

Saves a .safetensors file compatible with f5_tts.infer.utils_infer.load_checkpoint(use_ema=True)
and optionally verifies it loads cleanly into F5TTS.

Usage:
    python scripts/prune-openf5-ema.py --input model.pt --output model_ema_fp16.safetensors --dtype float16 --verify --vocab vocab.txt
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--dtype", choices=("float16", "float32"), default="float16")
    parser.add_argument("--vocab", default="")
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()

    import torch
    from safetensors.torch import save_file

    in_path = Path(args.input)
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    target_dtype = torch.float16 if args.dtype == "float16" else torch.float32

    print(f"[Prune] Loading {in_path} ({in_path.stat().st_size / 1e9:.2f} GB)...", flush=True)
    ckpt = torch.load(str(in_path), map_location="cpu", weights_only=False)
    ema = ckpt.get("ema_model_state_dict")
    if not isinstance(ema, dict):
        raise RuntimeError(f"Expected ema_model_state_dict in checkpoint, got keys: {list(ckpt.keys())}")

    pruned = {}
    for k, v in ema.items():
        if k in ("initted", "step"):
            continue
        if k in ("ema_model.mel_spec.mel_stft.mel_scale.fb", "ema_model.mel_spec.mel_stft.spectrogram.window"):
            continue
        if not isinstance(v, torch.Tensor):
            continue
        clean_k = k.replace("ema_model.", "")
        pruned[clean_k] = v.detach().to(dtype=target_dtype if v.is_floating_point() else v.dtype).contiguous()

    del ckpt, ema
    save_file(pruned, str(out_path))
    ratio = in_path.stat().st_size / max(1, out_path.stat().st_size)
    print(f"[Prune] Wrote {out_path} ({out_path.stat().st_size / 1e6:.1f} MB, {len(pruned)} tensors, {ratio:.2f}x smaller)", flush=True)

    if args.verify:
        from f5_tts.api import F5TTS

        print("[Prune] Verifying F5TTS load with pruned safetensors...", flush=True)
        kwargs = {"model": "F5TTS_v1_Base", "ckpt_file": str(out_path)}
        if args.vocab:
            kwargs["vocab_file"] = args.vocab
        _ = F5TTS(**kwargs)
        print(f"[Prune] VERIFIED OK: {os.path.abspath(out_path)}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
