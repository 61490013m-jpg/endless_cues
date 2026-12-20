// The hidden audio window (audio.html) ↔ the main process's cue engine.
import { contextBridge, ipcRenderer } from 'electron';
import type { ChainValue, EqValue, SweepValue } from '../../core/audio/chain';
import type { AutomationValue } from '../../core/audio/lanes';
import type { MatrixRow, settingsOf as routingOf } from '../../core/audio/routing';
import type { DuckRule } from '../../core/audio/kinds';
import type { LtcCmd } from '../../core/timecode/transport';
import type { TC, Rate } from '../../core/timecode/timecode';
import type { LanePoint } from '../../core/show/types';

/** A file's bytes as they arrive over IPC (a Buffer sent from main arrives as a Uint8Array), or an ArrayBuffer. */
type Bytes = Uint8Array<ArrayBuffer> | (ArrayBuffer & { buffer?: undefined });
/** A place in a file to hold a loop between, in seconds. */
type Span = { start: number; end: number };
/** What a sound has of its own: its eq and sound design, and outputs of its own (a matrix, or the audition pair). */
export interface Own { eq?: EqValue | null; chain?: ChainValue | null; audition?: number; outputs?: MatrixRow[] }
/** One rule of the ducker, as the host sends it (core/audio/kinds.ts duckRules). */
export type DuckerRule = Partial<Omit<DuckRule, 'keys' | 'range'>> & { keys?: (string | undefined)[]; range?: string };

/** One strip of the mic rig as the audio window builds it (app/audio/rig.ts): core/audio/mics.ts's strip, its voice
 *  looked up (`chain`, `eq`) and its front's settings worked out (`front`: mics.frontOf). */
export interface RigStrip { id: string; channel: number; bus: string; level: number; pan: number; mute: boolean; mix: number; ceiling: number;
  front: Record<string, number | boolean>; voice: string; chain?: ChainValue | null; eq?: EqValue | null;
  /** the voice's output gain (dB: its level match), on the wet side only */
  gain?: number }

/** What the host tells the audio window, by `op` (app/audio/audio.ts says what each does). */
export interface AudioCommands {
  play: { key: string; url?: string; gainDb?: number; from?: number; loop?: boolean; exact?: boolean; bus?: string; mic?: { input?: string; channel: number }; own?: Own; rate?: number; preservePitch?: boolean;
    envelope?: LanePoint[] | null; pan?: number; automation?: AutomationValue | null; speech?: [number, number][] };
  move: { key: string; to: number; region?: Span | null; sync?: { at: number; lead?: number; xf?: number; blend?: string } };
  fade: { key: string; db: number; secs?: number; range?: string; shape?: number[] };
  cut: { key: string; at: number };
  stop: { key: string };
  pause: { key: string };
  resume: { key: string; t?: number | null };
  seek: { key: string; t: number };
  loop: { key: string; on: boolean };
  region: { key: string; start: number; end: number } | { key: string; start?: null; end?: null };
  rate: { key: string; rate: number; secs?: number };
  others: { key: string; db: number; secs?: number };
  design: { key: string; chain?: ChainValue | null; eq?: EqValue | null };
  lanes: { key: string; envelope?: LanePoint[] | null; pan?: number; automation?: AutomationValue | null };
  sweep: { key: string; to: SweepValue | null; secs: number };
  ir: { file: string; bytes: Bytes };
  decode: { url: string; file: string; bytes: Bytes };
  keep: { urls: string[] };
  peaks: { file: string; bytes: Bytes; bins?: number };
  pcm: { file: string; bytes: Bytes };
  probe: { files: { file: string; url: string }[] };
  where: { keys?: string[] };
  devices: Record<string, never>;
  sink: { id?: string; fallback?: boolean };
  stopAll: Record<string, never>;
  master: { gain?: number };
  masterDb: { db?: number; secs?: number | null };
  limiter: { on?: boolean };
  bus: { name: string; db: number; secs?: number };
  buses: { list?: { id: string; db?: number; out?: number; reverb?: number; delay?: number }[] };
  duck: { bus?: string; db: number; secs?: number; range?: string };
  ducker: { rules?: DuckerRule[] | null };
  monitor: { on?: boolean; out?: number; db?: number };
  outputs: { trims?: Record<string, number>; use?: number[] };
  fx: Partial<ReturnType<typeof routingOf>['fx']>;
  midi: { bytes?: number[]; port?: string; events?: { bytes: number[]; at: number }[] };
  record: { on?: boolean };
  ltc: Omit<LtcCmd, 'op'>;
  'ltc-in': { on?: boolean; input?: string; channel?: number };
  // the mic rig (app/audio/rig.ts): the whole rig each time; `secs`: how long a level or a mix takes to move there
  mics: { on?: boolean; input?: string; strips?: RigStrip[]; secs?: number };
  // the rig's takes (app/audio/audio.ts): Record each strip's input raw (and the rig out); Replay files into the strips
  'mics-rec': { on?: boolean; keys?: string[] };
  'mics-replay': { on?: boolean; files?: { strip: string; url: string }[]; loop?: boolean; region?: { start: number; end: number } | null };
  // USB DMX (core/light/usb.ts): a universe's newest levels, and its interface let go of (it is opened by the host
  // calling the window's `dmxOpen`, not by a command: app/main/host.ts says why)
  dmx: { id: number; levels: Uint8Array | number[] };
  'dmx-close': { id: number };
}
export type AudioOp = keyof AudioCommands;
export type AudioCommand = { [K in AudioOp]: { op: K } & AudioCommands[K] }[AudioOp];

