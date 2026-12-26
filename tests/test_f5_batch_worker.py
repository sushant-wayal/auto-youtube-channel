import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "f5_batch_worker",
    Path("workers/voice-over-generation/src/lib/f5/f5_batch_worker.py"),
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Sentence chunking + paragraph break preservation
chunks = mod.split_sentences_with_breaks("First sentence. Second sentence!\n\nNew paragraph here.")
assert len(chunks) == 3, chunks
assert chunks[0]["afterParagraph"] is False
assert chunks[1]["afterParagraph"] is True
assert chunks[2]["afterParagraph"] is False

# 2. Whisper QA catches good, skipped, and repeated chunks
assert mod.check_chunk_transcript("Cache misses hurt latency badly", "Cache misses hurt latency badly")["ok"] is True
assert mod.check_chunk_transcript("Cache misses hurt latency badly", "Cache misses")["ok"] is False
assert mod.check_chunk_transcript(
    "Cache misses hurt",
    "cache misses cache misses cache misses",
)["ok"] is False

# 3. Word alignment keeps canonical script words (never Whisper text) and stays monotonic
aligned = mod.align_words_to_script(
    "PostgreSQL handles 10x load.",
    [
        {"word": "postgres", "start": 0.0, "end": 0.55},
        {"word": "handles", "start": 0.55, "end": 0.90},
        {"word": "ten", "start": 0.90, "end": 1.15},
        {"word": "times", "start": 1.15, "end": 1.45},
        {"word": "load", "start": 1.45, "end": 1.85},
    ],
    2.0,
)
assert [w["word"] for w in aligned] == ["PostgreSQL", "handles", "10x", "load."], aligned
assert all(aligned[i]["start"] <= aligned[i]["end"] for i in range(len(aligned)))
assert all(aligned[i]["end"] <= aligned[i + 1]["start"] for i in range(len(aligned) - 1))
assert aligned[0]["start"] == 0.0 and aligned[-1]["end"] <= 2.0

# 4. Edge-only dead-air trimming preserves internal pauses while removing leading/trailing silence
import numpy as np
raw = np.concatenate([
    np.zeros(2400, dtype=np.float32),
    np.full(1200, 0.2, dtype=np.float32),
    np.zeros(9600, dtype=np.float32),  # 0.40s internal paragraph pause
    np.full(1200, 0.2, dtype=np.float32),
    np.zeros(4800, dtype=np.float32),
])
trimmed = mod.trim_edges(raw, 24000, threshold_db=-45.0, pad_sec=0.05)
assert 14000 <= trimmed.size <= 14600, trimmed.size

# 5. Explicit checkpoint or non-OpenF5 model override passes through untouched
explicit = {"model": "F5TTS_v1_Base", "ckpt_file": "/tmp/custom.pt"}
assert mod.resolve_init_kwargs(explicit) == explicit
swivid = {"model": "F5TTS_v1_Base"}
assert mod.resolve_init_kwargs(swivid) == swivid

print("PASS: test_f5_batch_worker.py")
