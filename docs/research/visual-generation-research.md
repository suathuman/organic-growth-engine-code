<!-- Extension 002 §6/§8 research record, research subagent 2026-11-28; every fact carries its URL + [DOC]/[GUIDE]/[MKT]/[INF] label. Not live-tested. -->

# Research report: Prompt Compiler and visual-quality evaluation (sources read 2026-11-28)

**Labels used below.** [DOC] means documented behaviour or parameters (API docs, code, papers). [GUIDE] means official vendor prompting advice that is not a guaranteed behaviour. [MKT] means a vendor marketing claim the page does not substantiate. [INF] means my own inference.

**Load status of the sources.** All 9 sources loaded. Two needed a workaround:
- The ARRI page is only a landing page. I extracted the English handbook PDF locally with `pdftotext`.
- The VBench-2.0 GitHub page has no per-dimension method descriptions. I took those from the paper, arXiv 2503.21755.

I also read linked official pages: Google's first/last-frame, image-to-video and references pages, the VBench source code, the Higgsfield 4.0 guide, and the Higgsfield API help page.

---

## A. Prompt structure per vendor

### Google Veo / Gemini Omni (Vertex "Gemini Enterprise Agent Platform" docs)
Sources:
- Prompt guide: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/video-gen-prompt-guide
- Best practices: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/best-practice
- No page shows a "last updated" date. The model IDs listed are `veo-3.1-generate-001`, `veo-3.1-fast-generate-001`, `veo-3.1-lite-generate-001` (preview), `gemini-omni-1.2-flash` and `gemini-omni-1.1-flash-preview`.

**Components** [GUIDE]. The guide lists these, with no strict order. It says "You don't need to use all elements in every prompt."
1. Subject
2. Action
3. Scene/context: location, time of day, weather, period, atmosphere
4. Camera angle
5. Camera movement
6. Lens/optical effects
7. Visual style and aesthetics: lighting, tone/mood, artistic style, ambiance
8. Temporal elements: pacing, evolution, rhythm
9. Audio: SFX, ambient noise, dialogue

**Clarity** [GUIDE]. Be clear and direct, and use specific cinematic language. Example: "Low-angle close-up shot", "dimly lit" (best-practice page).

**One moment per clip** [GUIDE]. Keep a short video to one focused moment. Chaining several events in one prompt tends to give muddled output, so generate each event as a separate clip (best-practice page).

**Length.** No numeric limit is stated. The examples are multi-sentence paragraphs.

**Audio and dialogue syntax** [GUIDE]
- State clearly whether you want audio.
- Describe audio in separate sentences.
- Dialogue: put a colon after the speaker. Do not use quotation marks, so the words are not rendered as on-screen text. Examples: `A woman says: My name is Clara.`, `the man in the red hat says: Where is the rabbit?` (best-practice page and prompt guide).
- Full example: "A medium shot in a dimly lit interrogation room. The seasoned detective says: Your story has holes." It is followed by the informant's reply and ambient sounds (a ticking clock, rain).
- SFX examples: "the creak of a closet door", "water splashing in the background".
- Ambient examples: "the sounds of city traffic and distant sirens", "the quiet hum of an office".
- Voice can be described, e.g. "a voiceover with a polished British accent speaks in a serious, urgent tone".

**Negative prompts**
- [GUIDE] Do not write "no" or "don't" in the prompt. Describe the unwanted elements instead, e.g. `wall, frame`.
- [DOC] Veo has a separate `negativePrompt` string parameter on the image-to-video, first/last-frame and reference endpoints.
  - https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/generate-videos-from-an-image.md.txt
  - https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/generate-videos-from-first-and-last-frames
- No `negativePrompt` is listed for Gemini Omni.

**Image-to-video** [GUIDE] (best-practice page)
- Use a high-quality source image. It fixes character detail, lighting and style.
- Prompt for motion only. Do not re-describe what the image shows.
- Refer to the subject generically: "the subject", "she", "they".
- Direct one or more of three movement types: camera motion (e.g. "Slow dolly in on the subject."), subject animation, or environmental animation.

**Image-to-video parameters** [DOC]
- Veo input images: JPEG or PNG only, 1280x720 or larger recommended, 16:9 or 9:16. Other sizes "may be resized or centrally cropped". `resizeMode` is `crop` or `pad`.
- `durationSeconds`: 4, 6 or 8 (default 8).
- `aspectRatio`: 16:9 or 9:16.
- `resolution`: 720p (default) or 1080p. 4k is documented inconsistently (see F).
- `seed`: 0 to 4294967295. `sampleCount`: 1 to 4.
- `personGeneration`: `allow_adult` (default) or `disallow`.
- Gemini Omni: duration 3–15 s (preview models 3–10 s), resolution 360p/720p/1080p/4k, and `task: "image_to_video"`.

