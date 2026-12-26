"""Compare default SWivid F5-TTS checkpoint (CC-BY-NC-4.0) vs mrfakename/OpenF5-TTS-Base (Apache-2.0).

Does NOT modify pipeline defaults. Renders the same paragraph to ./out/voice-compare/ so you can compare by ear.

Usage:
    python scripts/compare-f5-checkpoints.py
    python scripts/compare-f5-checkpoints.py --text "Your custom test paragraph..."
"""

import argparse
import os
import sys
from pathlib import Path

DEFAULT_TEXT = (
    "Dropping your cache hit rate from ninety-nine percent to ninety percent does not "
    "add ten percent more database load. It multiplies queries by ten x. Most engineers "
    "miss this until their primary CPU hits one hundred percent in production."
)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--text", default=DEFAULT_TEXT)
    parser.add_argument(
        "--ref-audio",
        default="workers/voice-over-generation/src/assests/shorter-better-reference-audio.wav",
    )
    parser.add_argument(
        "--ref-text",
        default="Sounds simple, right? Not quite. There's one detail most people miss, and that's where things start to get interesting.",
    )
    parser.add_argument("--out-dir", default="out/voice-compare")
    parser.add_argument("--openf5-dir", default="out/models/openf5-tts-base")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    try:
        import soundfile as sf
        import torch
        import torchaudio
        from f5_tts.api import F5TTS
        from huggingface_hub import hf_hub_download
    except ImportError as exc:
        print(f"Missing required Python package: {exc}", file=sys.stderr)
        print("Install with: python -m pip install f5-tts soundfile huggingface_hub", file=sys.stderr)
        return 1

    # Fallback when torchaudio>=2.9 cannot find shared FFmpeg DLLs for torchcodec.
    orig_load = torchaudio.load

    def _safe_load(uri, *load_args, **load_kwargs):
        try:
            return orig_load(uri, *load_args, **load_kwargs)
        except Exception as exc:
            if "torchcodec" not in str(exc).lower() and "libtorchcodec" not in str(exc).lower():
                raise
            data, sr = sf.read(uri, dtype="float32", always_2d=True)
            return torch.from_numpy(data.T.copy()), int(sr)

    torchaudio.load = _safe_load

    # 1. Default SWivid checkpoint (CC-BY-NC-4.0 — non-commercial reference only)
    print("[1/2] Loading default F5-TTS checkpoint (CC-BY-NC-4.0)...", flush=True)
    default_tts = F5TTS()
    print(f"  Resolved default ckpt_file={getattr(default_tts, 'ckpt_file', 'unknown')}", flush=True)
    wav, sr, _ = default_tts.infer(
        ref_file=args.ref_audio,
        ref_text=args.ref_text,
        gen_text=args.text,
    )
    default_out = out_dir / "default_f5_cc_by_nc.wav"
    sf.write(default_out, wav, sr)
    print(f"  Wrote {default_out} ({len(wav)/sr:.2f}s @ {sr}Hz)", flush=True)
    del default_tts

    # 2. Download & inspect mrfakename/OpenF5-TTS-Base (Apache-2.0, English-only)
    print("[2/2] Downloading mrfakename/OpenF5-TTS-Base (Apache-2.0)...", flush=True)
    openf5_dir = Path(args.openf5_dir)
    openf5_dir.mkdir(parents=True, exist_ok=True)
    for fname in ("README.md", "config.yaml", "model.pt", "vocab.txt"):
        dest = hf_hub_download(
            repo_id="mrfakename/OpenF5-TTS-Base",
            filename=fname,
            local_dir=str(openf5_dir),
        )
        print(f"  Downloaded {fname} -> {dest}", flush=True)

    config_text = (openf5_dir / "config.yaml").read_text(encoding="utf-8", errors="replace")
    print("  OpenF5 config.yaml preview:\n" + "\n".join("    " + line for line in config_text.splitlines()[:40]), flush=True)

    openf5_tts = F5TTS(
        model="F5TTS_v1_Base",
        ckpt_file=str(openf5_dir / "model.pt"),
        vocab_file=str(openf5_dir / "vocab.txt"),
    )
    wav2, sr2, _ = openf5_tts.infer(
        ref_file=args.ref_audio,
        ref_text=args.ref_text,
        gen_text=args.text,
    )
    openf5_out = out_dir / "openf5_apache2.wav"
    sf.write(openf5_out, wav2, sr2)
    print(f"  Wrote {openf5_out} ({len(wav2)/sr2:.2f}s @ {sr2}Hz)", flush=True)

    print("\nCompare both files by ear:")
    print(f"  Default (CC-BY-NC-4.0): {os.path.abspath(default_out)}")
    print(f"  OpenF5  (Apache-2.0):   {os.path.abspath(openf5_out)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
