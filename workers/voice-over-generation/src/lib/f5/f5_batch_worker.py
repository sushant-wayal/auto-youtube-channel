"""Batched F5-TTS synthesis with sentence chunking, faster-whisper QA, and script-word alignment.

Loads F5TTS once and WhisperModel once per batch. Never writes Whisper's transcript as captions;
always aligns Whisper timestamps onto the canonical script words.
"""

from __future__ import annotations

import difflib
import json
import os
import re
import sys
import time
import traceback
from pathlib import Path
from typing import Any


def split_sentences(text: str) -> list[str]:
    """Split text into sentence-sized chunks for cleaner F5 prosody and targeted retries."""
    cleaned = re.sub(r"\r\n?", "\n", text or "").strip()
    if not cleaned:
        return []
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n+", cleaned) if p.strip()]
    chunks: list[tuple[str, bool]] = []
    for p_idx, para in enumerate(paragraphs):
        parts = [s.strip() for s in re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(\[])", para) if s.strip()]
        if not parts:
            parts = [para]
        for s_idx, part in enumerate(parts):
            chunks.append((part, s_idx == len(parts) - 1 and p_idx < len(paragraphs) - 1))
    return [c[0] for c in chunks]


def split_sentences_with_breaks(text: str) -> list[dict[str, Any]]:
    cleaned = re.sub(r"\r\n?", "\n", text or "").strip()
    if not cleaned:
        return []
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n+", cleaned) if p.strip()]
    out: list[dict[str, Any]] = []
    for p_idx, para in enumerate(paragraphs):
        parts = [s.strip() for s in re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(\[])", para) if s.strip()]
        if not parts:
            parts = [para]
        for s_idx, part in enumerate(parts):
            out.append({
                "text": part,
                "afterParagraph": s_idx == len(parts) - 1 and p_idx < len(paragraphs) - 1,
            })
    return out


def normalize_token(word: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (word or "").lower())


def check_chunk_transcript(expected: str, actual: str) -> dict[str, Any]:
    """Compare Whisper transcription against expected text for skips/repeats/garbling."""
    exp_tokens = [t for t in (normalize_token(w) for w in expected.split()) if t]
    act_tokens = [t for t in (normalize_token(w) for w in actual.split()) if t]
    if not exp_tokens:
        return {"ok": True, "score": 1.0, "reason": "empty"}
    if not act_tokens:
        return {"ok": False, "score": 0.0, "reason": "empty_transcript"}

    matcher = difflib.SequenceMatcher(a=exp_tokens, b=act_tokens)
    score = matcher.ratio()

    # Detect stuttered loops (same bigram repeated >= 3 times when not present in expected).
    repeated = False
    for i in range(len(act_tokens) - 5):
        bg = (act_tokens[i], act_tokens[i + 1])
        if act_tokens[i + 2 : i + 4] == list(bg) and act_tokens[i + 4 : i + 6] == list(bg):
            repeated = True
            break

    len_ratio = len(act_tokens) / max(1, len(exp_tokens))
    if repeated:
        return {"ok": False, "score": round(score * 0.5, 3), "reason": "repeated_phrase"}
    if len_ratio < 0.65:
        return {"ok": False, "score": round(score, 3), "reason": f"words_skipped(len_ratio={len_ratio:.2f})"}
    if len_ratio > 1.45:
        return {"ok": False, "score": round(score, 3), "reason": f"extra_words(len_ratio={len_ratio:.2f})"}
    if score < 0.72:
        return {"ok": False, "score": round(score, 3), "reason": f"low_similarity({score:.2f})"}
    return {"ok": True, "score": round(score, 3), "reason": "ok"}


def align_words_to_script(
    script_text: str,
    whisper_words: list[dict[str, Any]],
    total_duration: float,
) -> list[dict[str, Any]]:
    """Map Whisper word timestamps onto canonical script words (never emits Whisper text)."""
    script_words = [w for w in (script_text or "").split() if w.strip()]
    if not script_words:
        return []
    safe_dur = max(0.05, float(total_duration or 0.05))

    if not whisper_words:
        step = safe_dur / len(script_words)
        return [
            {"word": w, "start": round(i * step, 3), "end": round((i + 1) * step, 3)}
            for i, w in enumerate(script_words)
        ]

    s_norm = [normalize_token(w) for w in script_words]
    w_norm = [normalize_token(w.get("word", "")) for w in whisper_words]
    matcher = difflib.SequenceMatcher(a=s_norm, b=w_norm, autojunk=False)

    aligned: list[dict[str, Any] | None] = [None] * len(script_words)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for offset in range(i2 - i1):
                ww = whisper_words[j1 + offset]
                aligned[i1 + offset] = {
                    "word": script_words[i1 + offset],
                    "start": float(ww["start"]),
                    "end": float(ww["end"]),
                }
        elif tag == "replace" and j2 > j1:
            span_start = float(whisper_words[j1]["start"])
            span_end = max(span_start, float(whisper_words[j2 - 1]["end"]))
            count = i2 - i1
            step = (span_end - span_start) / max(1, count)
            for offset in range(count):
                aligned[i1 + offset] = {
                    "word": script_words[i1 + offset],
                    "start": span_start + offset * step,
                    "end": span_start + (offset + 1) * step,
                }

    # Interpolate any remaining unmatched script words between known anchors.
    idx = 0
    while idx < len(aligned):
        if aligned[idx] is not None:
            idx += 1
            continue
        start_idx = idx
        while idx < len(aligned) and aligned[idx] is None:
            idx += 1
        end_idx = idx
        prev_t = float(aligned[start_idx - 1]["end"]) if start_idx > 0 else 0.0
        next_t = float(aligned[end_idx]["start"]) if end_idx < len(aligned) else safe_dur
        if next_t < prev_t:
            next_t = prev_t
        count = end_idx - start_idx
        step = (next_t - prev_t) / max(1, count)
        for offset in range(count):
            aligned[start_idx + offset] = {
                "word": script_words[start_idx + offset],
                "start": prev_t + offset * step,
                "end": prev_t + (offset + 1) * step,
            }

    # Enforce monotonic bounds within [0, safe_dur].
    result: list[dict[str, Any]] = []
    cursor = 0.0
    for item in aligned:
        assert item is not None
        st = max(cursor, min(safe_dur, float(item["start"])))
        en = max(st, min(safe_dur, float(item["end"])))
        result.append({"word": item["word"], "start": round(st, 3), "end": round(en, 3)})
        cursor = en
    return result


def transcribe_audio(whisper_model: Any, wav_path: str, word_timestamps: bool = False) -> tuple[str, list[dict[str, Any]]]:
    segments, _ = whisper_model.transcribe(
        wav_path,
        language="en",
        beam_size=1,
        word_timestamps=word_timestamps,
        vad_filter=False,
    )
    texts: list[str] = []
    words: list[dict[str, Any]] = []
    for seg in segments:
        if seg.text:
            texts.append(seg.text.strip())
        if word_timestamps and seg.words:
            for w in seg.words:
                words.append({"word": (w.word or "").strip(), "start": float(w.start), "end": float(w.end)})
    return " ".join(texts).strip(), words


def trim_edges(wav: Any, sample_rate: int, threshold_db: float = -45.0, pad_sec: float = 0.05) -> Any:
    """Trim leading/trailing dead air before saving WAV and running Whisper alignment."""
    import numpy as np

    arr = np.asarray(wav, dtype=np.float32)
    if arr.size == 0:
        return arr
    amp = 10.0 ** (threshold_db / 20.0)
    active = np.flatnonzero(np.abs(arr) > amp)
    if active.size == 0:
        return arr
    pad = int(sample_rate * pad_sec)
    start = max(0, int(active[0]) - pad)
    end = min(arr.size, int(active[-1]) + 1 + pad)
    return arr[start:end]


def install_torchaudio_soundfile_fallback() -> None:
    """Fall back to soundfile when torchaudio>=2.9 fails to load libtorchcodec."""
    import soundfile as sf
    import torch
    import torchaudio

    orig_load = torchaudio.load

    def _safe_load(uri: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            return orig_load(uri, *args, **kwargs)
        except Exception as exc:
            if "torchcodec" not in str(exc).lower() and "libtorchcodec" not in str(exc).lower():
                raise
            data, sr = sf.read(
                uri,
                start=int(kwargs.get("frame_offset", 0) or 0),
                frames=int(kwargs.get("num_frames", -1)),
                dtype="float32",
                always_2d=True,
            )
            return torch.from_numpy(data.T.copy()), int(sr)

    torchaudio.load = _safe_load


DEFAULT_OPENF5_REPO = "mrfakename/OpenF5-TTS-Base"


def resolve_init_kwargs(init_kwargs: dict[str, Any]) -> dict[str, Any]:
    """Default to Apache-2.0 mrfakename/OpenF5-TTS-Base unless a checkpoint or model is explicitly set."""
    model = str(init_kwargs.get("model") or "").strip()
    ckpt_file = str(init_kwargs.get("ckpt_file") or "").strip()
    if ckpt_file or (model and model.lower() not in ("openf5", "openf5-tts-base", DEFAULT_OPENF5_REPO.lower())):
        return dict(init_kwargs)

    from huggingface_hub import hf_hub_download

    ema_dir = Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface") / "openf5_ema"
    ema_path = ema_dir / "openf5_ema_fp16.safetensors"
    vocab_path = ema_dir / "vocab.txt"

    if not vocab_path.exists():
        ema_dir.mkdir(parents=True, exist_ok=True)
        dl_vocab = hf_hub_download(repo_id=DEFAULT_OPENF5_REPO, filename="vocab.txt")
        vocab_path.write_bytes(Path(dl_vocab).read_bytes())

    if not ema_path.exists():
        import subprocess

        ema_dir.mkdir(parents=True, exist_ok=True)
        dl_ckpt = hf_hub_download(repo_id=DEFAULT_OPENF5_REPO, filename="model.pt")
        prune_script = Path(__file__).resolve().parents[5] / "scripts" / "prune-openf5-ema.py"
        if prune_script.exists():
            subprocess.check_call([
                sys.executable, str(prune_script),
                "--input", dl_ckpt,
                "--output", str(ema_path),
                "--dtype", "float16",
            ])
            resolved_ckpt = str(ema_path)
        else:
            resolved_ckpt = dl_ckpt
    else:
        resolved_ckpt = str(ema_path)

    return {
        "model": "F5TTS_v1_Base",
        "ckpt_file": resolved_ckpt,
        "vocab_file": str(init_kwargs.get("vocab_file") or vocab_path),
    }


def run_batch(config_path: str) -> None:
    import numpy as np
    import soundfile as sf
    from f5_tts.api import F5TTS

    install_torchaudio_soundfile_fallback()

    with open(config_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    ref_audio = cfg["referenceAudioPath"]
    ref_text = cfg["referenceText"]
    raw_init_kwargs = cfg.get("initKwargs") or {}
    init_kwargs = resolve_init_kwargs(raw_init_kwargs)
    speed = float(cfg.get("speed") or 1.0)
    nfe_step = max(4, min(64, int(cfg.get("nfeStep") or 32)))
    verify_whisper = bool(cfg.get("verifyWhisper", True))
    whisper_model_name = cfg.get("whisperModel") or "base.en"
    tasks = cfg["tasks"]

    print("[F5] Starting model load...", flush=True)
    t0 = time.time()
    tts = F5TTS(**init_kwargs)
    print(f"[F5] Resolved ckpt_file={init_kwargs.get('ckpt_file', 'default-swivid')} model={init_kwargs.get('model', 'default')}", flush=True)
    print(f"[F5] Model loaded in {time.time() - t0:.2f}s", flush=True)

    whisper_model = None
    try:
        from faster_whisper import WhisperModel
        print(f"[F5] Loading faster-whisper ({whisper_model_name}, int8 CPU)...", flush=True)
        whisper_model = WhisperModel(whisper_model_name, device="cpu", compute_type="int8")
        print("[F5] faster-whisper loaded", flush=True)
    except Exception as exc:
        if verify_whisper:
            print(f"[F5] WARN: faster-whisper unavailable ({exc}); skipping QA and using uniform word timings.", flush=True)

    for idx, task in enumerate(tasks, start=1):
        spoken_text = task["spokenText"]
        canonical_text = task["canonicalText"]
        output_path = task["outputPath"]
        timings_path = task.get("timingsPath")
        is_short = bool(task.get("isShort", False))
        seed_base = int(task.get("seedBase", 1337 + idx * 97))
        sentence_pause_s = 0.12 if is_short else 0.22
        para_pause_s = 0.22 if is_short else 0.40

        print(f"[F5] Starting inference {idx}/{len(tasks)}", flush=True)
        chunks = split_sentences_with_breaks(spoken_text)
        if not chunks:
            chunks = [{"text": spoken_text, "afterParagraph": False}]

        audio_parts: list[Any] = []
        sample_rate = 24000
        total_retries = 0
        worst_score = 1.0
        tmp_chunk_wav = f"{output_path}.chunk.wav"

        for c_idx, chunk in enumerate(chunks):
            chunk_text = chunk["text"]
            best_wav = None
            best_sr = sample_rate
            best_score = -1.0
            best_reason = "unverified"

            for attempt in range(3):
                seed = seed_base + c_idx * 31 + attempt * 1009
                wav, sr, _ = tts.infer(
                    ref_file=ref_audio,
                    ref_text=ref_text,
                    gen_text=chunk_text,
                    speed=speed,
                    nfe_step=nfe_step,
                    seed=seed,
                )
                wav_arr = np.asarray(wav, dtype=np.float32)
                if wav_arr.size == 0:
                    continue

                if whisper_model is None or not verify_whisper:
                    best_wav, best_sr, best_score, best_reason = wav_arr, sr, 1.0, "whisper_disabled"
                    break

                sf.write(tmp_chunk_wav, wav_arr, sr)
                transcript, _ = transcribe_audio(whisper_model, tmp_chunk_wav, word_timestamps=False)
                qa = check_chunk_transcript(chunk_text, transcript)
                if qa["score"] > best_score:
                    best_wav, best_sr, best_score, best_reason = wav_arr, sr, qa["score"], qa["reason"]
                if qa["ok"]:
                    break
                total_retries += 1
                print(
                    f"[F5] Chunk {c_idx + 1}/{len(chunks)} attempt {attempt + 1}/3 failed QA ({qa['reason']}); retrying with new seed...",
                    flush=True,
                )

            if os.path.exists(tmp_chunk_wav):
                os.remove(tmp_chunk_wav)

            if best_wav is None:
                raise RuntimeError(f"F5 produced empty audio for task {idx} chunk {c_idx + 1}")

            sample_rate = int(best_sr)
            worst_score = min(worst_score, max(0.0, best_score))
            audio_parts.append(best_wav)
            if c_idx < len(chunks) - 1:
                pause_s = para_pause_s if chunk["afterParagraph"] else sentence_pause_s
                audio_parts.append(np.zeros(int(sample_rate * pause_s), dtype=np.float32))

        joined = trim_edges(np.concatenate(audio_parts), sample_rate)
        sf.write(output_path, joined, sample_rate)
        duration_sec = len(joined) / float(sample_rate)

        whisper_words: list[dict[str, Any]] = []
        if whisper_model is not None:
            _, whisper_words = transcribe_audio(whisper_model, output_path, word_timestamps=True)
        word_timings = align_words_to_script(canonical_text, whisper_words, duration_sec)

        if timings_path:
            Path(timings_path).parent.mkdir(parents=True, exist_ok=True)
            with open(timings_path, "w", encoding="utf-8") as tf:
                json.dump(
                    {
                        "durationSec": round(duration_sec, 4),
                        "sampleRate": sample_rate,
                        "speed": speed,
                        "wordTimings": word_timings,
                        "qa": {
                            "chunks": len(chunks),
                            "retries": total_retries,
                            "worstScore": round(worst_score, 3),
                            "whisperAligned": whisper_model is not None,
                        },
                    },
                    tf,
                )

        print(f"[F5] Wrote {idx}/{len(tasks)}: {output_path} ({duration_sec:.2f}s, {len(word_timings)} words, retries={total_retries})", flush=True)


if __name__ == "__main__":
    try:
        run_batch(sys.argv[1])
    except Exception as exc:
        print(f"[F5] ERROR: {exc}", flush=True)
        traceback.print_exc()
        sys.exit(1)
