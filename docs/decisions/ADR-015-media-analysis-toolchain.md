# ADR-015 — Media analysis toolchain (scene / OCR / transcript)

Status: accepted (2026-11-28)

## Decision
- Pinned, project-local tools via pixi (conda-forge), data on the SSD: **ffmpeg 8.1.2** (scdet scene detection, silencedetect,
  drawtext for fixtures), **tesseract 5.5.4** (Apache-2.0), **whisper.cpp 1.9.3** (MIT). Homebrew binaries are never used by the
  worker (it takes `--bin`), so results are reproducible and recorded with tool versions.
- Speech model: **ggml-small** (multilingual, sha256 `1be3a9b2…987b`, verified against the Hugging Face LFS pointer; MIT weights).
  ggml-base (`60ed5bc3…2efe`) was tried first and rejected: on the same fixture it produced different words across runs.
- Hook timing uses energy-based audio onset (silencedetect), not whisper offsets (observed: speech at 500 ms reported as 0 ms).
- ffmpeg conda-forge build is GPL-2.0+: acceptable because it runs as a separate CLI process and is never linked/redistributed.
  CI gate `scripts/native-licenses.py` fails on missing/denied licenses, unreviewed strong-GPL packages and model hash drift.
- Machine output is stored as research_segments (visual/ocr/transcript/audio) with reviewer `machine:…` and coverage PARTIAL_AV;
  FULL_AV_REVIEW needs an independent review.

## Measured on synthetic ground truth (REFERENCE_TESTED)
Cuts 1500/3500 ms → detected 1520/3520 ms (+1 frame at 25 fps, ±60 ms tolerance). OCR spans within one 500 ms sample.
Audio onset 503 ms vs 500 ms. Transcript: "changes colour in water" correct; synthetic-voice "jacket" misheard ("decade").
Not yet measured: real Reels (music under speech, stylized/animated captions, fast cuts, transitions/dissolves).