/** What the audio window says, by `type`. */
export interface AudioEvents {
  ready: {};
  duration: { file: string; secs: number };
  missing: { file: string };
  decoded: { file: string; secs: number; error?: string };
  mode: { key: string; exact: boolean };
  ended: { key: string };
  error: { key: string; url: string; detail?: string };
  where: { key: string; t: number; at: number };
  devices: { list: { id: string; label: string }[]; inputs: string[]; inputIds?: string[]; current: string | { type: 'none' } };
  sink: { id: string | undefined; ok: boolean; detail?: string; fallback: boolean };
  outputs: { channels: number };
  outch: { ch: number[] };
  monitor: { on: boolean; wanted?: boolean; out?: number; channels: number; detail?: string };
  ir: { file: string; secs: number; error?: string };
  pcm: { file: string; rate?: number; samples: Float32Array | null; error?: string };
  peaks: { file: string; bins: number | undefined; peaks: number[] | null; rms?: number[] };
  rec: { rate: number; at: number; pcm: Uint8Array };
  recording: { rate: number };
  'midi-ports': { inputs: string[]; outputs: string[]; error: string };
  'midi-in': { port: string; bytes: number[]; at: number };
  ltc: { key: string; ok: boolean; detail?: string };
  'ltc-in': { ok: boolean; detail?: string };
  // the mic rig's input: open (with its channels), or not (and why); `lost`: it was open and has gone
  // (`missing`: the strips on a channel the device does not give: they have no input)
  'mics-input': { ok: boolean; label: string; channels?: number; detail?: string; lost?: boolean; missing?: string[] };
  // a take's samples, a quarter of a second of one track (`key`: a strip's id, or 'out'), and `done` when the last have come
  'mics-rec': { key?: string; rate?: number; pcm?: Uint8Array; done?: boolean };
  // a replay that could not start (`ok` false), or that has ended and given the strips back their inputs
  'mics-replay': { ok: boolean; ended?: boolean; detail?: string };
  'tc-in': { frame: { tc: TC; rate: Rate }; at: number };
  'dmx-usb': { id: number; state: 'open' | 'failed' | 'lost'; detail?: string };
  operror: { op: string; key: string; detail: string };
  // (`stalled`: it says it is running and its clock has stopped, a dead output that gave no error; `moving`: its clock goes again)
  // (`late`: still not running a while after a change of output: what the change left, not the pause it makes)
  ctx: { state: AudioContextState | 'stalled' | 'moving'; error?: true; late?: true };
  level: { monitor: number | null; ducking: boolean; ducked: string[]; db: number; channels: { peak: number; rms: number }[]; buses: Record<string, number>; outs: number[];
    cues: Record<string, number>; voices: number; limiting: boolean;
    /** the mic rig's strips: what came in (dBFS), what went to the bus (dBFS) and the most taken off (dB, ≤ 0) */
    mics?: Record<string, { in: number; out: number; gr: number; dry?: number; wet?: number }>;
    /** the native engine's (docs/specs/18-native-audio.md): buffers the device played that it never filled, since it
     *  started; frames a streamed sound had nothing decoded for, since it started; the busiest buffer since the last
     *  level, as a share of the buffer's own time */
    xruns?: number; starved?: number; load?: number };
}
export type AudioEventType = keyof AudioEvents;
export type AudioEvent = { [K in AudioEventType]: { type: K } & AudioEvents[K] }[AudioEventType];

const bridge = {
  onCmd: (fn: (cmd: AudioCommand) => void) => ipcRenderer.on('audio-cmd', (_e, cmd: AudioCommand) => fn(cmd)),
  report: (event: AudioEvent) => ipcRenderer.send('audio-event', event),
};
contextBridge.exposeInMainWorld('cueAudio', bridge);

/** What the audio window has of the app: `window.cueAudio`. */
export type CueAudioBridge = typeof bridge;
declare global { interface Window { cueAudio: CueAudioBridge } }