**First/last frame** [DOC]
- Veo REST takes `image` (first frame) plus `lastFrame`, with `veo-3.1-generate-001` or `veo-3.1-fast-generate-001`. The lite model is listed on the page but not in the REST section.
- Omni takes the frame instruction in the prompt text, e.g. "5 second, 9:16 video. Use the image as the first frame."

**Multi-reference consistency** [DOC]
- Source: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/generate-videos-from-references
- Veo `referenceImages` with `referenceType: "asset"` accepts up to 3 images of one person, character or product. No `style` type is documented.
- `veo-3.1-generate-001` returns only 8 s videos when subject images are used.
- Veo has no placeholder syntax: attach the images and describe the subject.
- For Omni, write the instruction in the text, e.g. "Use the image(s) as references to generate the video." Omni accepts PNG, JPEG, WebP, HEIC and HEIF.

**Character consistency without references** [GUIDE] (best-practice page)
- Define a named character with fixed traits: build, age, hair, facial structure, eyes, marks, and voice style.
- Paste that description unchanged into every scene prompt. Change only the action or setting.
- Reuse the same `seed` across scenes.

**Aspect-ratio guidance** [GUIDE]. 16:9 suits TV and YouTube wide scenics. 9:16 suits TikTok, Reels and Shorts, and tall subjects.

### Runway (Gen-4.5)
Source: https://academy.runwayml.com/guides/prompting-guide. No date is shown, only "© 2026". Gen-4.5 is the only model named.

**Templates** [GUIDE]
- Text-to-video: `[Camera] shot of [subject/object] [action] in [environment]. [Supporting component descriptions]`
- Image-to-video: `The camera [motion description] as the subject [action]. [Additional descriptions]`
- The page says order matters less than reducing ambiguity. Start simple, then add detail.

**What a text-to-video prompt must cover** [GUIDE]
- Visuals: subject appearance, environment, lighting, composition/framing, style.
- Motion: subject action, environmental motion, camera motion, motion style/timing, direction/speed.

**What an image-to-video prompt covers** [GUIDE]
- Almost entirely motion. Use general terms for characters and objects.
- Describe visuals only in four cases: a new element, a dramatic change from the start frame, a transformation, or an interaction between elements.

**Phrasing and length** [GUIDE]
- No negative-prompt field. "Describe what you want to see rather than what you don't want."
- Use concrete, observable wording and avoid contradictions.
- Avoid overly long, multi-paragraph prompts.

**Sequencing** [GUIDE]
- Write "X occurs, then Y occurs. Finally, Z occurs." or use rough timestamps such as `[00:01] X occurs.`
- Check that the sequence fits the chosen duration.

**Unwanted cuts** [GUIDE]. First raise the duration. If cuts persist, add "Continuous, seamless shot" and remove phrasing that implies cuts.

**Minimal motion** [GUIDE]. Use "The locked-off camera remains perfectly still" or "Minimal subject motion only."

**Keyframes** [GUIDE]
- In image-to-video the input image "acts as the first frame".
- For longer pieces: take the last frame (Use, then Use current frame), generate the next clip from it, and remove the duplicated frame when editing.
- For loops: the camera must start and end on the same frame, or use the Animate Frames app with the same image for both inputs.

**Input-image hygiene** [GUIDE]
- Artifacts such as blurry hands or faces get worse in video.
- Motion cues in the image (motion blur, dust, mid-action poses, directional lines) can override the prompt. Remove them first with text/image-to-image.

### Higgsfield (prompt level)
Prompt-level advice is in section B. Mechanisms relevant to the compiler:
- References are tagged `@image_1`, `Image 1` or `@video1`.
- An empty prompt plus a character and a location makes the tool compose the keyframe itself.
- Durations are segmented in the prompt ("0–4s, 4–9s, 9–15s").
- The model "averages" long descriptions, so the advice is numbered beats.

---

## B. Higgsfield specifics

