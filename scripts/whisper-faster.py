#!/usr/bin/env python3
"""WHISPER_CMD="python3 scripts/whisper-faster.py" — needs: pip install faster-whisper
Model via IRIS_WHISPER_MODEL (default tiny). Prints transcript only."""
import os, sys
from faster_whisper import WhisperModel
model = WhisperModel(os.environ.get("IRIS_WHISPER_MODEL", "tiny"), device="cpu", compute_type="int8")
segments, _ = model.transcribe(sys.argv[-1])
print(" ".join(s.text.strip() for s in segments).strip())
