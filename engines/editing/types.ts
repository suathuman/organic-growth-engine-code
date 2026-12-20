import type { EdlLabel } from './label.js';
import type { Aspect, EditPlatform, Style, Transition } from './specs.js';
import type { MusicTrack, MusicLicense } from './music.js';

export interface Objective {
  style: Style; targetDurationS: number; platform: EditPlatform; hookWindowS: number; captionsFromSpeech: boolean;
  aspect?: Aspect;                       // default: platform default (youtube_long → 16:9, others 9:16)
  musicTrack?: MusicTrack; sfx?: boolean;  // sfx default: style default
  headline?: string; cta?: string;       // simple motion graphics: text pop-in inside the safe zone
  reframe?: 'auto' | 'crop' | 'blur_pad';
  watermarkPolicy?: 'exclude' | 'allow_flagged';  // flagged sources are NEVER auto-cropped; default: excluded from planning
  seed?: number;
  minSourceGapS?: number;
  /** AI result shots: every EDL shot cut from one of these source sha256s gets the burned-in "Dramatisation" plate (label.ts) */
  dramatisationLabel?: { aiSourceShas: string[] };
}

export interface ShotScore { total: number; motion: number; sharp: number; subject: number; sat: number; steady: number; faceFrac: number }
export interface Reframe { mode: 'crop' | 'blur_pad'; srcW: number; srcH: number; zoom: number; scaledW: number; scaledH: number; cropX: number; cropY: number; centre: { cx: number; cy: number; basis: 'face' | 'saliency' | 'centre' }; visibleAreaFrac: number }
export interface Colour { lumaBefore: number; satBefore: number; brightness: number; contrast: number; saturation: number; lumaAfterEst: number }
export interface EdlShot {
  id: string; role: 'main' | 'a_roll' | 'b_roll';
  source: string; sourceSha: string; srcStartS: number;
  tlStartFrame: number; frames: number;                 // segment on the timeline incl. half of each adjacent transition
  transitionOut: { kind: Transition; frames: number } | null;
  reframe: Reframe; colour: Colour; score: ShotScore | null; hasSpeech: boolean;
}
export interface DialoguePiece { source: string; sourceSha: string; srcStartS: number; durS: number; tlStartS: number }
export interface Cue { startS: number; endS: number; text: string; lines: string[] }
export interface SfxEvent { kind: 'hit' | 'whoosh'; atS: number; gainDb: number }
export interface PlannedCut { frame: number; t: number; kind: Transition; beatT: number | null; beatErrMs: number | null }
export interface Decision { step: string; detail: string }
export interface Edl {
  schema: 'oge.edl.v1';
  objective: Omit<Objective, 'musicTrack'> & { musicTrackId: string | null };
  platform: EditPlatform; aspect: Aspect; width: number; height: number; fps: number; totalFrames: number; durationS: number;
  specStatus: 'UNVERIFIED';
  shots: EdlShot[]; cuts: PlannedCut[];
  dialogue: DialoguePiece[]; captions: Cue[]; headline: { text: string; startS: number; endS: number }[];
  music: { trackId: string; path: string; startS: number; gainDb: number; duckDb: number; fadeOutS: number; bpm: number | null; license: Partial<MusicLicense> | null } | null;
  sfx: SfxEvent[];
  audio: { targetLufs: number; truePeakDbtp: number };
  export: { videoCodec: 'libx264'; profile: 'high'; pixFmt: 'yuv420p'; crf: number; maxrateKbps: number; audioKbps: number; faststart: true; maxBytes: number };
  beat: { bpm: number; phaseS: number; beatCount: number; synced: boolean } | null;
  safeZone: { left: number; top: number; right: number; bottom: number };
  watermarkFlags: { source: string; flagged: boolean; detail: string }[];
  decisions: Decision[]; warnings: string[];
  /** burned-in Dramatisation plate over the AI shots (null/absent = none planned) */
  label?: EdlLabel | null;
}