**Versions** (help center, https://higgsfield.ai/creator-hub/help-center/tools/how-do-i-use-cinema-studio, no date). 4.0 is the default, and a selector switches versions.

**Version 2.5** [DOC/UI]
- Up to 3 Soul Cast characters from Elements.
- Post-generation Colorgrade: Color Temperature, Contrast, Saturation, Sharpness, Film Grain, Highlights, Exposure.
- No video upload.

**Version 3.0** [DOC/UI]
- Up to 9 references.
- The "reasoning engine" interprets the story, so start/end frames per shot are not required.
- Genres: General, Action, Horror, Comedy, Noir, Drama, Epic.
- Speed ramps: Linear, Auto, Flash In, Flash Out, Slow-mo, Bullet Time, Impact, Ramp Up.
- Audio (SFX, speech, music) is generated in the same pass.
- Video uploads up to 15 s.

**Version 3.5** [DOC/UI]
- Per shot: Camera, Lens, Focal length, Aperture.
- Global: Genre, Style, Lighting, Color Palette, Camera MoveSet Style (8 palettes, 10 MoveSet styles, 6 lighting presets).
- Elements: Characters, Locations, Props.
- A "Claude Chat AI Director" can split a script into shots with camera parameters. It does not start generation.

**Version 4.0 Director's Panel** [DOC/UI]
- Film Setup: 7 genres, era from the 60s to the 2020s, tempo from Single Shot to Chaotic.
- Camera:
  - Bodies: Modern, 35mm Film, 8mm Film, DV Camcorder.
  - Lenses: Clean Sharp, Anamorphic, Vintage Anamorphic, Warm Vintage, Halation Vintage.
  - Aperture: f/1.4 Wide Open, f/4 Moderate, f/11 Deep Focus.
  - Lens and aperture names are from https://higgsfield.ai/blog/cinema-studio-4-0-complete-guide (2026-10-27).
- Moves: "30+ presets". Only POV, Robot Arm, Pan Left, Dolly In and Helicopter Shot are named.
- Color: 50+ grading templates.
- Lighting: 6 presets (Silhouette, Practicals, Window, Overhead fall, Contre jour, Soft cross) or a custom setup for color, brightness, diffusion and angle.
- Emotion: the help center calls it a slider, the 4.0 guide calls it an "Emotion Wheel" (Hope, Anger, Joy, Trust, Fear, Surprise, Sadness, Disgust).
- Up to 50 references (images, videos, Soul Cast).
- Modes: References (new clip), Forward/Backward Extend (uploads up to 30 s), and Edit Video (regional edit of an object or face).
- Clips up to 30 s, output up to 1080p.

**Camera-control blog** (https://higgsfield.ai/blog/ai-video-camera-control, 2026-10-09) [GUIDE]
- The preset sets the "register" of the move. The prompt specifies the move itself.
- State speed, easing, path and end framing, with numbers. The examples use a pan of about 90°, a zoom field of view from 18° to 84°, an orbit radius of 2.5 m and a dolly lens height of 1.5 m.
- Name the move and exclude its neighbours: "NOT a dolly out" for a zoom, "No zoom, no pan drift, no push-in" for a tracking shot.
- Use UI settings wherever they exist, and keep the prompt for what the settings cannot express.
- Five move types get templates: Pan, Dolly, Zoom, Orbit, Tracking.
- There is no intensity control. Tempo is Auto, Chaotic, Dynamic, Calm or Single Shot.
- "Recreate" reruns a prompt for consistency.
- The panel is shared with Seedance 2.5, Kling 3.0, Veo 3.1 and WAN 3.0. Full presets are Cinema-Studio-specific.
- Up to 30 s, 1080p, 50 reference images.

**Cinema Studio 3.0 blog** (https://higgsfield.ai/blog/cinema-studio-3.0, 2026-06-30)
- Workflows [GUIDE]:
  - Cast character sheet (front, side, back views).
  - Location from text.
  - Empty-prompt keyframe composition.
  - Start frame plus `Image 1` (character) and `Image 2` (location).
  - Continuation from `@video1`.
  - Elements-only multi-character generation with no start frame.
  - Background swap: "In @video change location to @image_1".
  - A 15 s ad prompt split into 0–4, 4–9 and 9–15 s segments.
- Camera vocabulary is prompt-based: handheld tracking, low-angle side, over-the-shoulder, two-shot, static, drone, freeze frame, "360-degree orbital rotations", telephoto.
- [MKT] "physics accuracy", "holds every face consistent across cuts", "relights the subject accurately", "no manual masking", "same camera logic carries across all models". The title says "100+ prompts", but the page has about a dozen.

**Human-movement blog** (https://higgsfield.ai/blog/realistic-ai-human-movement, 2026-07-10) [GUIDE]
- Describe cause and effect, not appearance. Example: "the bat flexes at contact, his body follows through completely" instead of "He swings the bat".
- Use numbered beats, because the model averages one long description.
- Give each beat its own camera state: locked, handheld, tracking or crane.
- Use timestamped shots, e.g. "Shot 3 (3.0-5.5s, full sound, slow-mo on contact)".
- Contrast "two distinct physical registers with a clear transition".
- Name weight transfer explicitly (weight shifting "forward into the first step").
- Tie motion to the environment, e.g. cleats tearing dust.
- Add "Real inertia and force".
- Specify frame rates: "120fps" capture played at "24fps", and a "180-degree shutter" for motion blur.
- Lens changes the feel: 85mm for intimacy, 35–50mm handheld for action.
- The "35mm Film" body adds grain. "Vintage Spherical" adds softness and highlight bloom.
- Skin: "Natural sun-modeled skin, no glamour smoothing".
- Identity: Cast locks face, body type and clothing. Soul ID needs "20+ photos".
- No guidance on hands.

**API status**
- None of the four assigned Higgsfield pages mentions an API.
- A separate official help page (https://higgsfield.ai/creator-hub/help-center/integrations/what-is-the-higgsfield-api, published 2026-09-16, modified 2026-09-24) documents a separate API:
  - Hosted at api.higgsfield.ai, with keys from open.higgsfield.ai.
  - Prepaid USD balance, billed per second of video. An estimate endpoint exists, and failed generations are not billed.
  - 20 concurrent requests.
  - Catalog: Seedance, Kling, Wan, MiniMax, PixVerse, LTX, Grok, Ideogram, Recraft, Qwen, Soul 2, Soul Cinema, DoP and Marketing Studio Image.
  - That page does not list Cinema Studio, camera presets or Soul ID.
- The 4.0 guide does name an API route, `higgsfield/cinema-studio/4.0`. Its API limits are 30 images, 10 videos and 10 audio files (50 total), 4–30 s, and 480p or 720p only. The web app goes to 1080p.
- Developer docs index: https://docs.higgsfield.ai/docs/llms.txt (models are discovered per model at console.higgsfield.ai).
- Not documented anywhere I read: whether the named camera presets, lens/body/lighting presets, emotion wheel, Colorgrade or Soul ID training are API parameters. Treat these as web-UI-only until a model's own docs say otherwise.

---

## C. Lighting (ARRI Lighting Handbook)
Sources:
- Landing page: https://www.arri.com/en/learn/lighting/lighting-handbook
- English PDF (listed 2020-02-19, 7.5 MB): https://www.arri.com/resource/blob/83996/409091c612f371b0c68b41d9dcb636db/arri-lighting-handbook-english-data.pdf
- The PDF is the Fourth Edition, by Bill Holshevnikoff, © 2016, Ident. L5.0010196, April 2016.

**Quality** [DOC, craft guidance]
- Hard or soft is set by the physical size of the source, not its intensity.
- "Rule of Thumb: The larger the light source, the softer the light quality."
- Small source means a sharp shadow edge, "like that created by the sun". Large diffused source means a soft edge, "like that created by a cloudy day".
- Diffusion (frost, silk) becomes the new source. Frost on the barndoors softens slightly. A large silk, or a bounce off a white wall, ceiling or card, softens dramatically.
- Hard light is easy to control (barndoors) and gives dramatic shadows, but is unforgiving on faces. Soft light is forgiving, but its spill is hard to control. An egg crate or grid limits spill.
- Hard light may look unnatural in interiors such as "an office with four white walls and overhead fluorescent lighting".

**The four sources**
- **Key.** The primary source, which sets the hard or soft quality. On faces it reveals shape "through shadow form (modeling)". Position ranges from directly above the lens to completely behind the subject. For drama, confine the key to the subject. Let it spill onto the background for a less dramatic look.
- **Fill.** Ideally larger and diffused, to fill shadows "without producing a second, opposing shadow". "Think of your fill… as your visual mood indicator. The less fill light, the more dramatic the lighting." A hard fill gives an "unnatural double-shadow". Place it near the lens or opposite the key. Bouncing key spill into a white card gives a "soft, shadowless fill".
- **Separation / hair light.** Separates subject from background and brings out hair colour and texture. It can be as bright as the key. Position ranges from behind and above the subject to just outside the frame line, where it becomes a "side rim-light".
- **Background light.** Adds texture, colour and separation, and can support key direction and motivation (a window, etc.).

**Three-dimensional contrast** [DOC]. Useful as realism and evaluation vocabulary.
- One light on one object of one density gives three values: diffused value (true tone), specular highlight (always brighter than true tone, mirror image of the source, reveals shape and texture) and shadow (always darker, reveals form).
- Specular edge transfer: "The smoother the surface, the harder the edge transfer" (defines surface texture).
- Shadow edge transfer is "the primary indicator" of hard versus soft light.

**Colour** [DOC]
- Tungsten is 3,200K. HMI is about 5,600K and "approximates… raw sunlight".
- ARRI L-Series and SkyPanel LEDs are tunable from 2,800K to 10,000K.
- Full CTB can cut output by "as much as 85%".
- White-balance for the light falling on the subject area to keep skin tones accurate.
- Match gelled sources to the ambient light (fluorescent, retail, daylight).

**Exposure and depth of field** [DOC]
- Too much light forces f/8–f/11 and a deep depth of field.
- Less light allows f/2.0–f/2.8, shallow depth of field and selective focus, giving "more of a film look".

**Named setups (showcase)** [DOC; captions plus fixture lists]
- High-key white-background interview: Chimera lightbank key, LED "kicker on… cheek", 300W Fresnel on the background.
- Dramatic two-light interview: SkyPanel with a SnapGrid to stop spill onto white walls.
- Available light plus two daylight-balanced LoCasters as fill "for… face and eyes".
- In-studio "moonlit" scene: SkyPanel plus L5 for the moon, and 2 LoCasters at different colour temperatures for an "evening glow".
- Bounced L5 Fresnel for a "soft, natural-looking key".
- Hard light used effectively on darker skin tones.
- Reflective or black products: Chimera lightbank plus a white bounce card.
- Brimmed hats: one "large, soft source".

**Gaps.** The handbook gives no numeric lighting ratios (e.g. 2:1 or 4:1), no CRI targets, no named setups such as Rembrandt or butterfly, and no negative-fill guidance. Ratio vocabulary must come from elsewhere [INF].

**Prompt translation** [INF]
- Quality: "large soft source / bounced / diffused through silk" versus "small hard source, crisp shadow edges".
- Fill amount: "minimal fill, deep shadows" means low-key and dramatic. "Shadowless bounce fill" means commercial.
- Separation: "rim light separating subject from background".
- Colour temperatures: "3200K tungsten warm", "5600K daylight", "mixed colour temperatures".
- Reflections: "specular highlights revealing texture", "large softbox reflection on a glossy product".

---

## D. VBench and VBench-2.0

Repository: https://github.com/Vchitect/VBench
- Licence: Apache-2.0. Checked in three places: the `LICENSE` file ("Apache License, Version 2.0, January 2004"), the GitHub API (SPDX `Apache-2.0`), and setup.py (`license='Apache Software License 2.0'`).
- VBench-2.0 lives in the same repository and states no separate licence, so Apache-2.0 at repository level applies [INF].
- The models VBench downloads keep their own licences (CLIP, DINO, RAFT, GRiT and others). Not audited.
- Qwen2.5-7B-Instruct and LLaVA-Video-7B-Qwen2 are tagged apache-2.0 on Hugging Face.

### VBench (CVPR 2024; PyPI `vbench` 0.1.5, 01/2025)
Methods are from the paper (https://arxiv.org/html/2311.17982) and the source files in `vbench/*.py`.

| # | Dimension | What it measures | How it is computed |
|---|---|---|---|
| 1 | subject_consistency | Whether the subject looks the same throughout | DINO ViT-B/16 features. For t = 2..T, average ½(cos(d₁,dₜ) + cos(dₜ₋₁,dₜ)) |
| 2 | background_consistency | Whether the scene stays the same | Same formula with CLIP image features |
| 3 | temporal_flickering | Flicker in static scenes | Only videos RAFT judges static (`static_filter.py`). Mean `cv2.absdiff` between consecutive frames. Score = (255 − MAE)/255 |
| 4 | motion_smoothness | Physically smooth motion | Drop odd frames, re-interpolate with AMT-S, take MAE against the originals, score = (255 − MAE)/255. The code has an explicit CPU branch ("Do not resize in cpu mode") |
| 5 | dynamic_degree | Whether the video moves at all | RAFT flow on frames sampled at about 8 fps (`interval = round(fps/8)`). Per-frame mean of the top 5% flow magnitudes. Threshold `6.0*(scale/256)`. A video is dynamic if `round(4*count/16)` frames exceed it. Score = share of dynamic videos |
| 6 | aesthetic_quality | Composition, colour, art quality | LAION aesthetic predictor (CLIP ViT-L/14 plus the linear head `sa_0_4_vit_l_14_linear.pth`). 0–10 scale normalised to 0–1, averaged over frames |
| 7 | imaging_quality | Distortion: noise, blur, over-exposure | MUSIQ trained on SPAQ (pyiqa). Frames resized to 512 on the short or long side. Score/100, averaged |
| 8 | object_class | Requested object is present | GRiT detection, share of frames |
| 9 | multiple_objects | All requested objects co-occur | GRiT, share of frames with every object present |
| 10 | human_action | Requested action occurs | UMT (Kinetics-400) on 16 frames. Top-5 predictions with logit > 0.85 |
| 11 | color | Object colour matches the prompt | GRiT dense captions on frames where the object is present |
| 12 | spatial_relationship | Left/right and top/bottom relations | Rule-based on GRiT boxes (T2I-CompBench style), with IoU checks |
| 13 | scene | Scene matches the prompt | Tag2Text caption compared with the prompt's scene |
| 14 | appearance_style | Style matches the prompt | CLIP frame-to-style-text similarity |
| 15 | temporal_style | Camera or temporal style matches | ViCLIP video-to-text similarity |
| 16 | overall_consistency | General video-text alignment | ViCLIP video-to-text similarity |

**Custom videos.** `--mode=custom_input` supports only these six dimensions with your own videos and prompts: subject_consistency, background_consistency, motion_smoothness, dynamic_degree, aesthetic_quality and imaging_quality. The rest are tied to `VBench_full_info.json` prompts.

**Requirements** [DOC]
- Python version: not stated for VBench.
- torch ≥ 2.0 ("or any other PyTorch version with CUDA<=12.1").
- `setup.py` raises at install time if `torch.cuda.is_available()` is false, or if CUDA is not 11.6, 11.7, 11.8 or 12.1. A source install on a Mac will therefore fail as written. A PyPI wheel may not run setup.py [INF].
- `evaluate.py` hard-codes `torch.device("cuda")`. The `VBench` class itself takes a `device` argument, commented "cuda or cpu".
- Detectron2 (needed for the GRiT dimensions) works "only with CUDA 12.1 or 11.X".
- Pins: `numpy<2`, `transformers==4.33.2`, `timm<=1.0.12`, plus `pyiqa`, `decord` and `openai-clip`.
- Apple Silicon and MPS: not mentioned anywhere. CPU: not officially supported, apart from the device argument and the CPU branch in motion_smoothness.

**Weight sizes.** Measured by HTTP HEAD on the URLs in `vbench/utils.py`; nothing was downloaded.

| Weight | Size | Used by |
|---|---|---|
| DINO ViT-B/16 | 327 MB | subject_consistency |
| CLIP ViT-B/32 | 337 MB | background_consistency, appearance_style |
| CLIP ViT-L/14 | 889 MB | aesthetic_quality (plus the small LAION head) |
| RAFT models.zip | 78 MB | dynamic_degree, temporal_flickering static filter |
| AMT-S | 11 MB | motion_smoothness |
| MUSIQ-SPAQ | 103 MB | imaging_quality |
| GRiT | 398 MB | object_class, multiple_objects, color, spatial_relationship |
| UMT-L16 | 578 MB | human_action |
| Tag2Text Swin | 4.27 GB | scene |
| ViCLIP | 1.63 GB | temporal_style, overall_consistency |

Total about 8.6 GB. The six custom-input dimensions need roughly 1.75 GB.

### VBench-2.0 (released 03/2025; custom videos 05/2025; paper arXiv 2503.21755)
- Code: https://github.com/Vchitect/VBench/tree/master/VBench-2.0
- 18 dimensions in 5 categories. Each category score is the mean of its dimensions.
- Methods below are from the paper.

**Human Fidelity**
- **Human Anatomy.** YOLO-World detects persons, hands and faces. Three ViT-B anomaly classifiers flag defects. Score = % of frames with no flag.
- **Human Identity.** RetinaFace detects faces. ArcFace compares each face to the first frame's face.
- **Human Clothes.** Multi-question VQA with LLaVA-Video-7B on outfit consistency.

**Creativity**
- **Diversity.** 20 videos per prompt. VGG-19 style (Gram) and content feature diversity.
- **Composition.** VQA on unusual combinations of species or actions.

**Controllability**
- **Dynamic Spatial Relationship.** VQA: does the object move to the instructed position?
- **Dynamic Attribute.** VQA on start state, end state and whether the change happened (colour, size, texture).
- **Motion Order Understanding.** A VLM captions actions in order, then an LLM checks the order.
- **Human Interaction.** VLM description judged by Qwen2.5-7B. Pre-filtered to exactly two people.
- **Complex Landscape.** VLM caption plus LLM judgment on long landscape prompts.
- **Complex Plot.** Five plot points matched in order, stopping at the first miss.
- **Camera Motion.** CoTracker-v2 point tracks plus direction heuristics for 9 move types (e.g. pan left moves points right).

**Commonsense**
- **Motion Rationality.** Redundant VQA questions catch "fake" motion, e.g. eating where the food does not change.
- **Instance Preservation.** A detector fine-tuned from Qwen2.5-VL-3B checks for merging, splitting, appearing or vanishing. Binary per video.

**Physics**
- **Mechanics, Thermotics, Material.** VQA using visual cues GPT-4o generates from the prompt, after an initial-state pre-filter. Mechanics covers gravity, buoyancy and stress. Thermotics covers phase changes. Material covers colour mixing, hardness, combustion and solubility.
- **Multi-View Consistency.** SIFT keypoints, FLANN matching and RANSAC measure feature stability while the camera moves. RAFT estimates camera speed to set the frame gap.

**Custom videos.** Supported for only five dimensions: Human_Anatomy, Human_Identity, Human_Clothes, Diversity and Multi-View_Consistency.

**Requirements** [DOC]
- Python 3.10 (conda).
- torch 2.5.1, torchvision 0.20.1, torchaudio 2.5.1 built for cu118, plus CUDA 11.8 and GCC (authors used 11.2).
- FFmpeg 4.x, FlashAttention 2.7.2.post1, mmcv 2.2.0, with a manual patch raising `mmcv_maximum_version` to 2.3.0 in mmdet/mmyolo.
- FlashAttention and mmcv-cu118 effectively rule out Apple Silicon and CPU [INF; not stated].
- GPU memory is not stated. Running all 18 dimensions on one GPU is "not recommended". Up to 8 GPUs, one dimension per GPU.

**Weights**
- `pretrained/` contains LLaVA-Video-7B-Qwen2, Qwen2.5-7B-Instruct, YOLO-World, anomaly_detector, arcface and raft_model, fetched by a `download.sh` per model folder.
- Sizes are not stated in the repository. Hugging Face repository totals: Qwen2.5-7B-Instruct 15.24 GB, LLaVA-Video-7B-Qwen2 16.07 GB. Expect more than 32 GB in total.
- Inference: a 7B model in bf16 needs roughly 16 GB or more of VRAM [INF].

### Usable without a GPU or cheaply reimplementable [INF unless noted]
- **temporal_flickering.** Pure numpy/OpenCV: mean absolute difference between consecutive frames, scored (255 − x)/255. The static gate can be replaced by OpenCV Farneback flow, or by DIS flow with a top-5% magnitude threshold. Runs trivially on CPU.
- **dynamic_degree.** Same recipe with Farneback or DIS flow instead of RAFT. RAFT-small also runs on CPU or MPS, slowly. Reuse the code's thresholds, sampling at about 8 fps and using the top-5% mean.
- **motion_smoothness.** AMT-S is only 11 MB and the code has a CPU path. A cheaper proxy: interpolate the dropped frames with RIFE, or with a flow-warped average, and take the MAE.
- **subject_consistency and background_consistency.** DINO ViT-B/16 (327 MB) and CLIP ViT-B/32 run fine on Apple MPS or CPU at a few frames per second (via the HF or open_clip ports). Low-cost alternatives: DINOv2-small, SigLIP.
- **aesthetic_quality.** CLIP ViT-L/14 plus a linear head. Heavy-ish but CPU/MPS feasible on sampled frames.
- **imaging_quality.** pyiqa MUSIQ runs on CPU and is MPS-capable (pyiqa is pure PyTorch).
- **Human Identity (2.0).** InsightFace (RetinaFace plus ArcFace) runs on CPU via onnxruntime, and it is cheap. Very relevant for UGC character consistency.
- **Multi-View Consistency (2.0).** SIFT, FLANN and RANSAC are pure OpenCV on CPU. Only the camera-speed step uses RAFT, and Farneback can replace it.
- **Camera Motion (2.0).** CoTracker can run on CPU slowly. Cheap proxy: Lucas-Kanade tracks plus a homography or affine decomposition into pan, tilt, zoom and roll.
- **Not cheap: GPU-bound.** All VQA and LLM dimensions (Clothes, Composition, Dynamic Attribute/Spatial, Motion Order, Interaction, Landscape, Plot, Motion Rationality, Physics), Instance Preservation, Tag2Text scene, GRiT (Detectron2), UMT and ViCLIP. You could substitute a hosted VLM judge, but scores would then not be comparable to VBench numbers.

---

## E. Consolidated vocabulary

**Shots and angles** (Google prompt guide; Higgsfield 3.0 blog)
- Google: eye-level, low-angle, high-angle, bird's-eye/top-down, worm's-eye, Dutch/canted, extreme close-up, close-up, medium, full/long, wide/establishing, over-the-shoulder, POV. Google notes "some advanced angles are not officially supported".
- Higgsfield: two-shot, low-angle side, freeze frame.

**Movements**
- Google: static/fixed, pan, tilt, dolly, truck, pedestal, zoom (the camera itself doesn't move), crane, aerial/drone, handheld/shaky cam, whip pan, arc shot.
- Runway: handheld, natural camera shake, whip pan, pushes in, zooms out, crash zoom, "aggressive, sweeping horizontal arc", locked-off.
- Higgsfield:
  - Pan, Dolly, Zoom, Orbit, Tracking, POV, Robot Arm, Helicopter Shot, 360° orbital rotation.
  - Speed ramps: Linear, Flash In/Out, Slow-mo, Bullet Time, Impact, Ramp Up.
  - Tempo: Auto, Chaotic, Dynamic, Calm, Single Shot.
- VBench-2.0 Camera Motion covers 9 move types (pan/tilt/zoom family). The exact list is in the paper.

**Lens, optics and camera body**
- Google: wide-angle, telephoto, shallow depth of field/bokeh, deep depth of field, lens flare, rack focus, fisheye, vertigo effect (dolly zoom).
- Higgsfield:
  - Lenses: Clean Sharp, Anamorphic, Vintage Anamorphic, Warm Vintage, Halation Vintage, Vintage Spherical.
  - Aperture: f/1.4, f/4, f/11.
  - Bodies: Modern, 35mm Film, 8mm Film, DV Camcorder.
  - Focal lengths 85mm and 35–50mm, frame rates 120fps/24fps, 180° shutter.
- ARRI: f/2.0–2.8 gives shallow focus and a "film look". f/8–11 gives deep focus.

**Lighting**
- Google: soft morning sunlight, overcast daylight, moonlight, warm fireplace glow, flickering candlelight, pulsating neon, Rembrandt, film noir, high-key, low-key, volumetric, backlighting, golden hour, dramatic side lighting.
- Higgsfield presets: Silhouette, Practicals, Window, Overhead fall, Contre jour, Soft cross.
- ARRI: key, fill, separation/hair light, side rim-light, background light, kicker, bounce card, silk, frost, lightbank/softbox, egg crate/grid, spill, motivated light, 3200K tungsten, 5600K daylight/HMI, 2800–10,000K tunable LED, CTB, mixed colour temperature, "moonlit" with an evening glow, high-key white background.

**Style and realism cues**
- Runway: natural lighting, handheld documentary film style, raw indie film aesthetic, low budget realism, observational feel, "Continuous, seamless shot".
- Google: photorealistic, cinematic. Pacing: slow-motion, time-lapse.
- Higgsfield:
  - Skin: "Natural sun-modeled skin, no glamour smoothing".
  - Physics: "Real inertia and force", weight transfer, cause and effect (e.g. "the bat flexes at contact").
  - Grain: film grain from the 35mm body, highlight bloom from Vintage Spherical.
- ARRI materials (texture and gloss cues): specular highlight, specular edge transfer ("smoother surface, harder edge transfer"), shadow edge transfer, true tone/diffused value. Reflective or black products: large soft source plus a white bounce card.
- Fabric-specific cues: none of the sources gives explicit fabric or cloth vocabulary. The closest are VBench-2.0 Human Clothes (consistency) and Material (physics).

**Audio** (Google): "[speaker] says: [line]" with no quotes, "voiceover with [accent] speaks in a [tone] tone", SFX sentences, ambient sentences.

---

## F. Contradictions and unknowns

1. **Higgsfield API scope.**
   - The 4 assigned Higgsfield pages and the API help page never mention a Cinema Studio API.
   - The 4.0 guide (2026-10-27) names `higgsfield/cinema-studio/4.0`, limited to 480p/720p, 4–30 s and 30 images + 10 videos + 10 audio. The web app goes to 1080p with 50 references.
   - The API help page lists Soul Cinema and DoP, but not Cinema Studio.
   - Unknown whether camera, lens, lighting and emotion presets are exposed as API parameters.
2. **Higgsfield limits by version.** The 3.0 blog and help center say 15 s uploads for 3.0/3.5 and 9 references for 3.0. The camera-control blog says 30 s and 50 references, which matches 4.0. The emotion control is a "slider" in the help center and an "Emotion Wheel" in the 4.0 guide.
3. **Higgsfield move names.** The help center says "Pan Left". The 4.0 guide adds "Dolly in". The full list of 30+ presets is published nowhere I read.
4. **Higgsfield negative phrasing.** Higgsfield's examples use explicit exclusions ("NOT a dolly out", "No zoom, no pan drift"). Google says do not use "no" or "don't". Runway says to describe what you want. The compiler should emit exclusions only for Higgsfield-routed models, and use Veo's `negativePrompt` field instead of inline negation [INF].
5. **Re-describing the subject in image-to-video.** Google and Runway say motion only and no re-description. Higgsfield names references explicitly (`@image_1`). Google's character-consistency advice (paste the full description) applies to text-to-video multi-scene prompts, not image-to-video.
6. **Veo 4k.** Documented inconsistently: "Veo 3.1 Preview only" in one place, `veo-3.1-generate-001` only in another, and a "Veo 3 models only" resolution note that conflicts with the 3.1-only model list.
7. **Veo `generateAudio` and `enhancePrompt`.** Neither appears on any page I read. Audio on/off appears to be prompt-driven ("clearly state whether you want audio").
8. **Veo durations.** 4/6/8 s generally, but 8 s only with reference images on `veo-3.1-generate-001`. Omni: 3–15 s, 3–10 s on preview models (the first/last-frame page says 3–10).
9. **Veo lite model.** `veo-3.1-lite-generate-001` is listed as supporting first/last frame but is absent from the REST example.
10. **Dates.** No Google page shows a last-updated date. The Runway page has no date and names only Gen-4.5.
11. **ARRI coverage.** The handbook lacks numeric ratios, CRI, Rembrandt/butterfly/loop setups and negative fill. The "ratio" vocabulary in a compiler must come from elsewhere. Google uses "Rembrandt lighting" without defining it.
12. **VBench compute and CPU.** CPU/MPS support is never stated. Install-time CUDA checks and the hard-coded `cuda` in `evaluate.py` contradict the `device` argument documented as "cuda or cpu" and the CPU branch in motion_smoothness. VBench-2.0 GPU memory and weight sizes are not stated; the sizes in section D are my HEAD/Hugging Face measurements.
13. **VBench-2.0 identity models.** The repository acknowledges "Insightface". The paper names RetinaFace and ArcFace, which InsightFace provides, so this is consistent but worded differently.
14. **Licences.** The repository is Apache-2.0, but third-party evaluator weights are not audited (Tag2Text, GRiT, UMT, ViCLIP, YOLO-World, DINO). Check these before any commercial use.
15. **VBench scores on product/fashion video.** VBench-1 aesthetic and imaging scores are generic, from LAION and MUSIQ on SPAQ phone photos. They were not validated for hyperreal product, fabric or skin rendering [INF].

**Supporting files** (scratchpad, not deliverables):
- <scratchpad>/arri/flow.txt (ARRI handbook text)
- <scratchpad>/vb/ (VBench README, setup.py, requirements.txt, dimension source files)

Other sources:
- Higgsfield API search lead: https://wavespeed.ai/blog/ai-workflows/higgsfield-cinema-studio-review/ (third-party, not relied on)
- https://docs.higgsfield.ai/docs/llms.txt
- https://higgsfield.ai/blog/cinema-studio-4-0-complete-guide