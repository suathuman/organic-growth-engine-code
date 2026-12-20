# ADR-019 — Visual Intelligence, evaluation and prompt learning (Extension 002)

Status: accepted (2026-11-28). Sources: `docs/research/visual-generation-research.md`, `docs/research/ai-moda-corpus.md`.

1. **Scene spec first.** Creative intent is a provider-neutral `SceneSpec`; route compilers emit text + params. Image→video
   prompts carry motion only. Negatives: Veo `negativePrompt` field; Higgsfield inline exclusions; Runway positive phrasing.
2. **Capability gate.** No route is SANDBOX/LIVE verified yet → compilation for production is refused; dry-run only. Higgsfield
   web-UI features (Cinema Studio presets, Soul ID, camera bodies) are NOT assumed to exist in the API until a model's API docs
   or a sandbox run show them (B2).
3. **VBench not installed.** setup.py requires CUDA, `evaluate.py` hard-codes cuda, Detectron2/FlashAttention are CUDA-only,
   weights ≈ 8.6 GB (VBench) and > 32 GB (VBench-2.0). We reimplemented the cheap, CPU-safe dimensions (temporal flicker,
   blur/sharpness, exposure clipping, cuts, palette distance) with pinned ffmpeg; DINO/CLIP/InsightFace/MUSIQ on MPS are the
   next candidates (license check of each weight first). Product fidelity, anatomy, prompt adherence and commercial suitability
   stay human (or explicitly labelled model) review — never a machine score.
4. **Product truth.** Original evidence must be real media; synthetic derivatives must be flagged and derived from the same
   product; synthetic bytes can never be product-claim evidence (DB triggers).
5. **Learning lab.** Versions are immutable; promotion benchmark→canary needs non-synthetic score wins without cost/success
   regressions; canary→active needs measured organic/commercial outcomes. Visual quality ≠ virality ≠ conversion.
6. **Corpus use.** Ai MODA prompts are mechanisms, not templates: they are re-expressed in our own words; generations are never
   republished; model/price/performance statements are hypotheses.
