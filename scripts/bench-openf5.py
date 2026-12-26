"""Benchmark ~30s of OpenF5-TTS-Base on CPU for nfe_step=32 vs nfe_step=16, after pruning to EMA fp16 safetensors."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

REF_AUDIO = "workers/voice-over-generation/src/assests/shorter-better-reference-audio.wav"
REF_TEXT = (
    "Sounds simple, right? Not quite. There's one detail most people miss, "
    "and that's where things start to get interesting."
)
# ~72 words -> ~30s at 144 WPM (or ~26s at speed=1.15)
BENCH_TEXT = (
    "Dropping your cache hit rate from ninety-nine percent to ninety percent does not add ten percent "
    "more database load. It multiplies queries hitting your primary by ten x. Most engineers miss that "
    "until CPU spikes to one hundred percent during peak traffic. Here is why: at ninety-nine percent, "
    "only one request out of every hundred escapes the cache. At ninety percent, ten escape. Your "
    "database never noticed the cache working, only the sudden ten-fold flood."
)


def main() -> int:
    import soundfile as sf
    import torch
    import torchaudio
    from f5_tts.api import F5TTS
    from huggingface_hub import hf_hub_download

    # Fallback when torchaudio>=2.9 lacks shared FFmpeg DLLs for torchcodec.
    orig_load = torchaudio.load

    def _safe_load(uri, *args, **kwargs):
        try:
            return orig_load(uri, *args, **kwargs)
        except Exception as exc:
            if "torchcodec" not in str(exc).lower() and "libtorchcodec" not in str(exc).lower():
                raise
            data, sr = sf.read(uri, dtype="float32", always_2d=True)
            return torch.from_numpy(data.T.copy()), int(sr)

    torchaudio.load = _safe_load

    out_dir = Path("out/bench-openf5")
    out_dir.mkdir(parents=True, exist_ok=True)

    t_dl0 = time.time()
    ckpt_pt = hf_hub_download(repo_id="mrfakename/OpenF5-TTS-Base", filename="model.pt")
    vocab = hf_hub_download(repo_id="mrfakename/OpenF5-TTS-Base", filename="vocab.txt")
    dl_sec = round(time.time() - t_dl0, 2)
    orig_mb = round(os.path.getsize(ckpt_pt) / 1e6, 1)

    pruned_path = out_dir / "openf5_ema_fp16.safetensors"
    subprocess.check_call([
        sys.executable, "scripts/prune-openf5-ema.py",
        "--input", ckpt_pt,
        "--output", str(pruned_path),
        "--dtype", "float16",
        "--vocab", vocab,
        "--verify",
    ])
    pruned_mb = round(pruned_path.stat().st_size / 1e6, 1)

    t_load0 = time.time()
    tts = F5TTS(model="F5TTS_v1_Base", ckpt_file=str(pruned_path), vocab_file=vocab)
    load_sec = round(time.time() - t_load0, 2)

    from faster_whisper import WhisperModel
    whisper = WhisperModel("base.en", device="cpu", compute_type="int8")

    results = {
        "cpu_count": os.cpu_count(),
        "download_sec": dl_sec,
        "original_ckpt_mb": orig_mb,
        "pruned_ema_fp16_mb": pruned_mb,
        "shrink_ratio": round(orig_mb / max(1.0, pruned_mb), 2),
        "pruned_load_sec": load_sec,
        "speed": 1.15,
        "runs": {},
    }

    for nfe in (32, 16):
        print(f"[Bench] Running nfe_step={nfe}...", flush=True)
        t0 = time.time()
        wav, sr, _ = tts.infer(
            ref_file=REF_AUDIO,
            ref_text=REF_TEXT,
            gen_text=BENCH_TEXT,
            speed=1.15,
            nfe_step=nfe,
            seed=1337,
        )
        infer_sec = time.time() - t0
        audio_sec = len(wav) / float(sr)
        wav_path = out_dir / f"openf5_nfe{nfe}.wav"
        sf.write(wav_path, wav, sr)

        segs, _ = whisper.transcribe(str(wav_path), language="en", beam_size=1)
        transcript = " ".join(s.text.strip() for s in segs if s.text).strip()
        rtf = infer_sec / max(0.01, audio_sec)
        est_8min_hours = (rtf * 480.0) / 3600.0
        results["runs"][str(nfe)] = {
            "wav": str(wav_path),
            "audio_sec": round(audio_sec, 2),
            "infer_sec": round(infer_sec, 2),
            "rtf": round(rtf, 2),
            "est_8min_minutes": round((rtf * 480.0) / 60.0, 1),
            "est_8min_hours": round(est_8min_hours, 2),
            "wpm": round((len(BENCH_TEXT.split()) / max(0.01, audio_sec)) * 60),
            "transcript": transcript,
        }
        print(json.dumps(results["runs"][str(nfe)], indent=2), flush=True)

    (out_dir / "bench_results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    print("\n=== BENCH SUMMARY ===")
    print(json.dumps(results, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
