/**
 * The show host: everything that must outlive the operator's screen.
 *
 * It lives in the main process and owns the open show (ShowDocument), the cue
 * engine playing it, the hidden audio window that makes the sound, the mixer
 * and the modules. The window the operator looks at is only a view: it sends
 * commands (`cmd`) and is pushed state. Reloading it, or its renderer
 * crashing, changes nothing that is sounding. If the audio window itself dies
 * a new one is made and the engine forgets what was playing, so the next GO
 * works.
 *
 * `cmd(c)` is the one door: the window, the OSC control module and the web
 * remote all come through it, so they cannot disagree about what GO means.
 * docs/specs/02-architecture.md has the picture.
 */
import * as dgram from 'dgram';
import type { BrowserWindow as Win, IpcMain, IpcMainEvent, Screen, WebContents } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { CueEngine } from '../../core/engine/cue-engine';
import { wavPeaks, wavPeaksLater } from '../../core/engine/waveform';
import * as show from '../../core/show/show';
import { ShowDocument } from '../../core/show/document';
import * as cueTypes from '../../core/show/cue-types';
import * as osc from '../../core/net/osc';
import * as midi from '../../core/net/midi';
import type { MidiMessage } from '../../core/net/midi';
import type { PlayoutMessage } from '../../core/net/playout';
import * as networkCue from '../../core/net/network-cue';
import type { HubFrom, HubReply, MonitorEntry } from '../../core/net/hub';
import type { TrustRecord } from '../../core/show/trust';
import type { ToolContext, ToolInput } from '../../core/assistant/tools';
import type { Place } from '../../core/ui/places';
import { createHub } from '../../core/net/hub';
import { oscTriggers, firedBy } from '../../core/net/triggers';
import { createStage } from './stage';
import { mediaKind } from '../../core/video/stage';
import { createLighting } from '../../core/light/lighting';
import { choosePort, portLabel } from '../../core/light/usb';
import type { SerialPortInfo, UsbKind } from '../../core/light/usb';
import type { UsbDmx } from '../../core/light/output';
import type { LightCmd } from '../../core/light/lighting';
import * as oscCommands from '../../core/net/commands';
import { createTransport } from '../../core/timecode/transport';
import type { LtcCmd } from '../../core/timecode/transport';
import type { createAssistant, AssistantView } from '../../core/assistant/assistant';
import type { Cue, CueList, CueType, ImportedFrom, Modules, Region, ShowDoc } from '../../core/show/types';
import type { Problem } from '../../core/show/show';
import type { FieldChange, Change } from '../../core/show/diff';
import type { ChangeView } from '../../core/show/take';
import type { TriggerRow } from '../../core/show/triggers';
import type { EngineCue } from '../../core/engine/cue-engine';
import type { AppConfig } from './main';
import type { importQlab } from '../../core/import/qlab';
import { triggersOf, clockDue } from '../../core/show/triggers';
import { t, tn, english, inSentence } from '../../core/i18n/i18n';
import { createLostFiles } from '../../core/audio/lost-files';
import type { LostWhy } from '../../core/audio/lost-files';
const MODULES: ModuleDef[] = [require('./modules/osc-control') as typeof import('./modules/osc-control'), require('./modules/lighting-desk') as typeof import('./modules/lighting-desk'), require('./modules/web-remote') as typeof import('./modules/web-remote'), require('./modules/show-feedback') as typeof import('./modules/show-feedback'), require('./modules/backup-link') as typeof import('./modules/backup-link')];

const TICK_MS = 100;
import type { ChainValue, EqValue } from '../../core/audio/chain';
import { tempoMap, editTempo, MIN_CONFIDENCE } from '../../core/audio/tempo';
import type { TempoIn } from '../../core/audio/tempo';
import { findLoops } from '../../core/audio/loops';
import type { FoundLoop } from '../../core/audio/loops';
import * as clipboard from '../../core/show/clipboard';
import { views as changeViews } from '../../core/show/take';
import { outsideChange } from '../../core/show/outside';
import { describe as describeChanges } from '../../core/show/diff';
import * as templates from '../../core/show/templates';
import * as routing from '../../core/audio/routing';
import * as kinds from '../../core/audio/kinds';
import * as micsModel from '../../core/audio/mics';
import { TakeWriter, takeDir, readTake, listTakes } from '../../core/audio/takes';
import * as Chain from '../../core/audio/chain';
import * as cartOf from '../../core/show/cart';
import * as sections from '../../core/show/sections';
import * as backups from '../../core/show/backups';
import { collect, collectedText, reaim } from '../../core/show/collect';
import { atomicWrite } from '../../core/show/versions';
import * as versionStore from '../../core/show/versions';
import { applyOps } from '../../core/show/ops';
import * as showTemplates from '../../core/show/show-templates';
import { PlayLog, CSV_HEAD, csvLine, toCsv } from '../../core/engine/playlog';
import { ShowLog, bareLines } from '../../core/log/show-log';
import { createGoGuard } from '../../core/engine/go-guard';
import * as showCheck from '../../core/show/check';
import * as rigCheck from '../../core/rig/check';
import type { CheckItem } from '../../core/rig/check';
import * as runFrom from '../../core/engine/run-from';
import * as rigDevices from '../../core/rig/devices';
import { createRig } from './rig-service';
import { spawn as spawnChild } from 'child_process';
import { createAudioRouter, createNativeAudio, engineOf } from './native-audio';
import type { AudioEngine, Spawn } from './native-audio';
import type { RigCommand } from './rig-service';
import type { StageCommand } from './stage';
import * as trust from '../../core/show/trust';
/** The outputs a rehearsal may want held back (Tools ▸ Hold Back …). */
const OVERRIDES = [{ id: 'osc', label: 'OSC out' }, { id: 'midi', label: 'MIDI out' }, { id: 'timecode', label: 'Timecode out' }, { id: 'dmx', label: 'DMX out' }];
/** An output's name as a person reads it, in the app's language (the title bar's chip, the menu, the monitor's why). */
// i18n: an output that can be held back for a rehearsal (short: a chip in the title bar)
const outLabel = (id: string) => ({ osc: t('OSC out'), midi: t('MIDI out'), timecode: t('Timecode out'), dmx: t('DMX out') } as Record<string, string>)[id] || id;
const AUDIO_EXT = /\.(wav|aiff?|aifc|caf|mp3|m4a|aac|flac|ogg|opus)$/i;
const MIDI_EXT = /\.(mid|midi|smf)$/i;
import * as os from 'os';
import { progressOf, cleanLimits } from '../../core/audio/curves';
import * as deviceWatch from '../../core/audio/device-watch';
import type { WatchEvent, WatchState } from '../../core/audio/device-watch';
import { wavCopyOf } from '../../core/audio/pcm-container';
const MUSIC_SECS = 30;            // a sound added with no bus chosen: this long or longer goes on the Music bus
const PEAK_BINS = 1600, PEAK_DETAIL = 8000;      // a waveform's slices: for a strip, and for one that is zoomed into

// ── the host's commands: what `cmd` takes, by `op` ──────────────────────
/** Any command may name a cue, by id or by number, and say who sent it (`from`: 'osc', 'web-remote', 'midi', …). */
type CueNamed = { id?: string | null; number?: string | null; from?: string; sender?: string };
type Bar = 'bar' | 'beat';
/** Where new cues go: after a cue, inside a group, at the end of a list, on a cart's button. */
type Placing = { after?: string | null; before?: string | null; parent?: string | null; list?: string | null; cell?: string | null };
type ImportOptions = Placing & { copy?: boolean; bus?: string | null; busOf?: Record<string, string | null>; more?: Record<string, { loop: boolean }> };
interface Commands {
  // transport
  go: { list?: string | null };
  panic: { hard?: boolean };
  reset: {};
  pause: {}; resume: {}; toggle: {};
  stop: { fade?: boolean };
  'playlist-next': { id: string };
  fadeall: { secs?: number };
  playhead: { id: string | null };
  move: { step: number };
  sequence: { step: number };
  release: {};
  list: { name: string };
  jump: { number: string };
  load: { secs?: number };
  seek: { id: string; t: number; on?: Bar };
  fadeto: { id: string; t: number; secs?: number; on?: Bar };
  prepare: { id: string };
  'mark-here': { id: string };
  arm: { id: string };
  'tempo-find': { ids?: string[] | null; again?: boolean };
  'loops-find': { id: string };
  'tempo-edit': { id: string; edit: Parameters<typeof editTempo>[1] & { do?: string } };
  'tempo-of': { file?: string };
  fire: {};
  start: {};
  loop: { id: string; region?: Parameters<CueEngine['toggleHold']>[1]; free?: boolean };
  hold: {};
  lights: { on: boolean };
  mode: { mode: string };
  // editing
  edit: { ops: Parameters<ShowDocument['edit']>[0]; label?: string };
  'clip-copy': { ids: string[]; cut?: boolean };
  'clip-info': {};
  'clip-paste': { after?: string; before?: string; parent?: string };
  'clip-props': { ids: string[]; keys: string[] };
  retarget: { id: string; path: string };
  template: { type?: string; clear?: boolean };
  undo: {}; redo: {};
  import: ImportOptions & { paths: string[] };
  // the mixer
  bus: { name: string; db: number; commit?: boolean };
  level: { id: string; db: number };
  master: { db: number; commit?: boolean };
  device: { id: string; label?: string };
  'audio-engine': { engine: string };
  'fade-from-target': {};
  'revert-fade': {};
  // the network and MIDI
  'net-test': { patch: string; text?: string };
  'net-send': { patch?: string | null; text: string };
  'net-monitor': { since?: number; beats?: boolean };
  'net-clear': {};
  'osc-learn': { ms?: number };
  'osc-learn-cancel': {};
  'hold-all': {};
  record: { on?: boolean };
  relink: { dir: string };
  'midi-send': { text: string };
  'midi-learn': { ms?: number };
  'midi-learn-cancel': {};
  'media-unused': {};
  'media-clean': {};
  peaks: { file: string; detail?: boolean };
  // versions
  versions: {};
  /** `over`: write over a change made to show.json outside the app (what it held is kept as a version first);
   *  `asking: false`: never put the question about such a change (an agent's save): refused instead */
  save: { note?: string; over?: boolean; asking?: boolean };
  'save-version': { note?: string; over?: boolean; asking?: boolean };
  /** show.json changed outside the app: what changed comes into the show (the person's choice; outside.ts) */
  'reload-disk': {};
  revert: {};
  unset: { path: string };
  'compare-version': { id: string; other?: string | null };
  'restore-version': { id: string };
  // proposals, the assistant, pointing
  accept: { id?: string | null; keys?: string[] };
  reject: { id?: string | null; keys?: string[] };
  ask: { text: string; helper?: boolean };
  point: { target: string; cue?: string | null; say?: string };
  pointed: { id: number; ok?: boolean; why?: string; instead?: string };
  'assistant-reset': {};
  'assistant-config': { config?: Record<string, unknown> };
  'turn-on': {};
  override: { what: string; on?: boolean };
  // the mic rig as it is now (not the show): every mic muted at once, or one strip changed by a hand (Show mode too)
  'mics-mute-all': { on?: boolean };
  'mics-set': { strip: string; voice?: string; mute?: boolean; level?: number; mix?: number; secs?: number };
  // the voice designer (Edit mode; docs/specs/19-mics.md "Designing a voice"): a voice heard live on one mic as it is
  // changed; nothing in the show changes until it is saved (with the voice operations)
  'mics-design': { strip?: string; voice?: string; close?: boolean };
  'mics-design-set': { chain?: unknown; eq?: unknown; gain?: number; mix?: number; ab?: 'voice' | 'dry'; base?: string };
  'mics-design-source': { source: 'live' | 'take'; take?: string; track?: string; start?: number; end?: number };
  'mics-design-match': {};
  // an Edit-mode change to a strip in the show: what a cue had changed of those settings is let go of, so the show's is heard
  'mics-clear': { strip: string; keys: string[] };
  // the mic rig's takes: Record (each mic raw, and the rig out, into the show folder) and Replay (a take into the strips)
  'mics-record': { on?: boolean };
  'mics-replay': { on?: boolean; take?: string; loop?: boolean };
  backups: {};
  'backup-now': {};
  'restore-backup': { name: string };
  'run-from': { preview?: boolean };
  check: {};
  'log-tail': { since?: number };
  playlog: { last?: number };
  'settings-import': { file: Parameters<typeof showTemplates.settingsOps>[0] };
  'prop-files': { device: string; options?: Record<string, unknown> };
  'agent-guide': {};
  'import-seen': {}; 'file-seen': {}; 'import-report': {}; 'added-seen': {};
  state: {};
}
/** A command of the host's own, by its op. */
type OwnCommand = { [K in keyof Commands]: { op: K } & Omit<CueNamed, keyof Commands[K]> & Commands[K] }[keyof Commands];
/** The Lights view's commands (core/light/lighting.ts `cmd`). */
type LightCommand = Omit<LightCmd, 'op'> & { op: `light-${string}` };
/** Every command `cmd` takes: the window's, OSC control's, the web remote's, the modules' and the menus'. */
export type HostCommand = OwnCommand | ((StageCommand | RigCommand | LightCommand) & CueNamed);
export type HostOp = HostCommand['op'];
/** What a command answers: `{ error }` when it is refused, otherwise what that op says (an IPC payload to the window). */
export type HostResult = { error?: string; [field: string]: any };
/** The ops whose answer may come later: they wait for the audio window, a device, a person or a model (a refusal comes at once). */
type LaterOp = 'tempo-find' | 'loops-find' | 'osc-learn' | 'midi-learn' | 'media-clean' | 'ask' | 'device-ask' | 'rig-check' | 'import' | 'point' | 'rig-scan';
/** The native engine's mic rig input, as its ring has done since it was opened (docs/specs/19-mics.md "Where it
 *  runs"): frames dropped and repeated to keep in step with the output, times it ran dry, times it was moved at once
 *  (a backlog let go), frames lost to a full ring, and the buffer its device gives. */
export interface MicsCounts { dropped: number; repeated: number; dry: number; jumps: number; overflow: number; buffer: number }
/** What the audio window says (app/audio/audio.ts `report`), by `type`. */
export type AudioEvent =
  | { type: 'ready' }
  | { type: 'duration'; file: string; secs: number }
  | { type: 'mode'; key: string; exact: boolean }
  | { type: 'decoded'; file: string; secs?: number; error?: string }
  | { type: 'ir'; file: string; secs?: number; error?: string }
  | { type: 'missing'; file: string }
  | { type: 'ended'; key: string }
  | { type: 'where'; key: string; t: number; at: number }
  | { type: 'error'; key: string; detail?: string; url?: string }
  | { type: 'devices'; list: AudioDevice[]; inputs?: unknown[]; inputIds?: string[]; current?: string | { type: 'none' } }
  | { type: 'sink'; id: string; ok: boolean; detail?: string; fallback?: boolean }
  | { type: 'outputs'; channels: number }
  | { type: 'outch'; ch?: number[] }
  | { type: 'midi-ports'; inputs?: string[]; outputs?: string[]; error?: string }
  | { type: 'midi-in'; bytes: number[]; port?: string; at?: number }
  | { type: 'tc-in'; frame: Parameters<Transport['ltcIn']>[0]; at?: number }
  | { type: 'ltc'; ok: boolean; key?: string; detail?: string }
  | { type: 'ltc-in'; ok: boolean; detail?: string }
  | { type: 'mics-input'; ok: boolean; label: string; channels?: number; detail?: string; lost?: boolean; missing?: string[] }
  | { type: 'mics-rec'; key?: string; rate?: number; pcm?: Uint8Array; done?: boolean }
  | { type: 'mics-replay'; ok: boolean; ended?: boolean; detail?: string }
  | { type: 'dmx-usb'; id: number; state: 'open' | 'failed' | 'lost'; detail?: string }
  | { type: 'rec'; rate: number; at?: number; pcm: ArrayBufferView }
  | { type: 'recording'; rate: number }
  | { type: 'operror'; op: string; key?: string; detail?: string }
  | { type: 'ctx'; state?: string; error?: unknown; late?: unknown }
  | { type: 'level'; monitor?: number | null; db?: number; channels: Meter[] | null; buses: Record<string, number>; outs?: number[]; ducking?: boolean; ducked?: string[]; limiting?: boolean; voices: number; cues?: Record<string, number>; mics?: Record<string, { in: number; out: number; gr: number; dry?: number; wet?: number }>; micsInput?: MicsCounts | null; xruns?: number; starved?: number; load?: number }
  | { type: 'pcm'; file: string; samples: Float32Array; rate: number; error?: undefined }
  | { type: 'pcm'; file: string; samples: null; rate?: number; error: string }
  | { type: 'peaks'; file: string; bins?: number; peaks?: number[] | null; rms?: number[] }
  | { type: 'monitor'; on?: boolean; wanted?: boolean; out?: number; channels?: number; detail?: string };
/** One output channel's meter: its peak and its loudness, in dB. */
export interface Meter { peak: number; rms: number }
/** An output the audio window can play to. */
export interface AudioDevice { id: string; label?: string }
/** What the host tells the audio window (app/audio/audio.ts `onCmd`), by `op`. */
export interface AudioCommand { op: string; [field: string]: unknown }
type Transport = ReturnType<typeof createTransport>;
type Assistant = ReturnType<typeof createAssistant>;
/** A waveform: its slices' peaks, and their loudness when it was read here. */
interface Peaks { peaks: number[]; rms: number[] | null }
/** What was found of a sound's tempo (null: no steady pulse, or it could not be read). */
type Found = ReturnType<typeof tempoMap> | null;
/** Someone waiting for the next message to arrive (a MIDI or OSC "learn"), with the timer that gives up on it. */
interface Learner<T> { resolve: (v: T | null) => void; timer: ReturnType<typeof setTimeout> }
/** What the host knows of the running app, apart from the show: the audio window's reports, the mode, what was said. */
interface HostRun {
  /** the mic rig: its input as the audio window last said, every strip muted at once (a hand on the rig), the strips' meters */
  micsInput?: { ok: boolean; label: string; channels?: number; detail?: string; missing?: string[] } | null; micsMuted?: boolean; micsReplay?: { name: string; loop: boolean; strips: string[] } | null; micMeters?: Record<string, { in: number; out: number; gr: number }>; micsCounts?: MicsCounts | null;
  audioReady: boolean; devices: AudioDevice[]; device: string; deviceOk: boolean; deviceDetail: string;
  level: Meter[] | null; busPeaks: Record<string, number>; limiting: boolean;
  mode: string; notice: { text: string; at: number; until: number } | null; muted: boolean;
  outputs: number;
  midi: { inputs: string[]; outputs: string[]; error: string };
  inputs?: unknown[]; inputIds?: string[]; outPeaks?: number[]; outCh?: number[]; channels?: Record<string, number>;
  ducking?: boolean; ducked?: string[]; duckOn?: boolean; voices?: number; cuePeaks?: Record<string, number>;
  monitorPeak?: number | null; monitor?: { on: boolean; wanted: boolean; out: number };
  ltcIn?: string;
  imported?: ImportReport | ImportedFrom | null;      // (the report as the import made it, or as the show keeps it: File ▸ Import Report…)
  /** show.json changed outside the app and not read in (agents are not let in): what changed, for the line that says so */
  outside?: { what: string; at: number } | null;
  added?: { at: number; items: { id: string; name: string; kind: string | null; why: string; bus: string; loop: boolean; template: boolean }[] } | null;
  point?: (PointAt & { id: number; at: number }) | null;
}
/** What came across from another program's file (core/import/qlab.ts `report`). */
type ImportReport = ReturnType<typeof importQlab>['report'];
/** What `cmd(c)` returns for that command. */
export type ResultOf<C extends { op: string }> = C extends { op: LaterOp } ? HostResult | Promise<HostResult> : HostResult;

// ── modules (app/main/modules/*.js): each is { id, name, summary, fields, create } ──
type Hub = ReturnType<typeof createHub>;
/** A place in the window to ring (core/ui/places.ts), with what is said beside it and the cue it is about. */
export type PointAt = Place & { say?: string; cue?: string | null };
/** The window's answer to a place pointed at: rung, or why not (and what it did instead). */
interface Pointed { ok: boolean; why: string; instead?: string }
/** A sound the engine is playing, as `active()` lists it (with its loop regions held and armed). */
type ActiveSound = Extract<ReturnType<CueEngine['active']>[number], { holding: unknown }>;
/** Cues with no target whose default name says what they do (cue-types.ts defaultName): the list's Target column shows it. */
const DOES = new Set(['device', 'midi', 'midifile', 'timecode', 'light', 'mics', 'script', 'text', 'camera', 'mic']);
/** A pending change (core/show/diff.ts), whichever kind it is. */
type AnyChange = { kind: string; id?: string; path?: string; label?: string; text?: string; from?: unknown; to?: unknown; count?: number; fields?: FieldChange[] };
/** A row of the cue list as the window draws it. */
export interface Row { id: string; depth: number; parent: string | null; type: string; number: string; name: string; notes: string; color: string }
/** A cue as the window is sent it: without its beat grid (`beats`, `downbeats`: the engine's business), saying whether it has one. */
export type ViewCue = Cue & { hasGrid?: boolean; children?: ViewCue[] };
/** The show as the window is sent it. */
export type ViewDoc = Omit<ShowDoc, 'lists'> & { lists: (Omit<CueList, 'cues'> & { cues: ViewCue[] })[] };
/** A bus of the show's mixer. */
type Bus = ShowDoc['settings']['audio']['buses'][number];
/** One change to the show (core/show/ops.ts), as `document.edit` takes them. */
type EditOp = Parameters<ShowDocument['edit']>[0][number];
/** What the modules are given of the host (`host` in each module's `create`). */
export interface HostApi {
  cmd: <C extends HostCommand>(c: C) => ResultOf<C>;
  snapshot: (full?: boolean) => HostState;
  notice: (text: string, ms?: number) => void;
  showId: () => string;
  remoteKey: () => string;
  /** told after each state push; returns how to stop being told */
  onPush: (fn: () => void) => () => void;
  /** told each command once it is done */
  onCmd: (fn: CmdListener) => () => void;
  supports: (what: string) => boolean;
}
type CmdListener = (c: HostCommand, result: HostResult | Promise<HostResult>) => void;
/** Where the playhead was before a command, and is after it (a module that follows what is done: backup-link). */
export interface Playhead { playhead: string | null }
/** One of a module's settings, as Settings ▸ Integrations draws it. */
export interface ModuleField { key: string; label: string; kind: string; options?: readonly string[]; placeholder?: string; [more: string]: unknown }
/** How a module is doing, as its row says it: the web remote's addresses (`urls`), a desk's steps to set it up (`setup`). */
export interface ModuleStatus { ok: boolean; text: string; urls?: string[]; setup?: string }
/** What a module is made with. */
export interface ModuleContext { log: (line: string) => void; changed: () => void; host: HostApi; net: Hub; failed: (id: string, why: string) => void }
/** A module's settings, from the show's `modules` (each module reads its own fields). */
export type ModuleConfig = Record<string, any> & { enabled?: boolean };
/** A module started for the open show. */
export interface ModuleInstance {
  start(config: ModuleConfig): void;
  stop(): void;
  status(): ModuleStatus;
  onState?(): void;
  onCommand?(c: HostCommand, result: HostResult | Promise<HostResult>, before: Playhead, after: Playhead): void;
  /** the lighting desk: a Light cue to fire; why it could not be (or null) */
  onLight?(cue: EngineCue): string | null | undefined;
}
export interface ModuleDef {
  id: string; name: string; summary: string; details?: string; needsInput?: boolean;
  fields: readonly ModuleField[];
  /** the lighting desk's kinds of desk (a patch whose `device` is one of these is the desk's address) */
  KINDS?: Record<string, { label: string }>;
  create(o: ModuleContext): ModuleInstance;
}

export interface HostOptions {
  BrowserWindow: typeof Win;
  ipcMain: IpcMain;
  getConfig: () => AppConfig;
  saveConfig: (change: Partial<AppConfig>) => void;
  log: (line: string) => void;
  smoke?: boolean;
  net?: boolean;
  /** a test run on this computer's own sound, MIDI and serial ports (a driven session started with --hardware) */
  devices?: boolean;
  assistant?: Assistant | null;
  trash?: ((file: string) => Promise<void>) | null;
  screen?: Screen | null;
  userDir?: string | null;
  /** the native audio engine's program (docs/specs/18-native-audio.md); null: there is none */
  nativeBinary?: string | null;
  /** how it is started (a test's fake; child_process.spawn otherwise) */
  spawnNative?: Spawn;
  /** a question put to the person (main.ts `ask`: a dialog, or a test run's answers): the place of the button pressed */
  ask?: ((o: { type?: 'warning' | 'question'; message: string; detail?: string; buttons: string[]; defaultId?: number; cancelId?: number }) => number) | null;
}

function createHost({ BrowserWindow, ipcMain, getConfig, saveConfig, log, smoke = false, net = false, devices = false, assistant = null, trash = null, screen = null, userDir = null, nativeBinary = null, spawnNative = spawnChild, ask = null }: HostOptions) {
  // A show with no folder yet is journalled whole in this computer's settings folder (core/show/document.ts), and
  // offered back the next time the app starts if it never reached a folder: a crash, or a power cut, in the first
  // hour of work on a new or an imported show loses nothing. (The show the app starts on is one such.)
  const untitledJournal = userDir ? path.join(userDir, 'untitled.unsaved.json') : null;
  let document = new ShowDocument({ journalFile: untitledJournal });
  /** A show started from something (a QLab workspace): it, as it came in, kept as the first version when the show is
   *  first saved to a folder. */
  let startedAs: { doc: ShowDoc; note: string } | null = null;
  let clip: ReturnType<typeof clipboard.take> | null = null;     // the cue clipboard: kept here, not with the show, so a paste can land in another show
  let rev = 0;                      // bumps whenever the document changes
  let audioWin: Win | null = null;
  let pushPending = false;
  let ticker: ReturnType<typeof setInterval> | undefined;
  // ── the show log (core/log/show-log.ts): what happened as the show ran, in the show's logs folder, one file a sitting ──
  const showLog = new ShowLog({ version: require('../../package.json').version });
  let goFrom = '', startFrom = '';  // who sent the GO, or what started a cue, while the engine is told (its own GO and START lines carry it)
  const FROM: Record<string, string> = { osc: 'OSC control', 'osc-command': 'an OSC show command', 'web-remote': 'the web remote', midi: 'a MIDI show command', msc: 'MIDI Show Control', backup: 'the main computer', hotkey: 'its hotkey', cart: 'the cart', assistant: 'the assistant', remote: 'a remote' };
  const fromText = (f?: string, sender?: string) => (f ? `${FROM[f] || String(f)}${sender ? ` (${sender})` : ''}` : 'this window');
  // double-GO protection, whichever way a GO or a trigger arrives (core/engine/go-guard.ts)
  const goGuard = createGoGuard({ now: () => Date.now(), secs: () => document.doc.settings.go.doubleGoProtection });
  /** A cue started by something other than GO (its trigger, a cart, a remote): the same trigger again within the
   *  double-GO time is a bounce, and ignored. `how`: what started it, said in the log ("OSC /sm/thunder"). */
  function startBy(id: string, how: string, key = how) {
    const c = engine.byId.get(id);
    if (!c) return false;
    if (!goGuard.trigger(`${key} · ${id}`, how)) { showLog.add('ignored', `${how} for ${c.number || c.name || id} again within ${document.doc.settings.go.doubleGoProtection} s: not started`, { cue: c.number }); return false; }
    startFrom = how;
    try { engine.start(id); } finally { startFrom = ''; }
    return true;
  }
  /** Each of the engine's lines, as the show log has it. */
  function engineLine(l: string) {
    const t = String(l).trim();
    if (/^GO /.test(t)) return showLog.add('go', `${t}${goFrom ? ` · from ${goFrom}` : ''}`);
    if (/^START /.test(t)) return showLog.add(startFrom ? 'trigger' : 'cue', `${t}${startFrom ? ` · by ${startFrom}` : ''}`);
    if (/^MISSING FILE/.test(t)) return showLog.add('error', t);
    if (/^STOPPED a loop|: no track|cannot|not a place|could not/i.test(t)) return showLog.add('warning', t);
    return showLog.add('cue', t);
  }
  const nameOf = (key: string) => { const c = engine.byId.get(key); return c ? `${c.number ? `${c.number} ` : ''}${c.name || c.id}` : String(key); };
  const dbText = (d: unknown) => (Number(d) <= -60 ? 'silence' : `${Number(d) > 0 ? '+' : ''}${Math.round(Number(d) * 10) / 10} dB`);
  const mixLevels = new Map<string, number>();        // bus -> the level a Mix cue has taken it to (until Reset, or a hand on its knob)
  // the mic rig as it is now: what Mics cues (and a hand in Show mode) have changed, strip by strip, over the show's
  // own settings (core/audio/mics.ts Live). Reset puts voices, levels and mixes back and keeps every mute; Panic, Fade
  // All and Stop never touch it: a performer's mic is never cut, or opened, by them. `state.micsMuted` (Mute all) is
  // the operator's hand: only they lift it.
  let micsLive: micsModel.Live = {};
  let micsBy: Record<string, string> = {};        // strip -> who last changed it as it is now ("cue 4.5", "hand")
  let micsSent = '';
  // The voice designer: one mic heard through a voice being made, whatever its own voice is (`sendMics` puts the
  // draft on it). Knob turns are here, not the show's: Save is an edit (voice.add or voice.set), leaving asks first.
  // `heard`: the last few seconds of the mic's dry and wet RMS, for its level match.
  interface MicsDesign {
    strip: string; base: string; chain: ChainValue | null; eq: EqValue | null; gain: number; mix: number; ab: 'voice' | 'dry';
    source: 'live' | 'take'; take: { dir: string; name: string; track: string; start: number; end: number; secs: number } | null;
    match: { diff: number; gain: number } | null; heard: { dry: number[]; wet: number[] };
  }
  let micsDesign: MicsDesign | null = null;
  const DESIGN_HEARD = 90;           // (about three seconds of the level event's readings)
  function sendMics(secs = 0) {
    const m = micsModel.cleanMics(document.doc.settings.mics, document.doc.settings.audio.buses).mics;
    micsLive = micsModel.livePruned(micsLive, m.strips.map((x) => x.id));        // (a strip removed takes what was changed on it)
    const live = micsModel.applyChanges(m.strips, Object.values(micsLive)).strips;
    const d = micsDesign;
    const strips = m.on ? live.map((x) => {
      const base = { id: x.id, channel: x.channel, bus: x.bus, level: x.level, pan: x.pan, mute: x.mute || !!state.micsMuted, ceiling: x.ceiling, front: micsModel.frontOf(x) };
      // (the mic being designed on: the draft, or the dry mic while A/B is on dry, the voice still running to be measured)
      if (d && d.strip === x.id) return { ...base, voice: `design:${d.base || 'new'}`, chain: d.chain, eq: d.eq, mix: d.ab === 'dry' ? 0 : d.mix, gain: d.gain };
      const v = micsModel.voiceOf(x.voice, m);
      return { ...base, mix: x.mix, voice: v ? x.voice : '', chain: v ? v.chain || null : null, eq: v ? v.eq || null : null, gain: v ? v.gain || 0 : 0 };
    }) : [];
    const key = JSON.stringify([m.on, m.input, strips]);
    if (key === micsSent) return;
    // (to whichever engine makes the sound: the audio window's Web Audio rig, or the native engine's, which runs each
    // strip in the device's own callback, docs/specs/19-mics.md "Where it runs")
    micsSent = key;
    if (!m.on) { state.micsInput = null; state.micMeters = {}; if (micsTake) micsRecord(false); if (state.micsReplay) audioCmd({ op: 'mics-replay', on: false }); }
    audioCmd({ op: 'mics', on: m.on, input: m.input, strips, secs });
  }
  /** A change to the rig as it is now, not to the show (a Mics cue; a hand on a strip in Show mode). */
  function changeMics(changes: micsModel.MicChange[], secs: number, why: string) {
    const m = document.doc.settings.mics;
    for (const c of changes) {
      const s = m.strips.find((x) => x.id === c.strip) || m.strips.find((x) => x.name === c.strip);
      if (!s) { showLog.add('error', `${why}: there is no mic “${c.strip}”`); continue; }
      showLog.add('cue', micsModel.changeText({ ...c, strip: s.id }, m));
      micsBy[s.id] = why;
    }
    micsLive = micsModel.liveAfter(micsLive, changes, m.strips);
    sendMics(secs);
    schedulePush();
  }
  // Record: each mic's input, raw, and what the rig sends, into the show folder (core/audio/takes.ts). The audio
  // window sends the samples a quarter of a second at a time; the take is closed when it says the last have come.
  let micsTake: { writer: TakeWriter; dir: string; started: number; closing?: NodeJS.Timeout } | null = null;
  let micsTakes: ReturnType<typeof listTakes> | null = null;
  function micsRecord(on: boolean): HostResult {
    if (!on) {
      if (!micsTake) return { error: t('Not recording.') };
      audioCmd({ op: 'mics-rec', on: false });
      const tk = micsTake;
      tk.closing = setTimeout(() => closeTake(tk), 2000);          // (in case the window never says it is done)
      return { ok: true };
    }
    if (micsTake) return { error: t('Already recording.') };
    if (router.status().using === 'native') return { error: t('Recording a take needs the Web Audio engine for now: switch to it in Settings ▸ Audio.') };
    const m = document.doc.settings.mics;
    if (!m.on || !m.strips.length) return { error: t('The mic rig is off, or has no mics.') };
    if (!document.showDir) return { error: t('Save the show to a folder first: a take is written into it.') };
    if (state.micsReplay) return { error: t('A take is being replayed: stop it first.') };
    const dir = takeDir(document.showDir);
    const tracks = [...m.strips.map((x) => ({ key: x.id, name: `${x.id} ${x.name}`, channels: 1 })), { key: 'out', name: 'rig out', channels: 2 }];
    micsTake = { writer: new TakeWriter(dir, tracks, 48000, { strips: m.strips }), dir, started: Date.now() };
    audioCmd({ op: 'mics-rec', on: true, keys: m.strips.map((x) => x.id) });
    showLog.add('show', `Recording the mics into ${path.relative(document.showDir, dir)}`);
    schedulePush();
    return { ok: true, dir };
  }
  function closeTake(tk: NonNullable<typeof micsTake>) {
    if (micsTake !== tk) return;
    if (tk.closing) clearTimeout(tk.closing);
    micsTake = null;
    try {
      const info = tk.writer.close();
      const secs = info.tracks.length ? Math.round((info.tracks[0].frames / info.rate) * 10) / 10 : 0;
      showLog.add('show', `Take recorded: ${secs} s, ${info.tracks.length} files (${path.basename(path.dirname(tk.dir))}/${path.basename(tk.dir)})`);
      notice(t('Take recorded: {secs} s in {folder}.', { secs, folder: `recordings/${path.basename(path.dirname(tk.dir))}/${path.basename(tk.dir)}` }), 6000);
    } catch (err) { log(`[mics] the take: ${(err as Error).message}`); notice(t('The take could not be finished: {error}', { error: (err as Error).message }), 10000); }
    micsTakes = null;
    schedulePush();
  }
  // Replay: a take's raw files played into the strips in place of their inputs, through everything a strip has now
  // (its clean-up and its voice), to set them without the performers there. The mics are off meanwhile, and the drawer says so.
  function micsReplay(on: boolean, dir: string | undefined, loop: boolean): HostResult {
    if (!on) { if (!state.micsReplay) return { error: t('Nothing is being replayed.') }; audioCmd({ op: 'mics-replay', on: false }); return { ok: true }; }
    if (state.mode === 'show') return { error: t('Show mode: Replay is for rehearsals. Switch to Edit.') };
    const m = document.doc.settings.mics;
    if (!m.on || !m.strips.length) return { error: t('The mic rig is off, or has no mics.') };
    if (micsTake) return { error: t('Recording: stop it first.') };
    if (micsDesign && micsDesign.source === 'take') return { error: t('The voice designer is playing a take: go back to the mics there first.') };
    const want = dir || (listTakes(document.showDir)[0] || { dir: '' }).dir;
    if (!want) return { error: t('No take yet: record one first.') };
    let info: ReturnType<typeof readTake>;
    try { info = readTake(want); } catch (err) { return { error: (err as Error).message }; }
    const files = info.tracks.filter((t) => t.key !== 'out' && m.strips.some((x) => x.id === t.key)).map((t) => ({ strip: t.key, url: pathToFileURL(path.join(want, t.file)).href }));
    if (!files.length) return { error: t('None of the tracks in that take is a mic the rig has now.') };
    const name = `${path.basename(path.dirname(want))} ${path.basename(want)}`;
    state.micsReplay = { name, loop, strips: files.map((f) => f.strip) };
    audioCmd({ op: 'mics-replay', on: true, files, loop });
    showLog.add('show', `Replaying the take ${name} into ${files.length} mic${files.length === 1 ? '' : 's'}: the mics are off until it ends`);
    schedulePush();
    return { ok: true, name };
  }
  // ── the voice designer ──
  /** A voice as the designer holds it: its tools, eq and gain, the way a saved one is compared with it. */
  // (a voice as compared for "unsaved": none, an empty chain and an empty eq all being nothing, so a new voice not yet
  // touched is not unsaved)
  const some = (x: unknown) => (x && typeof x === 'object' && Object.keys(x).length ? x : null);
  const voiceText = (v: { chain?: unknown; eq?: unknown; gain?: number } | null) => JSON.stringify(v ? [some(v.chain), some(v.eq), Number(v.gain) || 0] : [null, null, 0]);
  function designView() {
    const d = micsDesign;
    if (!d) return null;
    const m = document.doc.settings.mics, own = d.base ? m.voices[d.base] : null, builtIn = !!d.base && !own && !!micsModel.VOICES[d.base];
    const saved = d.base ? micsModel.voiceOf(d.base, m) : null;
    const now = micsModel.matchGain(d.heard.dry, d.heard.wet, d.gain);
    return { strip: d.strip, base: d.base, name: saved ? saved.name : '', builtIn, chain: d.chain, eq: d.eq, gain: d.gain, mix: d.mix, ab: d.ab, source: d.source, take: d.take, match: d.match,
      // how far the voice (at its gain) is from the dry mic over the last few seconds: + louder
      diff: now ? now.diff : null,
      dirty: voiceText(saved) !== voiceText({ chain: d.chain, eq: d.eq, gain: d.gain }) };
  }
  function designHeard(meters: Record<string, { dry?: number; wet?: number }> | undefined) {
    const d = micsDesign, m = d && meters && meters[d.strip];
    if (!d || !m || typeof m.dry !== 'number' || typeof m.wet !== 'number') return;
    d.heard.dry.push(m.dry); d.heard.wet.push(m.wet);
    if (d.heard.dry.length > DESIGN_HEARD) { d.heard.dry.shift(); d.heard.wet.shift(); }
  }
  function designCmd(c: HostCommand): HostResult {
    const m = document.doc.settings.mics;
    switch (c.op) {
      case 'mics-design': {
        if (c.close) {
          if (!micsDesign) return { ok: true };
          const was = micsDesign;
          micsDesign = null;
          if (was.source === 'take' && state.micsReplay) audioCmd({ op: 'mics-replay', on: false });
          sendMics(0.05); schedulePush();
          return { ok: true };
        }
        if (state.mode === 'show') return { error: t('Show mode: voices are designed in Edit mode.') };
        if (!m.on) return { error: t('The mic rig is off.') };
        const st = m.strips.find((x) => x.id === c.strip) || (micsDesign && m.strips.find((x) => x.id === micsDesign!.strip)) || m.strips[0];
        if (!st) return { error: t('The rig has no mics.') };
        const id = typeof c.voice === 'string' ? c.voice : ((micsLive[st.id] || {}).voice ?? st.voice);
        const v = micsModel.voiceOf(id, m);
        const keep = micsDesign && micsDesign.strip === st.id ? micsDesign : null;
        micsDesign = { strip: st.id, base: v ? id : '', chain: v ? (v.chain || null) : null, eq: v ? (v.eq || null) : null, gain: v ? Number(v.gain) || 0 : 0, mix: Math.max(0.01, st.mix),
          ab: 'voice', source: keep ? keep.source : 'live', take: keep ? keep.take : null, match: null, heard: { dry: [], wet: [] } };
        sendMics(0); schedulePush();
        return { ok: true, design: designView() };
      }
      case 'mics-design-set': {
        const d = micsDesign;
        if (!d) return { error: t('No voice is being designed.') };
        if ('chain' in c) d.chain = (c.chain && typeof c.chain === 'object' ? c.chain : null) as ChainValue | null;
        if ('eq' in c) d.eq = (c.eq && typeof c.eq === 'object' ? c.eq : null) as EqValue | null;
        if (c.gain !== undefined && Number.isFinite(Number(c.gain))) { d.gain = Math.max(-micsModel.GAIN_MAX, Math.min(micsModel.GAIN_MAX, Math.round(Number(c.gain) * 10) / 10)); d.match = null; }
        if (c.mix !== undefined && Number.isFinite(Number(c.mix))) d.mix = Math.max(0, Math.min(1, Number(c.mix)));
        if (c.ab === 'voice' || c.ab === 'dry') d.ab = c.ab;
        // (saved: the voice it now is)
        if (typeof c.base === 'string') { if (c.base && !micsModel.voiceOf(c.base, m)) return { error: t('That voice is gone.') }; d.base = c.base; }
        sendMics(0); schedulePush();
        return { ok: true };
      }
      case 'mics-design-source': {
        const d = micsDesign;
        if (!d) return { error: t('No voice is being designed.') };
        if (c.source === 'live') {
          if (d.source === 'take' && state.micsReplay) audioCmd({ op: 'mics-replay', on: false });
          d.source = 'live'; d.take = null; d.heard = { dry: [], wet: [] }; state.micsReplay = null; schedulePush();
          return { ok: true };
        }
        if (micsTake) return { error: t('Recording: stop it first.') };
        const want = c.take || (d.take && d.take.dir) || (listTakes(document.showDir)[0] || { dir: '' }).dir;
        if (!want) return { error: t('No take yet: record one first.') };
        let info: ReturnType<typeof readTake>;
        try { info = readTake(want); } catch (err) { return { error: (err as Error).message }; }
        const mono = info.tracks.filter((t) => t.key !== 'out');
        // (this mic's own track if the take has one, else the one asked for, else the first)
        const track = mono.find((t) => t.key === c.track) || mono.find((t) => t.key === d.strip) || mono[0];
        if (!track) return { error: t('That take has no mic in it.') };
        const secs = track.frames / info.rate;
        const start = Math.max(0, Math.min(secs, Number(c.start) || 0)), end = Math.max(start + 0.25, Math.min(secs, Number(c.end) > 0 ? Number(c.end) : start + 10));
        const name = `${path.basename(path.dirname(want))} ${path.basename(want)}`;
        d.source = 'take'; d.take = { dir: want, name, track: track.key, start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100, secs: Math.round(secs * 100) / 100 }; d.heard = { dry: [], wet: [] };
        state.micsReplay = { name, loop: true, strips: [d.strip] };
        audioCmd({ op: 'mics-replay', on: true, loop: true, region: { start: d.take.start, end: d.take.end }, files: [{ strip: d.strip, url: pathToFileURL(path.join(want, track.file)).href }] });
        showLog.add('show', `Designing a voice on ${(m.strips.find((x) => x.id === d.strip) || { name: d.strip }).name} from the take ${name} (${d.take.start}–${d.take.end} s, round and round): the mics are off meanwhile`);
        schedulePush();
        return { ok: true, take: d.take };
      }
      case 'mics-design-match': {
        const d = micsDesign;
        if (!d) return { error: t('No voice is being designed.') };
        if (!d.chain && !d.eq) return { error: t('The voice has nothing in it yet.') };
        const r = micsModel.matchGain(d.heard.dry, d.heard.wet, d.gain);
        if (!r) return { error: t('Nothing heard on that mic yet: speak into it, or play a take.') };
        d.gain = r.gain; d.match = r;
        sendMics(0); schedulePush();
        return { ok: true, ...r };
      }
      default: return { error: 'unknown' };
    }
  }
  const tempos = new Map<string, Found>();         // file -> what was found in it: { bpm, first, confidence, others } | null (kept in a cue only when asked)
  const tempoWaits = new Map<string, ((found: Found) => void)[]>();     // file -> the callers waiting for its sound to come back from the audio window
  const pcmWaits = new Map<string, ((pcm: { samples: Float32Array; rate: number } | null) => void)[]>();     // file -> the callers waiting for the sound itself (Find loops)
  // every OSC message in or out goes through the hub: one monitor, and each patch knows how it is doing
  const hub = createHub({ log: (l) => log(`[network] ${l}`), changed: () => schedulePush(), dryRun: smoke && !net });
  let triggers: ReturnType<typeof oscTriggers> = [];                // [{ id, address, args }]: cues an incoming OSC message fires
  let learning = false;             // waiting for a message to learn a trigger from: the input port is open meanwhile
  const views = new Set<WebContents>();          // webContents that are sent the state
  const sentRev = new Map<WebContents, number>();        // view -> the document revision it was last sent in full
  const peaks = new Map<string, Peaks | 'pending' | null>();          // file -> { peaks, rms } | 'pending' | null
  const state: HostRun = {
    audioReady: false, devices: [], device: 'default', deviceOk: true, deviceDetail: '',
    level: null, busPeaks: {}, limiting: false,
    mode: 'edit', notice: null, muted: !!smoke && !devices,
    outputs: 2,                      // how many outputs the device has (a bus can be sent to a pair of them)
    midi: { inputs: [], outputs: [], error: '' },
  };
  const lightFails = new Map<string, string>();     // light cue id -> why its last GO did not reach the desk
  const netFails = new Map<string, string>();       // network or device cue id -> what is wrong with its last message (said on its row)
  const lastLoad = new Map<string, number>();       // cue id -> the time it was last loaded to (Load to Time offers it again)
  const probeWaits = new Map<string, (secs: number) => void>();     // a file being measured before it is added -> its resolver
  const listeners = new Set<() => void>();

  // Where a sound goes when not to its bus's pair (core/audio/routing.ts): the cue's own outputs and eq, or, for a
  // cue being auditioned (V) in a show that has an audition pair, that pair.
  const audition = new routing.Audition();
  let lostFor = '', lostNow: ReturnType<typeof routing.lost> = [];
  function ownOf(key: string) {
    const c: Partial<EngineCue> = engine.byId.get(key) || {};
    const own: { eq?: unknown; chain?: unknown; audition?: unknown; outputs?: unknown } = {};
    if (c.eq) own.eq = c.eq;
    // its sound design (core/audio/chain.ts): the chain, and the bytes of its reverb's impulse response if it names one
    if (c.chain) { own.chain = c.chain; sendIr(c.chain); }
    designSent.set(key, JSON.stringify([c.chain || null, c.eq || null]));
    if (audition.take(key)) own.audition = routing.settingsOf(document.doc.settings.audio).audition;
    if (!own.audition && c.outputs) own.outputs = c.outputs;
    return Object.keys(own).length ? own : undefined;
  }
  // ── sound design and the kinds of sound ──
  const guessWanted = new Set<string>();    // files being added with "sort new sounds by kind" on: only these are guessed at
  const kindGuess = new Map<string, ReturnType<typeof kinds.guessKind>>();      // a file that has been listened to -> { kind, why, features } (core/audio/kinds.ts)
  const designSent = new Map<string, string>();     // a playing sound -> the chain and eq it was last told (an edit to either is heard at once)
  const irSent = new Set<string>();         // impulse-response files the audio window has been given
  /** A reverb that names an impulse-response file: its bytes to the audio window, once. */
  function sendIr(chain: Cue['chain']) {
    const file = chain && chain.reverb && chain.reverb.file;
    if (!file || irSent.has(file)) return;
    irSent.add(file);
    const abs = playPath(file);
    fs.readFile(abs || '', (err, bytes) => {
      if (err) { irSent.delete(file); log(`[audio] impulse response ${file}: ${err.message}`); notice(t('Could not read the impulse response {file}: using the built-in room.', { file }), 7000); return; }
      audioCmd({ op: 'ir', file, bytes });
    });
  }
  /** After an edit: a playing sound whose chain or eq changed is told, so the change is heard at once. */
  function sendDesigns() {
    for (const key of [...designSent.keys()]) if (!engine.running.has(key)) designSent.delete(key);
    for (const key of engine.running.keys()) {
      const c: Partial<EngineCue> = engine.byId.get(key) || {};
      const now = JSON.stringify([c.chain || null, c.eq || null]);
      if (!designSent.has(key) || designSent.get(key) === now) continue;
      designSent.set(key, now);
      sendIr(c.chain);
      audioCmd({ op: 'design', key, chain: c.chain || null, eq: c.eq || null });
    }
    // its lines (the envelope, its pan and its automation: core/audio/lanes.ts), drawn while it plays: heard at once
    for (const key of [...lanesSent.keys()]) if (!engine.running.has(key)) lanesSent.delete(key);
    for (const key of engine.running.keys()) {
      const c: Partial<EngineCue> = engine.byId.get(key) || {}, now = lanesKey(c);
      if (!lanesSent.has(key) || lanesSent.get(key) === now) continue;
      lanesSent.set(key, now);
      audioCmd({ op: 'lanes', key, envelope: c.envelope || null, pan: Number(c.pan) || 0, automation: c.automation || null });
    }
  }
  const lanesSent = new Map<string, string>();      // a playing sound -> its lines as it was last told them
  const lanesKey = (c: Partial<EngineCue> | undefined) => JSON.stringify([(c && c.envelope) || null, Number(c && c.pan) || 0, (c && c.automation) || null]);
  /** Where the speech is in a recorded voice, for the ducker to dip the music ahead of it: only for a sound on a
   *  bus the ducker listens to, and only once its waveform has been read (until then the ducker hears its level,
   *  as it does a microphone's). */
  const speechOf = new Map<string, ReturnType<typeof kinds.speechSpans>>();       // file -> [[from, to], …]
  function speechFor(key: string, file: string | undefined) {
    const c: Partial<EngineCue> = engine.byId.get(key) || {};
    if (!file || c.picture || !duckKeys.has(c.bus ?? '')) return undefined;
    if (speechOf.has(file)) return speechOf.get(file);
    let p = peaksFor(file, true);
    const secs = engine.durations.get(file) ?? 0;
    // (a voice whose waveform is still being read as it is GOne, which readVoices is there to prevent: ducking ahead of
    // its words needs it now, so this once it is read in one go, as every waveform used to be)
    if (p === 'pending') { const abs = playPath(file); const now = abs && /\.wav$/i.test(abs) ? wavPeaks(abs, PEAK_DETAIL) : null; if (now) { peaks.set(`${file}|${PEAK_DETAIL}`, now); p = now; } }
    if (!p || p === 'pending' || !p.rms || !(secs > 0)) return undefined;
    const spans = kinds.speechSpans(p.rms, secs);
    speechOf.set(file, spans);
    return spans;
  }
  let duckKeys = new Set<string>();         // the buses ducking by kind listens to (empty with it off)
  /** The waveforms of the recorded voices, read ahead of their GO (a WAV is read here; anything else by the audio window). */
  function readVoices() {
    if (!duckKeys.size) return;
    show.walk(document.doc, (c) => { if (c.type === 'audio' && c.file && duckKeys.has(engine.byId.get(c.id)?.bus ?? '') && !speechOf.has(c.file) && state.audioReady) { try { peaksFor(c.file, true); } catch { /* read at its GO instead */ } } });
  }
  /** A Mac gives Web Audio an interface's first pair of outputs alone unless its speakers are set to more than stereo
   *  (seen on a four-output interface: two outputs here, four in the native engine). So where a show is sent to outputs
   *  this device seems not to have, and it seems to have two, the way to the rest is said. */
  function moreOutputsHint(): string[] {
    if (process.platform !== 'darwin' || router.status().using !== 'webaudio' || state.outputs > 2 || !lost().length) return [];
    return [t('If this interface has more than two outputs, macOS is giving the app its first pair only: in Audio MIDI Setup, select it and set Configure Speakers to more than stereo; or choose the Native engine (Settings ▸ Audio), which opens every output')];
  }
  /** What this device cannot play of the show's routing (silent, and said), worked out once per change. */
  function lost() {
    const key = `${rev}:${state.outputs}`;
    if (key !== lostFor) { lostFor = key; lostNow = routing.lost(document.doc, state.outputs); }
    return lostNow;
  }
  // ── which engine makes the sound (app/main/native-audio.ts; docs/specs/18-native-audio.md) ──
  // The hidden audio window (Web Audio) by default; the native engine (`ec-audio`) when this computer has chosen it.
  // Either way the window stays: MIDI, a waveform's peaks and a sound's samples are its alone.
  const router = createAudioRouter({
    toWindow: (cmd) => { if (audioWin && !audioWin.isDestroyed()) audioWin.webContents.send('audio-cmd', cmd); },
    makeNative: (handlers) => createNativeAudio({ binary: nativeBinary, spawn: spawnNative, silent: smoke && !devices, outs: smoke && !devices ? 8 : 0, exists: (f) => fs.existsSync(f), log, ...handlers }),
    resolve: (file) => playPath(file) || null,
    onEvent: (ev) => { try { onAudioEvent(ev); } catch (err) { log(`[audio] event ${ev && ev.type}: ${(err as Error).stack || err}`); } },
    // (as when the audio window dies: what it was playing is gone, and the next GO works once the new one is ready)
    onDown: (was, why) => {
      if (engine.running.size) log(`[audio] ${why}: the sounds playing are gone`);
      if (was === 'native') { relist = true; xrunsSaid = 0; }        // (the window lists its devices as it opens, and not again unless asked; a new engine counts from 0)
      // (the mic rig went with it: a take it was recording is finished with what came, a replay is over, and the rig is
      // sent again, whole, to the engine that is ready next)
      if (micsTake) closeTake(micsTake);
      state.micsReplay = null; state.micsInput = null; state.micMeters = {}; state.micsCounts = null;
      if (micsDesign) { micsDesign.source = 'live'; micsDesign.take = null; micsDesign.heard = { dry: [], wet: [] }; }
      state.audioReady = false; state.devices = []; state.level = null;
      // (cut off, not played out: no auto-follow, playlist or move on the beat fires from a sound that is gone)
      engine.audioLost(); stage.clear(); decodeSent.clear(); irSent.clear();
      schedulePush();
    },
    onFellBack: (why) => notice(t('The native audio engine failed ({why}). Web Audio plays for the rest of this sitting.', { why }), 12000),
    log,
  });
  /** The engine this computer has chosen (a test run plays on Web Audio until it asks for the other). */
  // (EC_SMOKE_NATIVE=1: the whole test run on the native engine, `--silent`, to see which of its checks hold there)
  const engineChosen = (): AudioEngine => (smoke && !devices ? (process.env.EC_SMOKE_NATIVE === '1' ? 'native' : 'webaudio') : engineOf(getConfig()));
  /** The output chosen for the engine making the sound (each engine names devices its own way, so each has its own). */
  function chosenOutput() {
    const c = getConfig() || {};
    return router.status().using === 'native' ? { id: (c.audio || {}).device, label: (c.audio || {}).deviceLabel || '' } : { id: c.audioDevice, label: c.audioDeviceLabel || '' };
  }
  function keepOutput(id: string, label: string) {
    if (router.status().using === 'native') saveConfig({ audio: { ...(getConfig().audio || {}), device: id, deviceLabel: label } });
    else saveConfig({ audioDevice: id, audioDeviceLabel: label });
  }
  const nativeLacks = new Set<string>();     // the commands the native engine has said it cannot carry out yet (each said once)
  let xrunsSaid = 0;             // the native engine's buffers missed, as far as the show log has been told
  let relist = false;            // the window to be asked for its devices again (the native engine made the sound meanwhile)
  const audioCmd = (cmd: AudioCommand | LtcCmd) => router.cmd(cmd as AudioCommand);
  // The file the sound is read from: the show's own, but for AIFF and CAF (which Chromium cannot read), a WAV copy
  // of the same samples made beside the system's temporary files (core/audio/pcm-container.ts).
  const copyFails = new Map<string, string>();      // a file that could not be copied -> why (said once)
  // (kept in this computer's settings folder, not the system's temporary one, which a system clears of files a few
  // days old: a show computer left running would find a copy gone and make it again at the GO)
  const copiesDir = userDir ? path.join(userDir, 'audio-copies') : path.join(os.tmpdir(), 'endless-cues-audio');
  function playPath(file: string | undefined) {
    const abs = document.resolveFile(file);
    if (!abs || copyFails.has(abs)) return abs;
    try { return wavCopyOf(abs, copiesDir); }
    // (not there: said as missing, by its cue)
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return abs; copyFails.set(abs, (err as Error).message); log(`[audio] ${file}: ${(err as Error).message}`); return abs; }
  }
  const fileUrl = (file: string | undefined) => { const abs = playPath(file); return abs ? pathToFileURL(abs).href : ''; };

  // ── a sound whose file has gone, or cannot be read ──────────────────────
  // (found when a GO could not play it, or as the show opened: core/audio/lost-files.ts. A file that is there and
  // could not be read is still tried at every GO: only one that is not there is left out)
  const remoteFile = (f: string | undefined) => !!away && trust.isRemote(f);
  const lostFiles = createLostFiles({
    resolve: (f) => (remoteFile(f) ? null : document.resolveFile(f)),
    look: async (abs) => { try { const st = await fs.promises.stat(abs); return `${st.size}|${st.mtimeMs}|${st.ctimeMs}`; } catch { return null; } },
    back: (f) => {
      const abs = document.resolveFile(f);
      if (abs) copyFails.delete(abs);
      for (const k of [f, `${f}|${PEAK_DETAIL}`]) peaks.delete(k);
      decodeSent.delete(f); decodedKey = '';
      engine.setFound(f);
      if (fileTrouble && fileTrouble.file === f) fileTrouble = null;
      showLog.add('show', `the file is back: ${f}`);
      if (state.audioReady) audioCmd({ op: 'probe', files: [{ file: f, url: fileUrl(f) }] });
      decodeAhead(); schedulePush();
    },
  });
  /** What the window says about it: the cue told to go, its file and what is wrong; `more`, others in the same moment. */
  let fileTrouble: { id: string; file: string; why: LostWhy; at: number; until: number; more: number } | null = null;
  function sayLost(cue: { id: string; file?: string }, why: LostWhy) {
    const now = Date.now(), was = fileTrouble;
    if (was && now - was.at < 1500 && was.id !== cue.id) was.more++;
    else {
      const ms = state.mode === 'show' ? 8000 : 20000;
      fileTrouble = { id: cue.id, file: String(cue.file || ''), why, at: now, until: now + ms, more: 0 };
      setTimeout(schedulePush, ms + 50);
    }
    schedulePush();
  }
  /** A sound that could not be played: its file's fault (true), or something else's. */
  function fileFailed(key: string, detail?: string) {
    const cue = engine.byId.get(key), file = cue && cue.file;
    if (!cue || !file || remoteFile(file) || /NotAllowedError|AbortError/.test(detail || '')) return false;
    const doc = document;
    void lostFiles.failed(file).then((why) => {
      if (document !== doc || !engine.byId.has(key)) return;
      log(`[file] ${path.basename(file)}: ${why === 'missing' ? 'not there' : `cannot be read${detail ? ` (${detail})` : ''}`}`);
      if (why === 'missing') engine.setMissing(file);
      sayLost(cue, why);
    });
    return true;
  }

  // ── the engine ────────────────────────────────────────────────────────
  const engine = new CueEngine({
    audio: {
      play: (key, o) => { showLog.add('cue', `▶ ${nameOf(key)} plays${o.mic ? ' (a microphone)' : o.file ? ` (${path.basename(String(o.file))})` : ''}${o.from! > 0 ? ` from ${Math.round(o.from! * 10) / 10} s` : ''} at ${dbText(o.gainDb)}${o.loop ? ', looping' : ''}`, { cue: (engine.byId.get(key) || {}).number }); lightFails.delete(key); if (o.file && lostFiles.why(o.file) === 'unreadable') { const f = o.file; setTimeout(() => { const r = engine.running.get(key); if (r && r.file === f) { lostFiles.fine(f); schedulePush(); } }, 2000); } if (!o.mic) { const c: Partial<EngineCue> = engine.byId.get(key) || {}; playlog.started(key, { file: o.file, number: c.number, name: c.name, mode: state.mode }); } const own = ownOf(key); lanesSent.set(key, lanesKey(engine.byId.get(key))); audioCmd(o.mic ? { op: 'play', key, mic: o.mic, gainDb: o.gainDb, bus: o.bus, own, pan: o.pan } : { op: 'play', key, url: fileUrl(o.file), gainDb: o.gainDb, from: o.from, loop: o.loop, exact: o.exact, bus: o.bus, own, rate: o.rate, preservePitch: o.preservePitch, envelope: o.envelope, pan: o.pan, automation: o.automation, speech: own && own.audition ? undefined : speechFor(key, o.file) }); },
      move: (key, o) => audioCmd({ op: 'move', key, ...o }),
      // (a fade's shape goes to the audio window as numbers: how far along it is at 65 evenly spaced moments)
      fade: (key, db, secs, range, shape, from) => (showLog.add('cue', `◢ ${nameOf(key)} ${range === 'voice' ? 'voice band ' : ''}to ${dbText(db)}${secs > 0 ? ` over ${Math.round(secs * 100) / 100} s` : ''}`, { cue: (engine.byId.get(key) || {}).number }), audioCmd({ op: 'fade', key, db, secs, range, ...(shape ? { shape: progressOf(shape, 65, from) } : {}) })),
      rate: (key, rate, secs) => audioCmd({ op: 'rate', key, rate, secs }),
      // (a Fade cue's `chainTo`: settings of the sound's design, moved over the fade's time)
      sweep: (key, to, secs) => audioCmd({ op: 'sweep', key, to, secs }),
      stop: (key) => { showLog.add('cue', `■ ${nameOf(key)} stops`, { cue: (engine.byId.get(key) || {}).number }); playlog.ended(key); audioCmd({ op: 'stop', key }); },
      pause: (key) => { playlog.paused(key); audioCmd({ op: 'pause', key }); },
      resume: (key) => { playlog.resumed(key); audioCmd({ op: 'resume', key }); },
      seek: (key, t) => audioCmd({ op: 'seek', key, t }),
      cut: (key, at) => audioCmd({ op: 'cut', key, at }),
      setLoop: (key, on) => audioCmd({ op: 'loop', key, on }),
      setRegion: (key, start, end) => audioCmd({ op: 'region', key, start, end }),
      // (a cue that ducks the others while it runs: a gain of its own on each sound, apart from its level)
      duck: (key, db, secs) => audioCmd({ op: 'others', key, db, secs }),
    },
    send: sendNetwork,
    mix: (cue) => {
      const secs = Number(cue.duration) || 0;
      for (const [bus, db] of Object.entries(cue.levels || {})) { audioCmd({ op: 'bus', name: bus, db, secs }); mixLevels.set(bus, Number(db) || 0); }
    },
    mics: (cue) => changeMics(Array.isArray(cue.mics) ? cue.mics : [], Number(cue.duration) || 0, cue.number ? `cue ${cue.number}` : `the cue ${cue.name || 'Mics'}`),
    lights: (cue) => {
      const m = running.get('lighting-desk');
      lightFails.delete(cue.id);
      // (the desk is reached by OSC: with OSC out held back, the cue is called and nothing is sent)
      if (overrides.osc && m && m.onLight) { hub.record({ dir: 'out', who: 'Lighting desk', patch: null, text: `LQ ${cue.lightCue || ''}`, ok: false, held: true, why: HELD(outLabel('osc')), label: `${cue.number || ''} ${cue.name || ''}`.trim() }); return; }
      const why = m && m.onLight ? m.onLight(cue) : null;
      if (why) lightFailed(cue.id, why);
    },
    midi: (cue) => sendMidi(cue.midi, { label: `${cue.number || ''} ${cue.name || ''}`.trim(), secs: Number(cue.duration) || 0 }),
    run: (cue, offset) => transport.run(cue, offset),
    // A cue that throws when it fires is logged, never an uncaught exception in main.
    clock: { now: () => performance.now() / 1000, clearTimeout,
             setTimeout: (fn, ms) => setTimeout(() => { try { fn(); } catch (err) { log(`[engine] ${(err as Error).stack || err}`); } }, ms) },
    log: (l) => { log(`[cues] ${l}`); engineLine(l); },
    lost: (cue) => { if (!remoteFile(cue.file)) sayLost(cue, lostFiles.why(cue.file) || 'missing'); },
  });
  // ── overrides: outputs held back for a rehearsal (this computer's choice, kept through a restart, and always shown) ──
  // i18n: {what} is an output: "OSC out", "MIDI out", "Timecode out"; shown in the network monitor
  const HELD = (what: string) => t('held back: {what} is switched off for rehearsal (Tools ▸ Hold Back, or the chip in the title bar)', { what });
  const overrides = Object.fromEntries(OVERRIDES.map((o) => [o.id, !!(((getConfig() || {}).overrides || {})[o.id])]));
  // ── a show from another computer (core/show/trust.ts): its network features are held back until a person turns them on ──
  let away = false;
  const AWAY = () => t('held back: this show came from another computer, and its network features are off until you turn them on');
  const heldNet = () => (overrides.osc ? HELD(outLabel('osc')) : away ? AWAY() : '');
  hub.hold(heldNet());
  // the rig: the show's devices, whether each is there, and the readiness check (app/main/rig-service.ts)
  const rig = createRig({ hub, state, engine, overrides, HELD, held: heldNet, away: () => (away ? AWAY() : ''), smoke, net, log: (l) => log(`[rig] ${l}`), notice: (t, ms) => notice(t, ms), changed: () => schedulePush(), cmd: (c) => cmd(c),
    document: () => document, facts: () => rigFacts(), sendMidi: (text, o) => sendMidi(text, o) });
  const isMtc = (b: ArrayLike<number>) => b[0] === 0xf1 || (b[0] === 0xf0 && b[1] === 0x7f && b[3] === 0x01);      // a quarter frame, or a full-frame message
  const ltcRuns = new Map<string, LtcCmd>();        // Timecode cue id -> the command that started its LTC
  let heldSaid = 0;
  // ── the playback log: every sound that played, written down as it ends (core/engine/playlog.ts) ──
  const playlogFile = () => (document.showDir ? path.join(document.showDir, 'logs', 'playback.csv') : null);
  const playlog = new PlayLog({ onEntry: (e) => {
    const file = playlogFile();
    if (!file) return;                // an untitled show: kept in memory, and exported from there
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); if (!fs.existsSync(file)) fs.writeFileSync(file, CSV_HEAD + '\n'); fs.appendFileSync(file, csvLine(e) + '\n'); } catch (err) { log(`[playlog] ${(err as Error).message}`); }
  } });
  engine.skipLights = !!(getConfig() || {}).skipLights;
  // The stage (the output window for Video, Text and Camera cues): app/main/stage.ts. The engine tells it what to show.
  const stage = createStage({ BrowserWindow, screen, ipcMain, getConfig, saveConfig, log, test: smoke, engine, fileUrl, audioCmd: (c) => audioCmd(c), notice: (t, ms) => notice(t, ms), changed: () => schedulePush(),
    operatorWindow: () => { for (const wc of views) { const w = !wc.isDestroyed() && BrowserWindow.fromWebContents(wc); if (w) return w; } return null; } });
  engine.video = stage.hooks;
  // the app's own lights: the patch, the levels, DMX out.
  // A USB DMX interface is a serial port, and the audio window has those (Web Serial): the levels go to it as MIDI does.
  // The window asks the system for "a port" and this process is handed the list to choose from (`select-serial-port`,
  // in startAudio). The list does not say who asked, so one universe is opened at a time: `usbNow` is the one being
  // opened, `usbWaiting` those after it, `usbHeld` who has which port.
  type UsbWant = { id: number; port: string; kind: UsbKind };
  const usbWaiting: UsbWant[] = [];
  let usbNow: UsbWant | null = null;
  const usbHeld = new Map<number, { portId: string; name: string }>();
  const usbWhy = new Map<number, string>();               // why a universe was given no port, until the window says it got none
  function usbNext() {
    if (usbNow || !usbWaiting.length) return;
    const w = usbNow = usbWaiting.shift()!;
    const failed = (detail: string) => onAudioEvent({ type: 'dmx-usb', id: w.id, state: 'failed', detail });
    if (!audioWin || audioWin.isDestroyed()) { failed(t('the audio window is not ready yet')); return; }
    // (asking the system for a serial port needs a click's standing, which only this way of calling the window gives)
    audioWin.webContents.executeJavaScript(`dmxOpen(${JSON.stringify({ id: w.id, kind: w.kind })})`, true).catch(() => { if (usbNow === w) failed(t('the audio window is not ready yet')); });
  }
  const usbForget = (id: number) => { for (let i = usbWaiting.length - 1; i >= 0; i--) if (usbWaiting[i].id === id) usbWaiting.splice(i, 1); };
  const usbDmx: UsbDmx = {
    open(id, { kind, port }) { usbHeld.delete(id); usbForget(id); usbWaiting.push({ id, port, kind }); usbNext(); },
    levels(id, levels) { audioCmd({ op: 'dmx', id, levels }); },
    close(id) { usbHeld.delete(id); usbWhy.delete(id); usbForget(id); audioCmd({ op: 'dmx-close', id }); },
  };
  /** The system's serial ports, as the audio window asks for one: the universe being opened gets the one it named, or the first interface. */
  function chooseSerial(list: SerialPortInfo[]): string {
    const want = usbNow;
    if (!want) return '';
    const r = choosePort(list, want.port, new Set([...usbHeld].filter(([id]) => id !== want.id).map(([, h]) => h.portId)));
    if (!r.port) { usbWhy.set(want.id, r.why); return ''; }
    usbHeld.set(want.id, { portId: r.port.portId, name: portLabel(r.port) });
    return r.port.portId;
  }
  // A test run makes every packet and sends none (and opens no port).
  const lighting = createLighting({ log: (l) => log(`[light] ${l}`), changed: () => schedulePush(), dryRun: smoke && !net, usb: usbDmx });
  lighting.attach(engine);
  if (overrides.dmx) lighting.hold(true);
  /** What goes out, held or let go: OSC (and the devices) and DMX, for a rehearsal or for a show from elsewhere. */
  function holdOut() { hub.hold(heldNet()); lighting.hold(!!overrides.dmx || away); }
  engine.on('change', () => { schedulePush(); decodeAhead(); returnWhenQuiet(); });

  // ── timecode and MIDI files: played out against the engine's clock (core/timecode/transport.ts) ──
  // MIDI that must leave on time is handed to the audio window stamped with when it is due, as a time both
  // processes share (their clocks agree to within half a millisecond, measured); LTC is made there, as sound.
  // The engine's clock (performance.now()) as the wall clock's milliseconds, which is what this process and the audio
  // window share, and back. The two steady clocks can part (a computer that sleeps: Node's counts the sleep,
  // Chromium's does not), so each side keeps how far its own is from the wall and takes it up again when it has
  // moved by more than a frame's worth (the audio window says the rest, beside its own copy of this).
  let wallOff = Date.now() - (performance.timeOrigin + performance.now());
  const wallTimer = setInterval(() => { const o = Date.now() - (performance.timeOrigin + performance.now()); if (Math.abs(o - wallOff) > 20) wallOff = o; }, 1000);
  if (wallTimer.unref) wallTimer.unref();
  const epochOf = (secs: number) => performance.timeOrigin + secs * 1000 + wallOff;
  const clockOf = (epoch?: number) => (Number.isFinite(epoch) ? (epoch! - performance.timeOrigin - wallOff) / 1000 : performance.now() / 1000);
  const played: PlayoutMessage[] = [];                // the last MIDI handed over to be sent on time: { id, at, bytes } (a test run sends none of it, and reads this)
  const midiFiles = new Map<string, number>();      // a MIDI File cue's file -> its length in seconds (0: it cannot be read)
  const transport = createTransport({
    engine, now: () => performance.now() / 1000,
    every: (fn, ms) => { const t = setInterval(() => { try { fn(); } catch (err) { log(`[timecode] ${(err as Error).stack || err}`); } }, ms); return () => clearInterval(t); },
    sendMidi: (events) => {
      if (!events.length) return;
      // held back for a rehearsal: MIDI out holds everything on its way to the port (a MIDI file's notes, MTC);
      // Timecode out holds MTC alone. Said in the monitor once a second at most (MTC is 120 messages a second).
      if (overrides.midi || overrides.timecode) {
        const kept = overrides.midi ? [] : events.filter((e) => !isMtc(e.bytes));
        if (kept.length < events.length && Date.now() - heldSaid > 1000) { heldSaid = Date.now(); const mtc = events.some((e) => isMtc(e.bytes)); hub.record({ dir: 'out', who: 'MIDI', patch: null, via: 'midi', text: mtc ? 'MTC' : 'a MIDI file’s messages', ok: false, held: true, why: HELD(outLabel(overrides.midi ? 'midi' : 'timecode')) }); }
        events = kept;
        if (!events.length) return;
      }
      played.push(...events); if (played.length > 4000) played.splice(0, played.length - 4000);
      if (!smoke || devices) audioCmd({ op: 'midi', port: String((document.doc.settings.midi || {}).output || ''), events: events.map((e) => ({ bytes: e.bytes, at: epochOf(e.at) })) });
    },
    // (LTC: what is running is remembered, so that holding timecode back stops it and letting it go starts it where it would be)
    audio: (c) => {
      const out = c.at != null ? { ...c, at: epochOf(c.at) } : c;
      if (c.op === 'ltc') {
        if (c.on) ltcRuns.set(c.key, out); else ltcRuns.delete(c.key);
        if (c.on && overrides.timecode) { hub.record({ dir: 'out', who: 'Audio', patch: null, text: 'LTC', ok: false, held: true, why: HELD(outLabel('timecode')) }); return; }
      }
      audioCmd(out);
    },
    record: (e) => hub.record(e), log: (l) => log(`[timecode] ${l}`), notice: (text, ms) => notice(text, ms),
    read: (file) => { const abs = document.resolveFile(file); if (!abs) throw new Error(t('its file is missing')); return fs.readFileSync(abs); },
    midiWhyNot: () => {
      const port = String((document.doc.settings.midi || {}).output || '');
      if (smoke && !devices) return '';          // a test run records it and touches no port
      if (!state.midi.outputs.length) return state.midi.error || t('no MIDI output on this computer');
      return port && !state.midi.outputs.includes(port) ? t('the MIDI output “{port}” is not connected', { port }) : '';
    },
    // (a show from another computer chases no timecode until it is turned on)
    settings: () => (away ? { ...(document.doc.settings.timecode || {}), source: 'off' } : document.doc.settings.timecode),
  });

  /** A Network cue: one OSC message to its patch (or to a device, which may ask for each command to be sent again: rig-service.ts). */
  function sendNetwork(message: string, cue?: EngineCue) {
    const label = cue ? `${cue.number || ''} ${cue.name || ''}`.trim() : '';
    const entry = rig.send(cue && cue.patch ? cue.patch : null, message, { label, format: (cue && cue.format) || 'osc', cue: cue ? cue.id : '',
      faded: !!cue && (/#[vxy]#/.test(String(cue.message || '')) || networkCue.fades(cue) || Number(cue.duration) > 0) });       // (a value on its way somewhere is never sent twice)
    if (!cue) return;
    // what went where, in the show log (a fade's thirty messages a second: its first only)
    const fading = Number(cue.duration) > 0, was = netFails.get(cue.id), at = Date.now();
    const first = !fading || !(at - (lastSent.get(cue.id) || 0) < (Number(cue.duration) + 0.5) * 1000);
    if (first && fading) lastSent.set(cue.id, at);
    if (first) showLog.add(entry.ok ? 'cue' : entry.held ? 'ignored' : 'warning', `→ ${nameOf(cue.id)} sent ${entry.text} to ${entry.who || 'no patch'}${entry.ok ? '' : `: ${entry.why || 'not sent'}`}`, { cue: cue.number });
    // the cue's row says when its last message did not arrive, or went to a device that is not answering
    if (!entry.ok && !entry.held) netFails.set(cue.id, t('its last message was not sent: {why}', { why: entry.why || '' }));
    else if (entry.ok && cue.patch && rig.silent(cue.patch)) netFails.set(cue.id, t('its last message went to {device}, which is not answering', { device: (rigDevices.find(document.doc, cue.patch) || { name: cue.patch }).name }));
    else netFails.delete(cue.id);
    if (was !== netFails.get(cue.id)) schedulePush();
  }
  const lastSent = new Map<string, number>();       // a fading cue -> when its first message of this run was logged
  // a message already sent that the system said did not arrive (nothing listening there): on its cue's row, and in the log
  hub.onFailed((e) => {
    if (!e.cue || !engine.byId.has(e.cue)) return;
    netFails.set(e.cue, t('its last message did not arrive: {why}', { why: e.why || '' }));
    showLog.add('warning', `${nameOf(e.cue)}: ${e.text} did not arrive: ${e.why || ''}`, { cue: (engine.byId.get(e.cue) || {}).number });
    schedulePush();
  });
  // an incoming message set to a show command (Settings ▸ Integrations ▸ Network ▸ Incoming OSC) does it, whoever sent it
  hub.onMessage((msg) => {
    const hits = oscCommands.commandsFor(document.doc.settings.network.commands, msg);
    for (const h of hits) { log(`[network] ${msg.address}: ${h.what}`); cmd({ ...h.cmd, from: 'osc-command' } as HostCommand); }
    return hits.length > 0;
  });
  // an incoming message that is a cue's trigger fires that cue (the playhead stays where it is)
  hub.onMessage((msg, from) => {
    let fired = false;
    for (const id of firedBy(triggers, msg)) {
      if (!engine.byId.has(id)) continue;
      log(`[network] ${msg.address} from ${from.address}:${from.port} fires ${id}`);
      startBy(id, `OSC ${msg.address} from ${from.address}:${from.port}`, `OSC ${msg.address}`);       // (a bounce is the same message, from whichever port)
      fired = true;
    }
    return fired;
  });
  /** An imported QLab 4 cue always has an End at; where it is only the end of its file, it is taken off (once the
   *  file has been measured), so the cue reads as it did in QLab: playing to its end. */
  let endAtFileEnd = new Set<string>();
  function trimEndAt(file: string, secs: number) {
    if (!endAtFileEnd.size || !(secs > 0)) return;
    const ops: EditOp[] = [];
    show.walk(document.doc, (c) => { if (endAtFileEnd.has(c.id) && c.file === file) { endAtFileEnd.delete(c.id); if (Number(c.cutAt) >= secs - 0.06) ops.push({ op: 'cue.set', id: c.id, props: { cutAt: null } }); } });
    if (ops.length) { try { document.edit(ops, { label: 'plays to the end of its file' }); document.undoStack.pop(); } catch (err) { log(`[show] ${(err as Error).message}`); } }
  }

  /** A Light cue that did not reach the desk is marked, on the cue, until it next goes. */
  function lightFailed(id: string, why: string) {
    lightFails.set(id, String(why));
    const c: Partial<EngineCue> = engine.byId.get(id) || {};
    notice(t('LQ {cue} not sent to the desk: {why}', { cue: c.lightCue || '', why }), 8000);      // i18n: LQ: a lighting cue on the desk
  }

  // ── MIDI: sent and heard through the audio window (Web MIDI); every message is in the one monitor ──
  let midiTriggers: { id: string; msg: MidiMessage }[] = [];            // [{ id, msg }]: cues an incoming MIDI message fires
  let midiLearner: Learner<{ text: string; from: string }> | null = null;
  function sendMidi(text: string | undefined, { label = '', secs = 0 }: { label?: string; secs?: number } = {}): MonitorEntry {
    const port = String((document.doc.settings.midi || {}).output || '');
    const entry: MonitorEntry = { dir: 'out', who: port ? `MIDI ${port}` : 'MIDI', patch: null, text: String(text), ok: true, label };
    try {
      const msg = midi.parseText(text);
      const bytes = midi.encode(msg);
      entry.text = `${midi.toText(msg)}   [${midi.hex(bytes)}]`;
      if (overrides.midi) { entry.ok = false; entry.held = true; entry.why = HELD(outLabel('midi')); hub.record(entry); return entry; }
      if (!smoke || devices) {                 // a test run records it and touches no port
        if (!state.midi.outputs.length) throw new Error(state.midi.error || t('no MIDI output on this computer'));
        if (port && !state.midi.outputs.includes(port)) throw new Error(t('the MIDI output “{port}” is not connected', { port }));
        audioCmd({ op: 'midi', bytes, port });
      }
      // a note's length: its note off follows
      if (msg.kind === 'note' && secs > 0) setTimeout(() => sendMidi(midi.toText({ ...msg, kind: 'noteoff' }), { label }), secs * 1000);
    } catch (err) { entry.ok = false; entry.why = (err as Error).message; log(`[midi] DROPPED ${text}: ${(err as Error).message}`); }
    hub.record(entry);
    return entry;
  }
  /** A MIDI message arrived: it may be a cue's trigger, or show control from a desk. */
  function midiIn(bytes: number[], port = '', at: number | undefined = undefined) {
    if (!bytes || !bytes.length || bytes[0] >= 0xf8) return;        // clock and active sensing: not the show's business
    if (transport.midiIn(bytes, clockOf(at))) return;               // timecode: chased if the show is set to (120 messages a second are not for the monitor)
    const msg = midi.decode(bytes);
    if (!msg) return;
    hub.record({ dir: 'in', who: `MIDI ${port}`.trim(), patch: null, text: midi.toText(msg), via: 'midi' });
    if (midiLearner) { const l = midiLearner; midiLearner = null; clearTimeout(l.timer); l.resolve({ text: midi.toText(msg, { brief: true }), from: port }); schedulePush(); return; }
    if (away) { schedulePush(); return; }      // (a show from another computer: no MIDI trigger or show command until it is turned on)
    for (const t of midiTriggers) {
      if (!midi.matches(t.msg, msg) || !engine.byId.has(t.id)) continue;
      log(`[midi] ${midi.toText(msg)} fires ${t.id}`);
      startBy(t.id, `MIDI ${midi.toText(msg, { brief: true })}`);
    }
    // the end of a note that is a cue's trigger: its "second trigger on release", if it has one
    if (msg.kind === 'noteoff') for (const t of midiTriggers) if (t.msg.kind === 'note' && midi.matches({ ...t.msg, kind: 'noteoff' }, msg)) engine.released(t.id);
    const m = document.doc.settings.midi || {};
    // a note or a controller set to run the show (Settings ▸ Integrations ▸ Network ▸ MIDI)
    for (const [what, text] of Object.entries(m.commands || {})) {
      if (!text) continue;
      let want: MidiMessage; try { want = midi.parseText(text); } catch { continue; }
      if (!midi.matches(want, msg)) continue;
      log(`[midi] ${midi.toText(msg)}: ${what}`);
      cmd(what === 'next' ? { op: 'move', step: 1 } : what === 'previous' ? { op: 'move', step: -1 } : { op: what, from: 'midi' } as HostCommand);
    }
    if (msg.kind === 'msc' && m.mscIn && (msg.device === 0x7f || msg.device === Number(m.deviceId))) {
      const cue = msg.cue !== undefined ? show.findByNumber(document.doc, msg.cue) : null;
      log(`[midi] show control: ${midi.toText(msg)}${msg.cue !== undefined && !cue ? ' (no cue with that number)' : ''}`);
      // (a timed go is a go: the time it carries is the desk's fade time, which a cue here has of its own)
      // (a GO naming a cue is still a GO from the desk: double-GO protection covers it as it does any other)
      if (msg.command === 'go' || msg.command === 'timed-go') {
        if (cue) { if (goGuard.go('msc')) { startFrom = fromText('msc'); try { engine.start(cue.id); } finally { startFrom = ''; } } else showLog.add('ignored', `GO from ${fromText('msc')} within ${document.doc.settings.go.doubleGoProtection} s of the last: not done`); }
        else if (msg.cue === undefined) cmd({ op: 'go', from: 'msc' });
      }
      else if (msg.command === 'load') { if (cue) { engine.setPlayhead(engine.topOf(cue.id)); rowsFor = -1; } }      // standing by: the playhead goes to it
      // (MSC's STOP halts a cue where it is and RESUME carries it on: a pause, as a desk means it. ALL_OFF is the panic)
      else if (msg.command === 'stop') { if (cue) engine.pause(cue.id); else if (msg.cue === undefined) engine.pause(null); }
      else if (msg.command === 'resume') engine.resume(cue ? cue.id : null);
      else if (msg.command === 'all-off') cmd({ op: 'panic' });
      else if (msg.command === 'reset') cmd({ op: 'reset' });
    }
    schedulePush();
  }

  function configureNetwork() {
    const doc = document.doc, n = doc.settings.network;
    midiTriggers = [];
    if (!away) show.walk(doc, (c) => { if (c.midiTrigger) { try { midiTriggers.push({ id: c.id, msg: midi.parseText(c.midiTrigger) }); } catch { /* said in the cue's problems */ } } });
    triggers = away ? [] : oscTriggers(doc);
    const needs = MODULES.some((d) => d.needsInput && moduleCfg(doc, d.id).enabled);
    const commands = Object.values(n.commands || {}).some((t) => oscCommands.parse(t));       // a message set to GO, Panic…
    // (a device is also a patch to the hub, found by its id; a device that says it is there by itself is listened for)
    // (a show from another computer: no port opened and no connection made, until it is turned on)
    hub.configure({ patches: n.patches, devices: rigDevices.patchesOf(doc), inputPort: n.inputPort, connect: !away, listen: !away && (!!n.listen || needs || triggers.length > 0 || commands || learning || rig.wantsInput()) });
    rig.configure();
    transport.configure(doc);
    listenForLtc();
  }
  /** LTC is listened for on an audio input only while the show is set to chase it. */
  let ltcInKey = '';
  /** whether the input the show names is still one this computer has (by its id, or by its name) */
  function ltcInputStillThere() {
    const want = (document.doc.settings.timecode || {}).input || '';
    return !want || (state.inputIds || []).includes(want) || (state.inputs || []).map(String).includes(want);
  }
  function listenForLtc() {
    const t = document.doc.settings.timecode || {};
    const key = t.source === 'ltc' && !away ? `${t.input || ''}|${Number(t.channel) || 1}` : '';
    if (key === ltcInKey || !state.audioReady) return;
    ltcInKey = key;
    // a name worn by one connected input only is sent as that device's id: two inputs can wear the same name,
    // and the id is the one that says which was meant (and survives the device being unplugged and back)
    let input = t.input || '';
    if (input && !(state.inputIds || []).includes(input)) {
      const hits = (state.inputs || []).map(String).map((l, i) => (l === input ? i : -1)).filter((i) => i >= 0);
      if (hits.length === 1) input = (state.inputIds || [])[hits[0]] || input;
    }
    audioCmd({ op: 'ltc-in', on: !!key, input, channel: Number(t.channel) || 1 });
  }

  // ── tracks decoded ahead, for exact looping ───────────────────────────
  // What is playing and what the next GO plays are decoded in the audio window (only a
  // decoded buffer loops a section to the sample); a whole show of decoded tracks would
  // not fit in memory, so anything else is let go.
  let decodedKey = '';
  const decodeSent = new Set<string>();     // files whose bytes the audio window has been sent, and is still keeping
  const prepared = new Set<string>();
  function decodeAhead() {
    // (and a track the operator has marked a place in, so that Fade to can crossfade inside it)
    for (const f of [...prepared]) if (![...engine.running.values()].some((r) => r.file === f)) prepared.delete(f);
    const files = [...new Set([...engine.wantedFiles(), ...prepared])];
    const key = files.join('|');
    if (key === decodedKey || !state.audioReady) return;
    decodedKey = key;
    for (const f of [...decodeSent]) if (!files.includes(f)) decodeSent.delete(f);
    audioCmd({ op: 'keep', urls: files.map(fileUrl) });
    for (const f of files) {
      const abs = playPath(f);
      if (!abs || !f) continue;
      if (decodeSent.has(f)) continue;            // (already there: a long track's bytes are not read and sent again each time the list of wanted ones changes)
      decodeSent.add(f);
      // (the native engine reads the file itself, by its path: its bytes are not read here only to be left out)
      if (router.status().using === 'native') { audioCmd({ op: 'decode', url: fileUrl(f), file: f, bytes: new Uint8Array(0) }); continue; }
      fs.promises.readFile(abs)
        // (no longer wanted by the time it has been read: not sent, or it would be decoded after the `keep` that let it go, and held)
        .then((bytes) => { if (decodeSent.has(f)) audioCmd({ op: 'decode', url: fileUrl(f), file: f, bytes }); })
        .catch((err) => { decodeSent.delete(f); log(`[file] cannot read ${f} to decode: ${err.message}`); });
    }
  }

  // ── the document → the engine, the mixer, the modules ───────────────────
  let filesKey = '', midiKey = '';
  function applyDocument(reason: string) {
    rev++;
    const doc = document.doc;
    // a level changed on a sound that is playing is heard at once
    const before = new Map<string, number>();
    for (const [id] of engine.running) before.set(id, Number(engine.byId.get(id)?.gainDb) || 0);
    try { engine.load(show.toEngineDoc(doc)); } catch (err) { log(`[show] the engine could not load the list: ${(err as Error).stack || err}`); notice(t('Could not load the show: {error}', { error: (err as Error).message }), 8000); }
    for (const [id, was] of before) {
      const c = engine.byId.get(id);
      if (c && (Number(c.gainDb) || 0) !== was) engine.trim(id, (Number(c.gainDb) || 0) - was);
    }
    engine.panicFade = Number(doc.settings.go.panicFade) >= 0 ? Number(doc.settings.go.panicFade) : 1;
    engine.limits = cleanLimits(doc.settings.audio.levels);
    engine.busRules = kinds.rulesOf(doc.settings.audio);      // what the buses' kinds ask of a stop and a start (core/engine/sound-kinds.ts)
    sendMixer();
    sendDesigns();
    readVoices();
    stage.configure(doc.settings);
    configureNetwork();
    lighting.configure(doc.settings.light);
    const key = [...engine.files(), ...engine.stills()].join('|') + '|' + (document.showDir || '');
    if (key !== filesKey || reason === 'open') { filesKey = key; probe(); }
    // a MIDI File cue's length is its file's, read here (the list shows it, and an auto-follow needs it)
    const mids: string[] = []; show.walk(doc, (c) => { if (c.type === 'midifile' && c.file && !mids.includes(c.file)) mids.push(c.file); });
    const midKey = mids.join('|') + '|' + (document.showDir || '');
    if (midKey !== midiKey || reason === 'open') { midiKey = midKey; midiFiles.clear(); for (const f of mids) { midiFiles.set(f, transport.lengthOf(f)); engine.setDuration(f, midiFiles.get(f)!); } }
    reconcileModules();
    schedulePush();
  }
  function sendMixer() {
    const a = document.doc.settings.audio;
    // the outputs first (their trims, and the ones cues, audition and the effects send to), then the effects, then the buses and their sends
    const r = routing.settingsOf(a);
    audioCmd({ op: 'outputs', trims: r.trims, use: routing.outputsUsed(document.doc) });
    audioCmd({ op: 'fx', ...r.fx });
    // (a level a Mix cue has moved stays where the cue put it through an edit; Reset puts the saved levels back)
    audioCmd({ op: 'buses', list: a.buses.map((b) => (mixLevels.has(b.id) ? { ...b, db: mixLevels.get(b.id) } : b)) });
    audioCmd({ op: 'masterDb', db: state.muted ? -60 : Number(a.masterDb) || 0 });
    audioCmd({ op: 'limiter', on: a.limiter !== false });
    // ducking by kind (music and ambience under voices), as rules (core/audio/kinds.ts)
    const rules = kinds.duckRules(a);
    duckKeys = new Set(rules.flatMap((r) => r.keys));
    state.duckOn = rules.length > 0;
    audioCmd({ op: 'ducker', rules });
    // the monitor feed: a mono copy of outputs 1–2 on one more output (the audio window counts outputs from 0)
    const mon: Partial<NonNullable<typeof a.monitor>> = a.monitor || {};
    audioCmd({ op: 'monitor', on: !!mon.on, out: Math.max(2, Math.round(Number(mon.out) || 3) - 1), db: Number.isFinite(Number(mon.db)) ? Number(mon.db) : -12 });
    sendMics();
  }
  function probe() {
    if (!state.audioReady) return;
    engine.missing.clear(); lostFiles.clear();
    peaks.clear(); speechOf.clear(); kindGuess.clear();
    const files = engine.files().filter((f): f is string => !!f);
    for (const f of [...files, ...engine.stills()]) { const abs = document.resolveFile(f); if (!abs || !fs.existsSync(abs)) { if (!engine.missing.has(f)) showLog.add('error', `missing file: ${f}`); engine.setMissing(f); lostFiles.gone(f); } }
    // how many channels each sound has, where it is not two (the inspector draws a row of outputs for each)
    state.channels = {};
    for (const f of files) { const n = engine.missing.has(f) ? 0 : routing.wavChannels(document.resolveFile(f)!); if (n && n !== 2) state.channels[f] = n; }
    audioCmd({ op: 'probe', files: files.filter((f) => !engine.missing.has(f)).map((f) => ({ file: f, url: fileUrl(f) })) });
  }
  /** `keep`: the same show carrying on somewhere else (Save As), so what is sounding plays on. */
  let showLogFor: string | null | undefined;                   // the folder the show log's sitting is in
  function bind(doc: ShowDocument, keep = false) {
    // (a show with no folder that is being left: whoever replaces it has asked, or it has just been saved to a folder)
    if (document && document !== doc && !document.showDir) document.dropJournal();
    document = doc;
    state.imported = null; state.outside = null; startedAs = null;
    if (!keep) { mixLevels.clear(); micsLive = {}; micsTakes = null; if (micsTake) micsRecord(false); }       // (Mute all is kept: the operator's hand, lifted only by them)
    document.on('change', ({ reason }: { reason: string }) => applyDocument(reason));
    document.on('proposal', () => schedulePush());
    if (!keep) { stopRecording(); playlog.endAll(); transport.stop(); engine.reset(); audioCmd({ op: 'stopAll' }); stage.clear(); lightFails.clear(); netFails.clear(); lastSent.clear(); lastLoad.clear(); rig.opened(); }
    // a sitting of the show log for each show opened (an untitled show's goes in this computer's own logs folder)
    if (!keep || document.showDir !== showLogFor) { showLogFor = document.showDir; showLog.open(document.showDir ? path.join(document.showDir, 'logs') : userDir ? path.join(userDir, 'logs') : null, document.doc.title); }
    lastBackupAt = Date.now();
    applyDocument('open');
    watchOutside();
  }

  // ── modules ───────────────────────────────────────────────────────────
  // The web remote's key is this computer's, never the show's (a key that lets anyone press GO does not belong in a
  // file that is shared or put in git): the same for a show every time it opens on this computer, and not to be worked
  // out from the show's id alone (OSC control tells anyone who asks /workspaces what that is). So it is made with a
  // secret of this computer's, kept in its config.json; a key an older app had written into the show is kept there too
  // (`remoteKeys`), so a tablet given that address goes on working.
  let remoteSalt = '';
  function remoteKey() {
    const kept = ((getConfig() || {}).remoteKeys || {})[document.doc.id];
    if (kept) return kept;
    if (!remoteSalt) {
      remoteSalt = String((getConfig() || {}).remoteSalt || '');
      if (!/^[0-9a-f]{32}$/.test(remoteSalt)) { remoteSalt = require('crypto').randomBytes(16).toString('hex'); saveConfig({ remoteSalt }); }
    }
    return require('crypto').createHash('sha256').update(`remote:${document.doc.id}:${remoteSalt}`).digest('hex').slice(0, 16);
  }
  const running = new Map<string, ModuleInstance>();        // id -> instance
  const runningCfg = new Map<string, string>();     // id -> JSON of the config it was started with
  /** A module's settings in the show, by its id. */
  function moduleCfg(doc: ShowDoc, id: string): ModuleConfig { return (doc.modules || {})[id as keyof Modules] || {}; }
  function reconcileModules() {
    for (const def of MODULES) {
      let cfg = moduleCfg(document.doc, def.id);
      // the lighting desk is set up once: with no address of its own, the module sends to the desk's patch (Settings ▸ Integrations ▸ Network)
      if (def.id === 'lighting-desk' && !cfg.host) {
        const p = document.doc.settings.network.patches.find((x) => def.KINDS![x.device!] && x.host);
        if (p) cfg = { ...cfg, host: p.host, port: p.port, kind: p.device, fromPatch: p.name || def.KINDS![p.device!].label };
      }
      // a test run starts only the modules that open no socket of their own (the hub records and sends nothing then)
      // (and a show from another computer starts none until it is turned on)
      const want = !!cfg.enabled && !away && !(smoke && !net && !process.env.EC_SMOKE_MODULES && !['osc-control', 'show-feedback'].includes(def.id));
      const key = want ? JSON.stringify(cfg) : '';
      if ((runningCfg.get(def.id) || '') === key) continue;
      const old = running.get(def.id);
      if (old) { try { old.stop(); } catch (err) { log(`[${def.id}] stop: ${(err as Error).message}`); } running.delete(def.id); }
      runningCfg.set(def.id, key);
      if (!want) continue;
      try {
        const inst = def.create({ log: (l: string) => log(`[${def.id}] ${l}`), changed: schedulePush, host: api, net: hub, failed: lightFailed });
        inst.start(cfg);
        running.set(def.id, inst);
        log(`[${def.id}] started`);
      } catch (err) { log(`[${def.id}] could not start: ${(err as Error).stack || err}`); }
    }
  }
  /** A module's setting as Settings draws it: its words in the app's language (the modules' tables are in core/i18n/tables.ts). */
  function fieldWords(f: ModuleField): ModuleField {
    const labels = f.labels && typeof f.labels === 'object' ? Object.fromEntries(Object.entries(f.labels as Record<string, string>).map(([k, v]) => [k, t(v)])) : undefined;
    return { ...f, label: t(f.label), ...(typeof f.help === 'string' ? { help: t(f.help) } : {}), ...(f.placeholder ? { placeholder: t(f.placeholder) } : {}), ...(labels ? { labels } : {}) };
  }
  function moduleStates() {
    return MODULES.map((def) => {
      const inst = running.get(def.id);
      let status: ModuleStatus | null = null;
      try { status = inst ? inst.status() : null; } catch (err) { status = { ok: false, text: (err as Error).message }; }
      const enabled = !!moduleCfg(document.doc, def.id).enabled;
      return { id: def.id, name: t(def.name), summary: t(def.summary), details: def.details ? t(def.details) : '', fields: def.fields.map(fieldWords), enabled, running: !!inst, status: !inst && enabled && away ? { ok: false, text: t('off: this show came from another computer') } : status, ...(away && enabled ? { away: true } : {}) };
    });
  }

  // ── the hidden audio window ───────────────────────────────────────────
  function startAudio() {
    if (audioWin && !audioWin.isDestroyed()) return;
    audioWin = new BrowserWindow({
      show: false, width: 200, height: 100,
      // (--expose-gc: the audio window asks for its memory back when it lets go of decoded sound; see `tidy` in audio.html)
      webPreferences: { preload: path.join(__dirname, '../audio/preload.js'), backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', additionalArguments: ['--js-flags=--expose-gc'] },
    });
    audioWin.loadFile(path.join(__dirname, '../audio/audio.html'), smoke && !devices ? { query: { silent: '1', outs: '8' } } : {});      // (a test run plays to no device, one that it pretends has eight outputs)
    audioWin.webContents.on('render-process-gone', (_e, d) => {
      log(`[audio] the audio window died (${d.reason}); making a new one`);
      router.windowGone();          // (what it was playing is gone with it, if it was the one playing)
      usbNow = null; usbWaiting.length = 0; usbHeld.clear(); usbWhy.clear(); lighting.output.usbGone(t('the audio window restarted'));      // (its serial ports went with it: each is opened again)
      audioWin = null;
      setTimeout(startAudio, 500);
    });
    audioWin.on('closed', () => { audioWin = null; });
    // (only this window is ever given a serial port, and only one a universe is waiting for)
    audioWin.webContents.session.on('select-serial-port', (e, list, wc, pick) => {
      e.preventDefault();
      let id = '';
      try { if (audioWin && !audioWin.isDestroyed() && wc === audioWin.webContents) id = chooseSerial(list); } catch (err) { log(`[light] USB DMX: ${(err as Error).stack || err}`); }
      pick(id);
    });
  }
  // (through the router: while the native engine plays, only what is still the window's counts of what it says)
  ipcMain.on('audio-event', (_e: IpcMainEvent, ev: AudioEvent) => { try { router.fromWindow(ev); } catch (err) { log(`[audio] event ${ev && ev.type}: ${(err as Error).stack || err}`); } });
  function onAudioEvent(ev: AudioEvent) {
    switch (ev.type) {
      case 'ready': {
        // (the engine that makes the sound is ready: the audio window, or the native engine; either starts knowing nothing)
        state.audioReady = true;
        const want = chosenOutput();
        if (!smoke || devices) outWatch = deviceWatch.step(null, { type: 'chosen', id: want.id || 'default', label: want.label }).state;
        if (router.status().using === 'native' || relist) { relist = false; audioCmd({ op: 'devices' }); }      // (the window lists its own as it opens)
        if (want.id && want.id !== 'default' && (!smoke || devices)) audioCmd({ op: 'sink', id: want.id });
        irSent.clear(); decodeSent.clear();          // (a new engine has no impulse responses and nothing decoded)
        micsSent = ''; sendMixer(); probe(); decodedKey = ''; decodeAhead(); ltcInKey = ''; listenForLtc();
        schedulePush();
        break;
      }
      case 'duration': trimEndAt(ev.file, ev.secs); if (probeWaits.has(ev.file)) { probeWaits.get(ev.file)!(ev.secs); probeWaits.delete(ev.file); } engine.setDuration(ev.file, ev.secs); break;
      case 'mode': engine.setExact(ev.key, ev.exact); break;
      case 'decoded': if (ev.error) log(`[${lostFiles.why(ev.file) ? 'file' : 'audio'}] could not decode ${ev.file}: ${ev.error}`); break;
      case 'missing': if (probeWaits.has(ev.file)) { probeWaits.get(ev.file)!(0); probeWaits.delete(ev.file); break; } engine.setMissing(ev.file); void lostFiles.failed(ev.file).then(schedulePush); log(`[file] cannot play ${ev.file}`); break;
      case 'ended': playlog.ended(ev.key); engine.audioEnded(ev.key); break;
      case 'where': stage.soundAt(ev); break;
      // (the audio window has dropped it; told again so the two can never disagree about what is sounding)
      case 'error': playlog.ended(ev.key); showLog.add('error', `${nameOf(ev.key)} cannot be played: ${ev.detail || 'its file cannot be read'}`); if (!fileFailed(ev.key, ev.detail)) log(`[audio] ${ev.key}: ${ev.detail || 'cannot play'} (${ev.url})`); audioCmd({ op: 'stop', key: ev.key }); engine.audioEnded(ev.key); break;
      case 'devices': state.devices = ev.list; state.inputs = ev.inputs || []; state.inputIds = ev.inputIds || []; if (!smoke || devices) state.device = typeof ev.current === 'string' && ev.current ? ev.current : 'default'; watchOutput({ type: 'devices', list: ev.list || [] }); if (ltcInKey && (!ltcInputStillThere() || state.ltcIn)) { ltcInKey = ''; listenForLtc(); } schedulePush(); break;   // the chosen input went away, or is back after a failure: try again
      case 'sink':
        // (a move made by the watcher, to the default and back, is not the operator's choice: it is not kept as one)
        if (ev.fallback) { if (ev.ok) { state.device = ev.id; state.deviceOk = true; state.deviceDetail = ''; } else log(`[audio] the output could not be moved to ${ev.id}: ${ev.detail || ''}`); schedulePush(); break; }
        state.deviceOk = !!ev.ok; state.deviceDetail = ev.ok ? '' : String(ev.detail || '');
        if (ev.ok) { state.device = ev.id; keepOutput(ev.id, (state.devices.find((d) => d.id === ev.id) || {}).label || ''); }
        else if (watchOutput({ type: 'refused' })) { /* said by the watcher: the show is on the default until it shows up */ }
        else notice(t('Could not use that output: {why}', { why: state.deviceDetail }), 6000);
        schedulePush();
        break;
      case 'outputs': if (state.outputs !== ev.channels) { state.outputs = ev.channels; schedulePush(); } break;
      case 'outch': state.outCh = ev.ch || []; break;
      case 'midi-ports': state.midi = { inputs: ev.inputs || [], outputs: ev.outputs || [], error: ev.error || '' }; schedulePush(); break;
      case 'midi-in': midiIn(ev.bytes, ev.port, ev.at); break;
      // a USB DMX interface: opened on the port chosen for it, not found, or gone with its cable
      case 'dmx-usb': {
        const held = usbHeld.get(ev.id), why = usbWhy.get(ev.id);
        usbWhy.delete(ev.id);
        if (ev.state !== 'open') usbHeld.delete(ev.id);
        lighting.output.usbState(ev.id, { state: ev.state, name: held ? held.name : '', detail: ev.detail || why || '' });
        if (usbNow && usbNow.id === ev.id && ev.state !== 'lost') { usbNow = null; usbNext(); }
        break;
      }
      // LTC: a frame heard on the input (and when its last bit ended); and an output that could not carry it
      case 'tc-in': transport.ltcIn(ev.frame, clockOf(ev.at)); break;
      case 'ltc': if (!ev.ok) { log(`[timecode] LTC ${ev.key || ''}: ${ev.detail}`); notice(t('LTC is not going out: {why}', { why: ev.detail || '' }), 8000); } break;
      case 'mics-rec': {
        const tk = micsTake;
        if (!tk) break;
        if (ev.rate) tk.writer.setRate(ev.rate);
        if (ev.key && ev.pcm) { try { tk.writer.write(ev.key, Buffer.from(ev.pcm.buffer, ev.pcm.byteOffset, ev.pcm.byteLength)); } catch (err) { log(`[mics] take: ${(err as Error).message}`); notice(t('Recording the mics stopped: {error}', { error: (err as Error).message }), 10000); audioCmd({ op: 'mics-rec', on: false }); closeTake(tk); } }
        if (ev.done) closeTake(tk);
        break;
      }
      case 'mics-replay':
        if (ev.ended || !ev.ok) {
          if (state.micsReplay) showLog.add('show', ev.ok ? 'The replay ended: the mics are back' : `The replay could not play: ${ev.detail || ''}`);
          if (!ev.ok) notice(t('The take could not be replayed: {why}', { why: ev.detail || '' }), 10000);
          state.micsReplay = null;
          if (micsDesign && micsDesign.source === 'take') { micsDesign.source = 'live'; micsDesign.heard = { dry: [], wet: [] }; }
          schedulePush();
        }
        break;
      case 'mics-input': {
        const was = state.micsInput;
        state.micsInput = { ok: ev.ok, label: ev.label, channels: ev.channels, detail: ev.detail, missing: ev.missing || [] };
        if (!ev.ok && (!was || was.ok)) { log(`[mics] ${ev.label}: ${ev.detail || 'not open'}`); showLog.add('error', `mic rig: ${ev.label}: ${ev.detail || 'not open'}`); notice(t('The mic rig’s input: {why}', { why: ev.detail || t('it could not be opened') }), 10000); }
        else if (ev.ok && was && !was.ok) { log(`[mics] ${ev.label} is back`); notice(t('The mic rig’s input is back ({input}).', { input: ev.label }), 5000); }
        schedulePush();
        break;
      }
      case 'ltc-in': state.ltcIn = ev.ok ? '' : String(ev.detail || t('the input could not be opened')); if (!ev.ok) log(`[timecode] LTC in: ${state.ltcIn}`); schedulePush(); break;
      // the show's sound being recorded: 16-bit stereo, a quarter of a second at a time, straight to the file
      case 'rec': if (recording) { recording.rate = ev.rate; const b = Buffer.from(ev.pcm.buffer, ev.pcm.byteOffset, ev.pcm.byteLength); try { fs.writeSync(recording.fd, b); recording.bytes += b.length; } catch (err) { log(`[rec] ${(err as Error).message}`); stopRecording(); notice(t('Recording stopped: {error}', { error: (err as Error).message }), 8000); } } break;
      case 'recording': if (recording) recording.rate = ev.rate; break;
      case 'operror':
        log(`[audio] ${ev.op}${ev.key ? ` ${ev.key}` : ''} failed: ${ev.detail}`);
        // (what the native engine cannot do yet for a cue is said once a sitting for each kind of command: the sound plays
        // without it. The mixer's commands, sent whether or not a show uses them, are only logged.)
        if (router.status().using === 'native' && ev.key && /not in the native engine/i.test(String(ev.detail || '')) && !nativeLacks.has(ev.op)) { nativeLacks.add(ev.op); notice(t('The native engine cannot do {op} yet: the sound plays without it.', { op: ev.op }), 6000); }      // i18n: {op} is the name of an internal command, e.g. "sweep"
        break;
      // the output going away under the show (an interface unplugged): said at once, where the operator is looking
      case 'ctx':
        log(`[audio] context ${ev.error ? 'ERROR (the output failed)' : ev.state}`);
        // (its clock has stopped though it says it is running: a dead output that gave no error. Said, and nothing moved:
        // on this alone the show is not taken off the output the operator chose.)
        if (ev.state === 'stalled') { state.deviceOk = false; state.deviceDetail = 'the output has stopped taking sound'; showLog.add('warning', 'The sound output has stopped taking sound.'); notice(t('The sound output has stopped taking sound. If nothing is heard, choose the output again in Settings ▸ Audio.'), 20000); schedulePush(); break; }
        if (ev.state === 'moving') { if (state.deviceDetail === 'the output has stopped taking sound') { state.deviceOk = true; state.deviceDetail = ''; showLog.add('show', 'The sound output is taking sound again.'); notice(t('The sound output is taking sound again.'), 6000); schedulePush(); } break; }
        // (A context is suspended for a moment by a change of output, and a device that is pulled says both "error" and
        // "suspended": seen on a real interface, the second arrived a millisecond after the show had been moved, was
        // taken for the new output failing too, opened it a second time, and put "The sound output stopped" over the
        // notice that said where the sound had gone. A state that is not an error, just after a change was asked for, is
        // that change.)
        if (!ev.error && !ev.late && (ev.state === 'suspended' || ev.state === 'interrupted') && Date.now() - sinkAskedAt < 2000) break;
        if (ev.error || ev.state === 'suspended' || ev.state === 'interrupted') {
          // the chosen device gone: the show moves to the system default (and back when it returns); already on the default: it is opened again
          const moved = (!smoke || devices) && watchOutput({ type: 'failed' });
          if ((!smoke || devices) && !moved && state.deviceOk !== false) notice(t('The sound output stopped. Choose one in Settings ▸ Audio, then restart what was playing.'), 15000);
          if (ev.error && !moved) { state.deviceOk = false; state.deviceDetail = 'the output failed'; }
          schedulePush();
        }
        else if (ev.state === 'running' && state.deviceOk === false && !state.deviceDetail.includes('could not')) { state.deviceOk = true; state.deviceDetail = ''; schedulePush(); }
        break;
      case 'level': state.monitorPeak = ev.monitor == null ? null : ev.monitor; state.level = ev.channels; state.busPeaks = ev.buses; state.outPeaks = ev.outs || []; state.ducking = !!ev.ducking; state.ducked = ev.ducked || []; state.limiting = !!ev.limiting && ev.voices > 0; state.voices = ev.voices; state.cuePeaks = ev.cues || {}; state.micMeters = ev.mics || {}; state.micsCounts = ev.micsInput || null; designHeard(ev.mics);
        // (the native engine says when the device played a buffer it had not filled: a click or a gap, put in the show log)
        if (typeof ev.xruns === 'number' && ev.xruns > xrunsSaid) { if (xrunsSaid >= 0) showLog.add('warning', `The native audio engine missed ${ev.xruns - xrunsSaid} audio buffer${ev.xruns - xrunsSaid === 1 ? '' : 's'} (a click or a gap in the sound).`); xrunsSaid = ev.xruns; }
        break;
      case 'pcm': {
        let found = null;
        if (ev.samples) { try { found = tempoMap(ev.samples, ev.rate); } catch (err) { log(`[tempo] ${ev.file}: ${(err as Error).message}`); } } else log(`[tempo] could not read ${ev.file}: ${ev.error || ''}`);
        log(`[tempo] ${ev.file}: ${found ? `${found.bpm} bpm, confidence ${found.confidence}${found.covers != null ? `, holds ${Math.round(found.covers * 100)}%` : ''}${found.sections && found.sections.length ? `, then ${found.sections.map((x) => `${x.bpm} from ${x.from} s`).join(', ')}` : ''}` : 'none'}`);
        // (what kind of sound it is, from the same reading: asked for when a sound is added)
        if (ev.samples && guessWanted.delete(ev.file)) { try { kindGuess.set(ev.file, kinds.guessKind(ev.samples, ev.rate, { tempo: found })); } catch (err) { log(`[kinds] ${ev.file}: ${(err as Error).message}`); } }
        settleTempo(ev.file, found);
        for (const done of pcmWaits.get(ev.file) || []) done(ev.samples ? { samples: ev.samples, rate: ev.rate! } : null);
        pcmWaits.delete(ev.file);
        break;
      }
      case 'peaks': peaks.set(ev.bins && ev.bins !== PEAK_BINS ? `${ev.file}|${ev.bins}` : ev.file, ev.peaks ? { peaks: ev.peaks, rms: ev.rms || null } : null); schedulePush(); break;
      case 'monitor': state.monitor = { on: !!ev.on, wanted: !!ev.wanted, out: (Number(ev.out) || 0) + 1 }; schedulePush(); break;
      default: break;
    }
  }
  // ── the output device, watched (core/audio/device-watch.ts decides; this carries it out and says so) ──
  let outWatch: WatchState = { wanted: null, fallback: null };
  let revivedAt = 0;                   // when an output that had stopped was last opened again (tried again every ten seconds, not at every message that it is still stopped)
  let sinkAskedAt = 0;                 // when the output was last asked to change (by the watcher or the operator)
  const sinkTo = (id: string) => { sinkAskedAt = Date.now(); if (smoke && !devices) onAudioEvent({ type: 'sink', id, ok: true, fallback: true }); else audioCmd({ op: 'sink', id, fallback: true }); };      // (a test run opens no device, ever)
  const FLAKY_MS = 60000;
  let returnedAt = 0;                  // when the show last went back to a chosen output that had returned
  let backTo: { id: string; label: string } | null = null;      // the chosen output, back while sound was playing: gone back to when nothing is
  function returnWhenQuiet() {
    if (!backTo || engine.running.size) return;
    const to = backTo; backTo = null;
    returnedAt = Date.now();
    log(`[audio] nothing is playing: the show returns to ${to.label}`);
    sinkTo(to.id);
    notice(t('{output} is back: playing on it again.', { output: to.label }), 8000);
  }
  function watchOutput(event: WatchEvent) {
    if (event.type === 'chosen') backTo = null;
    const r = deviceWatch.step(outWatch, event);
    outWatch = r.state;
    const a = r.action;
    if (!a) return false;
    const name = a.label || t('The chosen output');
    if (a.do === 'fallback') {
      backTo = null;
      log(`[audio] ${name} is gone: on the system default output until it returns`);
      sinkTo('default');
      notice(t('{output} has gone: playing on this computer’s output until it is back. Restart anything that stopped.', { output: name }), 15000);
    } else if (a.do === 'return') {
      // Back at once: the house hears the interface, not this computer's own output, and a sound left there until
      // its cue ended might not be heard at all. Opening an output again is a short gap in what is playing, though,
      // and a cable that is going comes and goes: one that was back less than a minute ago and went again is not gone
      // back to under a playing sound a second time. Then the move waits until nothing is playing (returnWhenQuiet),
      // and the operator may make it sooner.
      const flaky = Date.now() - returnedAt < FLAKY_MS;
      if (flaky && engine.running.size) {
        backTo = { id: a.id!, label: name };
        log(`[audio] ${name} is back again: the show returns to it when nothing is playing`);
        notice(t('{output} is back, for the second time in a minute. Playing stays on this computer’s output until nothing is playing, so the sound is not interrupted again; to move now, choose it in Settings ▸ Audio.', { output: name }), 15000);
      } else {
        returnedAt = Date.now();
        log(`[audio] ${name} is back: the show returns to it`);
        sinkTo(a.id!);
        notice(t('{output} is back: playing on it again.', { output: name }), 8000);
      }
    } else if (a.do === 'revive') { if (Date.now() - revivedAt < 10000) return false; revivedAt = sinkAskedAt = Date.now(); if (!smoke || devices) audioCmd({ op: 'sink', id: outWatch.wanted && !outWatch.fallback ? outWatch.wanted.id : 'default', fallback: true }); return false; }
    schedulePush();
    return true;
  }

  // ── tempo: found in a file's sound, written to a cue only when the operator asks ──
  function settleTempo(file: string, found: Found) {
    tempos.set(file, found);
    for (const done of tempoWaits.get(file) || []) done(found);
    tempoWaits.delete(file);
  }
  function tempoIn(file: string): Promise<Found> {
    if (tempos.has(file)) return Promise.resolve(tempos.get(file)!);
    const abs = playPath(file);
    if (!abs || !fs.existsSync(abs) || !audioWin) return Promise.resolve(null);
    return new Promise<Found>((resolve) => {
      const waiting = tempoWaits.get(file) || [];
      waiting.push(resolve); tempoWaits.set(file, waiting);
      if (waiting.length > 1) return;
      fs.promises.readFile(abs).then((bytes) => audioCmd({ op: 'pcm', file, bytes })).catch(() => settleTempo(file, null));
      setTimeout(() => { if (tempoWaits.has(file)) { tempoWaits.delete(file); for (const done of waiting) done(null); } }, 90000);
    });
  }
  /** A file's sound, as the audio window decodes it for the tempo (mono, 11 kHz): asked for each time, not kept. */
  function pcmIn(file: string): Promise<{ samples: Float32Array; rate: number } | null> {
    const abs = playPath(file);
    if (!abs || !fs.existsSync(abs) || !audioWin) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiting = pcmWaits.get(file) || [];
      waiting.push(resolve); pcmWaits.set(file, waiting);
      if (waiting.length > 1) return;
      fs.promises.readFile(abs).then((bytes) => audioCmd({ op: 'pcm', file, bytes })).catch(() => { if (pcmWaits.get(file) === waiting) { pcmWaits.delete(file); for (const done of waiting) done(null); } });
      setTimeout(() => { if (pcmWaits.get(file) === waiting) { pcmWaits.delete(file); for (const done of waiting) done(null); } }, 90000);
    });
  }
  /** Find loop regions that go round cleanly in one Audio cue's sound (core/audio/loops.ts), on its beat grid if it
   *  has one (or one found now, not kept), and add them to its loop regions as one edit. Only when asked. */
  async function findLoopsIn(id: string) {
    const cue = show.index(document.doc).byId.get(id);
    if (!cue || cue.type !== 'audio' || !cue.file) return { error: t('Find loops works on an Audio cue with a file.') };
    const pcm = await pcmIn(cue.file);
    if (!pcm) return { error: t('The sound could not be read.') };
    let tempo: TempoIn | null = cue.tempo || null;
    if (!tempo) { const t = tempos.get(cue.file) ?? (() => { try { return tempoMap(pcm.samples, pcm.rate); } catch { return null; } })(); tempo = t && t.confidence >= MIN_CONFIDENCE ? t : null; }
    const own: Region[] = Array.isArray(cue.loops) ? cue.loops : [];
    const found = findLoops(pcm.samples, pcm.rate, { tempo, from: Number(cue.from) || 0, to: cue.cutAt != null ? Number(cue.cutAt) : null, max: 4 })
      .filter((g) => !own.some((o) => Math.min(o.end, g.end) - Math.max(o.start, g.start) > 0.25 * Math.min(o.end - o.start, g.end - g.start)));
    log(`[loops] ${cue.file}: ${found.map((g) => `${g.start}–${g.end} (${g.score})`).join(', ') || 'none'}`);
    if (!found.length) { notice(t('No clean loops found in this sound. Draw one on its waveform instead.'), 6000); return { found: 0 }; }
    const name = (g: FoundLoop) => (g.bars ? `${g.bars} bars` : `${Math.round(g.end - g.start)} s`);
    const loops = [...own, ...found.map((g) => ({ start: g.start, end: g.end, name: name(g) }))].sort((p, q) => p.start - q.start);
    document.edit([{ op: 'cue.set', id, props: { loops } }], { label: found.length === 1 ? 'loop found' : `${found.length} loops found` });
    notice(tempo ? tn(found.length, '{n} loop found, on the beat grid. Hold one with L or a click; undo takes them away.', '{n} loops found, on the beat grid. Hold one with L or a click; undo takes them away.')
      : tn(found.length, '{n} loop found. Hold one with L or a click; undo takes them away.', '{n} loops found. Hold one with L or a click; undo takes them away.'), 7000);
    return { found: found.length, loops: found };
  }
  /** Find the tempo of the audio cues named (or of every one that has none), and keep what is found as one edit. */
  async function findTempos({ ids = null, again = false }: { ids?: string[] | null; again?: boolean } = {}) {
    const cues: Cue[] = [];
    const walk = (list: Cue[]) => { for (const c of list) { if (c.type === 'audio' && c.file && (ids ? ids.includes(c.id) : !c.tempo)) cues.push(c); if (c.children) walk(c.children); } };
    for (const l of document.doc.lists) walk(l.cues);
    const ops: EditOp[] = [], results: Record<string, Found> = {};
    for (const c of cues) {
      if (again) tempos.delete(c.file!);
      const r = await tempoIn(c.file!);
      results[c.id] = r;
      if (r && r.confidence >= MIN_CONFIDENCE) ops.push({ op: 'cue.set', id: c.id, props: { tempo: { bpm: r.bpm, first: r.first, bar: 4, confidence: r.confidence, ...(r.sections && r.sections.length ? { sections: r.sections.map((x) => ({ from: x.from, bpm: x.bpm, first: x.first, bar: 4 })) } : {}) } } });
    }
    if (ops.length) document.edit(ops, { label: ops.length === 1 ? 'tempo found' : `tempo found in ${ops.length} sounds` });
    // say what was not found, and where: a sound with no steady pulse, or one this could not choose a reading for
    const none = cues.filter((c) => !(results[c.id] && results[c.id]!.confidence >= MIN_CONFIDENCE)).map((c) => c.name || path.basename(String(c.file)).replace(/\.[a-z0-9]+$/i, ''));
    if (cues.length === 1 && none.length) notice(t('No steady beat found in {name}, so no tempo was given to it.', { name: none[0] }), 9000);
    else if (cues.length > 1 || none.length) notice(none.length ? tn(cues.length, 'Tempo found in {found} of {n}. Not in: {names}. Check the bar lines in each Clip view.', 'Tempo found in {found} of {n}. Not in: {names}. Check the bar lines in each Clip view.', { found: ops.length, names: `${none.slice(0, 4).join(', ')}${none.length > 4 ? '…' : ''}` })
      : tn(cues.length, 'Tempo found in {found} of {n}. Check the bar lines in each Clip view.', 'Tempo found in {found} of {n}. Check the bar lines in each Clip view.', { found: ops.length }), 9000);
    return { looked: cues.length, found: ops.length, results };
  }
  /** `detail`: finer slices, for a waveform that is zoomed into (the inspector's). */
  function peaksFor(file: string, detail = false): Peaks | 'pending' | null | undefined {
    const bins = detail ? PEAK_DETAIL : PEAK_BINS, key = detail ? `${file}|${bins}` : file;
    if (peaks.has(key)) return peaks.get(key);
    const abs = playPath(file);
    if (!abs || !fs.existsSync(abs) || mediaKind(file)) { peaks.set(key, null); return null; }      // (a video is not read whole to draw its sound)
    // Neither a WAV (read here, a piece at a time) nor anything else (decoded by the audio window) is read in one go
    // on this thread: a waveform is first wanted just as its sound starts, and the cue engine's timers run here.
    peaks.set(key, 'pending');
    const decode = () => fs.promises.readFile(abs).then((bytes) => { if (peaks.get(key) === 'pending') audioCmd({ op: 'peaks', file, bins, bytes }); })
      .catch(() => { if (peaks.get(key) === 'pending') { peaks.set(key, null); schedulePush(); } });
    if (/\.wav$/i.test(abs)) wavPeaksLater(abs, bins).then((wav) => { if (peaks.get(key) !== 'pending') return; if (wav) { peaks.set(key, wav); schedulePush(); } else decode(); });
    else decode();
    return 'pending';
  }

  // ── what the views are sent ───────────────────────────────────────────
  let rowsFor = -1, rows: Row[] = [], labels: Record<string, string> = {}, does: Record<string, string> = {}, docForView: ViewDoc | null = null, docProblems: Problem[] = [], triggerRows: TriggerRow[] = [], carts: Record<string, ReturnType<typeof cartOf.layout>> = {};
  let fadeStops: string[] = [];               // Fade cues that stop their target because they were left alone (a fade to silence: cueTypes.stopsTarget)
  function derive() {
    if (rowsFor === rev) return;
    rowsFor = rev;
    const doc = document.doc;
    const { byId } = show.index(doc);
    rows = []; labels = {}; does = {};
    const list = doc.lists.find((l) => l.name === engine.listName) || doc.lists[0];
    const go = (cues: Cue[], depth: number, parent: string | null) => {
      for (const c of cues) {
        const name = c.name || cueTypes.defaultName(c, byId);
        labels[c.id] = name;
        // what a cue with no target does, for the list's Target column: a named Device cue still says "Lantern A ▸ Effect (breathe)"
        // (an unnamed one is already called that); a Mix cue its faders
        if (c.type === 'mix' && c.levels && Object.keys(c.levels).length) does[c.id] = Object.entries(c.levels).map(([b, d]) => `${(doc.settings.audio.buses.find((x) => x.id === b) || { name: b }).name} ${Number(d) > 0 ? '+' : ''}${String(d).replace('-', '−')} dB`).join(', ');
        else if (c.name && DOES.has(c.type)) does[c.id] = cueTypes.defaultName({ ...c, name: '' }, byId);
        rows.push({ id: c.id, depth, parent, type: c.type, number: c.number || '', name, notes: c.notes || '', color: c.color || '' });
        if (c.children) go(c.children, depth + 1, c.id);
      }
    };
    for (const l of doc.lists) { const start = rows.length; go(l.cues, 0, null); if (l !== list) rows.length = start; }
    docProblems = show.problems(doc);
    const floor = cleanLimits(doc.settings.audio.levels).min;
    fadeStops = [];
    show.walk(doc, (c) => { if (c.type === 'fade' && (c.stopTarget === undefined || c.stopTarget === null) && cueTypes.stopsTarget(c, byId.get(c.target!) || null, floor)) fadeStops.push(c.id); });
    for (const [file, secs] of midiFiles) if (!(secs > 0)) show.walk(doc, (c) => { if (c.type === 'midifile' && c.file === file) docProblems.push({ id: c.id, level: 'error', why: t('its file is missing, or is not a MIDI file') }); });
    triggerRows = triggersOf(doc);
    // each cart's buttons, decided in one place (core/show/cart.ts): list id -> { rows, columns, cells, extra }
    carts = Object.fromEntries(doc.lists.filter((l) => l.cart).map((l) => [l.id, cartOf.layout(l)]));
    // the beat grids are the engine's business; the view gets the cues without them
    const strip = (c: Cue): ViewCue => { const { beats, downbeats, ...rest } = c; return { ...rest, ...(beats ? { hasGrid: true } : {}), ...(c.children ? { children: c.children.map(strip) } : {}) }; };
    docForView = { ...doc, lists: doc.lists.map((l) => ({ ...l, cues: l.cues.map(strip) })) };
  }
  function snapshot(full = true) {
    derive();
    const e: Omit<ReturnType<CueEngine['snapshot']>, 'cues'> & { cues?: unknown; poem?: unknown; lastLoad?: number } = engine.snapshot();
    delete e.cues; delete e.poem;
    // (a file that is there but cannot be played says so rather than "missing": a compressed AIFF-C or CAF, or a
    // video the audio window could not open, which is its format)
    const copyFail = (id: string) => { const c = engine.byId.get(id), abs = c && c.file && document.resolveFile(c.file); return abs ? copyFails.get(abs) : null; };
    const noFormat = (id: string) => { const c = engine.byId.get(id); const abs = c && c.picture && c.file && document.resolveFile(c.file); return !!abs && fs.existsSync(abs); };
    const onShare = (id: string) => { const c = engine.byId.get(id); return away && !!c && trust.isRemote(c.file); };
    const lostWhy = (id: string) => lostFiles.why(engine.byId.get(id)?.file);
    const missing: Problem[] = e.problems.filter((p) => /^missing file/.test(p.why)).map((p) => ({ id: p.id, level: 'error', why: onShare(p.id) ? t('its file is on another computer: not opened until you turn on this show’s network features') : copyFail(p.id) ? t('its file cannot be played: it is {why}', { why: copyFail(p.id)! }) : noFormat(p.id) ? t('its file cannot be played here: convert it (the manual says to what)') : lostWhy(p.id) === 'unreadable' ? t('its file cannot be read') : t('its file is missing') }));
    // (one that is there and could not be read at its last GO: still tried, so the engine does not count it out)
    for (const id of engine.byId.keys()) if (lostWhy(id) === 'unreadable' && !missing.some((p) => p.id === id)) missing.push({ id, level: 'error', why: t('its file cannot be read') });
    for (const [id, why] of lightFails) if (engine.byId.has(id)) missing.push({ id, level: 'warning', why: t('its last GO did not reach the lighting desk: {why}', { why }) });
    for (const [id, why] of netFails) if (engine.byId.has(id)) missing.push({ id, level: 'warning', why });
    e.lastLoad = (e.playhead && lastLoad.get(e.playhead)) || 0;
    for (const p of lost()) if (p.id && engine.byId.has(p.id)) missing.push(p as Problem);
    const noOut = (b: Bus) => (Number(b.out) > 1 && Number(b.out) + 1 > state.outputs);
    const a = document.doc.settings.audio;
    return {
      rev,
      ...(full ? { doc: docForView, labels, does, triggers: triggerRows, carts, fadeStops } : {}),
      rows,
      show: { title: document.doc.title, dir: document.showDir, untitled: !document.showDir, dirty: document.dirty, recovered: document.recovered,
              // what is pending, change by change: the view marks each changed control and can put one back
              unsaved: document.unsaved().map((c: AnyChange) => ({ kind: c.kind, id: c.id || null, path: c.path || null, label: c.label || '', text: c.text || '', from: c.from, to: c.to, count: c.count || 0,
                                                         fields: (c.fields || []).map((f: FieldChange) => ({ field: f.field, label: f.label, from: f.from, to: f.to, rawFrom: f.rawFrom === undefined ? null : f.rawFrom })) })),
              canUndo: document.undoStack.length > 0, canRedo: document.redoStack.length > 0,
              undoLabel: (document.undoStack.at(-1) || {}).label || '', warnings: document.warnings },
      problems: [...docProblems, ...missing],
      engine: e,
      mixer: { masterDb: Number(a.masterDb) || 0, outputs: state.outputs, outPeaks: state.outPeaks || [], buses: a.buses.map((b) => ({ ...b, peak: state.busPeaks[b.id] ?? -60, ...(noOut(b) ? { noOutput: true } : {}), ...(mixLevels.has(b.id) && mixLevels.get(b.id) !== b.db ? { live: mixLevels.get(b.id) } : {}) })), level: state.level, limiting: state.limiting,
               ducking: !!state.ducking, duckOn: !!state.duckOn, ducked: state.ducked || [], kinds: Object.fromEntries(a.buses.map((b) => [b.id, kinds.kindOf(b)])), duckingBy: kinds.duckingOf(a), recording: recording ? { file: path.basename(recording.file), secs: Math.round((Date.now() - recording.since) / 1000) } : null, device: state.device, devices: state.devices, inputs: state.inputs || [], inputIds: state.inputIds || [], deviceOk: state.deviceOk,
               // the chosen output is away and the show is on the default meanwhile; the monitor feed, and whether the device has the output it wants
               fallback: outWatch.fallback && outWatch.wanted ? { label: outWatch.wanted.label || t('the chosen output') } : null,
               monitor: { ...(a.monitor || {}), live: !!(state.monitor && state.monitor.on), peak: state.monitorPeak == null ? -60 : state.monitorPeak },
               levels: cleanLimits(a.levels), audioReady: state.audioReady, muted: state.muted,
               // the audio engine: this computer's choice, the one making the sound, one waiting for nothing to play, why the native one was given up
               engine: router.status() },
      // each output's level, the sounds that have other than two channels, and what this device cannot play of the show's routing
      routing: { outCh: state.outCh || [], channels: state.channels || {}, lost: [...lost().filter((p) => !p.id).map((p) => p.why), ...moreOutputsHint()] },
      // each playing sound's own level, by cue id (the meter on its row in the cue list)
      cueLevels: state.cuePeaks || {},
      modules: moduleStates(),
      light: lighting.snapshot(),
      // the mic rig as it is now (core/audio/mics.ts): what cues have changed over the show's settings, the input, the meters
      mics: { design: designView(), live: micsLive, by: Object.fromEntries(Object.keys(micsLive).map((k) => [k, micsBy[k] || 'hand'])), input: state.micsInput || null, muted: !!state.micsMuted, meters: state.micMeters || {}, counts: state.micsCounts || null, recording: micsTake ? { started: micsTake.started, dir: path.basename(micsTake.dir) } : null, replay: state.micsReplay || null, takes: (micsTakes = micsTakes || listTakes(document.showDir)).slice(0, 12).map((t) => ({ dir: t.dir, name: t.name, tracks: t.tracks })), voices: Object.entries(micsModel.VOICES).map(([id, v]) => ({ id, name: v.name, help: v.help || '' })) },
      mode: state.mode,
      imported: state.imported || null,
      outside: state.outside || null,
      added: state.added || null,
      // double-GO protection: how long GO is still locked for (the button shows it)
      goLock: goGuard.lockLeft(),
      proposal: document.proposal ? { id: document.proposal.id, summary: document.proposal.summary, author: document.proposal.author, changes: proposalChanges(document.proposal), counts: document.proposal.counts,
                                      files: (document.proposal.files || []).map((f) => ({ path: f.path, lines: f.lines, replaces: !!f.replaces, text: f.text })) } : null,
      assistant: assistant ? assistant.status({ document, engine, rig: rig.service, imported: state.imported && 'issues' in state.imported ? state.imported : null }) as AssistantView : { available: false } as AssistantView,
      // a place the assistant is pointing at (show_in_app): the main window rings it once and says whether it could
      point: state.point || null,
      rig: rig.snapshot(),
      network: { ...hub.status(), triggers: triggers.length, inputPort: document.doc.settings.network.inputPort },
      midi: { ...state.midi, triggers: midiTriggers.length, learning: !!midiLearner, test: !!smoke && !devices },
      stage: stage.status(),
      timecode: { ...transport.status(), ltcInError: state.ltcIn || '' },
      // outputs held back for a rehearsal: [{ id, label, on }]
      overrides: OVERRIDES.map((o) => ({ ...o, label: outLabel(o.id), on: !!overrides[o.id] })),
      // a show from another computer, with its network features off (the title bar's line and its Turn on)
      away,
      sent: hub.monitor().filter((x) => x.dir === 'out').slice(-12).map((x) => ({ at: x.at, message: x.text, to: x.who, ok: x.ok, why: x.why })),
      // a sound told to go whose file has gone or cannot be read: said in the window until it is put away, or a while
      fileTrouble: fileTrouble && fileTrouble.until > Date.now() && engine.byId.has(fileTrouble.id) ? { id: fileTrouble.id, file: path.basename(fileTrouble.file), why: fileTrouble.why, more: fileTrouble.more, at: fileTrouble.at } : null,
      notice: state.notice && state.notice.until > Date.now() ? state.notice.text : '',
      noticeAt: state.notice && state.notice.until > Date.now() ? state.notice.at : 0,   // (the page shows whichever was said last: this or its own)
    };
  }
  /** What only the running app knows, for the readiness check (core/rig/check.ts `items`). */
  function rigFacts() {
    const label = (id: string) => (state.devices.find((d) => d.id === id) || {}).label || (id === 'default' || !id ? t('this computer’s default output') : String(id));
    const files = new Set<string>(), broken: { id: string; why: string }[] = [];
    show.walk(document.doc, (c) => { if (c.file) { files.add(c.file); if (engine.missing.has(c.file)) broken.push({ id: c.id, why: lostFiles.why(c.file) === 'unreadable' ? t('its file cannot be read') : t('its file is missing') }); } });
    const st = stage.status(), l = lighting.snapshot(), tc = transport.status();
    return {
      saved: { untitled: !document.showDir, dirty: document.dirty, changes: document.dirty ? document.unsaved().length : 0 },
      broken, files: { total: files.size, missing: [...engine.missing].filter((f) => files.has(f)) },
      audio: state.audioReady ? { device: label(state.device), ok: state.deviceOk !== false, fallback: outWatch.fallback && outWatch.wanted ? outWatch.wanted.label || t('the chosen output') : null, outputs: state.outputs,
                                  inputs: (state.inputs || []).length ? state.inputs!.map(String) : null } : undefined,       // (inputs have names only once one has been opened: none listed is "cannot be told")
      stage: { open: !!st.open, waiting: !!st.waiting, label: st.label || '' },
      light: { error: l.outputError || '', held: !!l.held },
      network: hub.status(),
      midi: { outputs: state.midi.outputs, error: state.midi.error },
      modules: moduleStates().map((m) => ({ id: m.id, name: m.name, enabled: m.enabled, running: m.running, status: m.status })),
      timecode: { arriving: !!(tc.in && tc.in.running), text: (tc.in && tc.in.text) || '' },
      overrides: OVERRIDES.map((o) => ({ ...o, label: outLabel(o.id), on: !!overrides[o.id] })),
      computer: { audio: { device: label(state.device), outputs: state.outputs, devices: state.devices.map((d) => d.label || d.id) }, displays: (st.displays || []).map((d) => d.label),
                  midi: { inputs: state.midi.inputs, outputs: state.midi.outputs }, interfaces: hub.status().interfaces },
    };
  }
  function push() {
    pushPending = false;
    let any = false;
    for (const wc of views) {
      if (wc.isDestroyed()) { views.delete(wc); sentRev.delete(wc); continue; }
      const full = sentRev.get(wc) !== rev;
      let s: HostState;
      try { s = snapshot(full); } catch (err) { log(`[host] could not build the state: ${(err as Error).stack || err}`); return; }
      sentRev.set(wc, rev);
      wc.send('ec-state', s);
      any = true;
    }
    if (listeners.size || running.size) {
      for (const inst of running.values()) if (inst.onState) { try { inst.onState(); } catch (err) { log(`[module] ${(err as Error).message}`); } }
      for (const fn of listeners) { try { fn(); } catch (err) { log(`[host] a listener failed: ${(err as Error).message}`); } }
    }
    return any;
  }
  function schedulePush() { if (pushPending) return; pushPending = true; setImmediate(push); }
  // a proposal's changes as the window shows them (take.ts `views`: each one's key, whether it can be answered alone,
  // what comes with it, and where a cue it adds would land), worked out once a proposal
  const changesSeen = new WeakMap<object, (Change & Partial<ChangeView>)[]>();
  function proposalChanges(p: NonNullable<typeof document.proposal>) {
    let v = changesSeen.get(p);
    if (!v) {
      let extra: ReturnType<typeof changeViews> = [];
      try { extra = changeViews(document.doc, p.doc, p.changes); } catch (err) { log(`[proposal] ${(err as Error).message}`); }
      v = p.changes.map((c, i) => ({ ...c, ...(extra[i] || {}) }));
      changesSeen.set(p, v);
    }
    return v;
  }
  // (a notice is a line of the show log: a warning when it says something is wrong, else one of the show's own)
  function notice(text: string, ms = 3500) { showLog.add(/\b(gone|away|lost|missing|cannot|could not|failed|not answering|not connected|not sent|no output|has no)\b/i.test(english(text)) ? 'warning' : 'show', text); state.notice = { text, at: Date.now(), until: Date.now() + ms }; schedulePush(); setTimeout(schedulePush, ms + 50); }

  // ── commands ──────────────────────────────────────────────────────────
  // What Show mode locks. Riding the mixer and saving are part of running a show, so they are not here.
  const EDITS = new Set<string>(['fade-from-target', 'reload-disk', 'relink', 'edit', 'undo', 'redo', 'import', 'accept', 'restore-version', 'restore-backup', 'settings-import', 'revert', 'unset', 'tempo-find', 'loops-find', 'clip-paste', 'clip-props', 'retarget', 'template', 'tempo-edit', 'media-clean', 'mark-here', 'prop-files', 'agent-guide']);
  const cmdListeners = new Set<CmdListener>();   // told each command once it is done (a module reporting "pause all", "panic")
  function cmd<C extends HostCommand>(c: C): ResultOf<C> {
    const before: Playhead = { playhead: engine.playhead };
    try {
      const r: HostResult | Promise<HostResult> = run(c) || { ok: true };
      for (const fn of cmdListeners) { try { fn(c, r); } catch (err) { log(`[host] a listener failed on ${c && c.op}: ${(err as Error).message}`); } }
      // a module that follows what is done (the main telling its backup) hears each command once it has been carried out
      for (const inst of running.values()) if (inst.onCommand) { try { inst.onCommand(c, r, before, { playhead: engine.playhead }); } catch (err) { log(`[module] ${(err as Error).message}`); } }
      return r as ResultOf<C>;
    }
    catch (err) {
      if (err && (err as Error).name === 'OpError') return { error: (err as Error).message } as ResultOf<C>;
      log(`[host] ${c && c.op}: ${(err as Error).stack || err}`);
      return { error: (err as Error).message } as ResultOf<C>;
    } finally { schedulePush(); }
  }
  /** Skip or Fade to on the bar (the Playing strip's markers): the engine waits for the track's own line. */
  function onGrid(c: Extract<OwnCommand, { op: 'seek' | 'fadeto' }>, secs: number) {
    const r = engine.running.get(c.id);
    if (r && !r.exact) { prepared.add(r.file!); decodeAhead(); }
    const did = engine.moveOnGrid(c.id, Number(c.t) || 0, { grid: c.on === 'beat' ? 'beats' : 'downbeats', secs });
    return did || { error: t('that is not playing') };
  }
  function idOf(c: CueNamed) {
    if (c.id) return c.id;
    if (c.number != null) { const cue = show.findByNumber(document.doc, c.number); return cue ? cue.id : null; }
    return null;
  }
  function run(c: HostCommand): HostResult | Promise<HostResult> | null {
    if (!c || typeof c.op !== 'string') return { error: 'no command' };
    if (['go', 'start', 'fire', 'panic', 'reset'].includes(c.op)) { audition.clear(); engine.endAudition(); }   // only what V itself starts is an audition
    // a command that names a cue which is not there is refused: it must never fall through to "everything"
    if ((c.number != null || c.id != null) && ['pause', 'resume', 'toggle', 'stop', 'fire', 'start', 'reset', 'load', 'release'].includes(c.op) && !idOf(c as CueNamed)) return { error: c.number != null ? t('no cue numbered {number}', { number: c.number }) : t('no cue {id}', { id: String(c.id) }) };
    if (state.mode === 'show' && EDITS.has(c.op)) return { error: t('Show mode: editing is locked') };
    if (c.op.startsWith('stage-')) return stage.cmd(c as StageCommand);      // the output window: open, close, test pattern, blackout
    if (rig.handles(c.op)) return rig.cmd(c as RigCommand);                // the Rig page: try a command, ask, check, look for props, ticks (it says what Show mode refuses)
    // the Lights view: a hand on the levels, blackout, and recording what is live into a cue (which is an edit)
    if (c.op.startsWith('light-')) return lighting.cmd(c as LightCommand, { locked: state.mode === 'show', cueOf: (id) => show.index(document.doc).byId.get(id), edit: (ops, label) => document.edit(ops as EditOp[], { label }) });
    switch (c.op) {
      // transport
      case 'go': {
        if (!goGuard.go(c.from)) { const g = goGuard.ignored().at(-1)!; showLog.add('ignored', `GO from ${fromText(c.from, c.sender)} ${g.after} ms after the last: not done`); return { ignored: 'double GO' }; }
        // (`list`: that list's GO, on its own playhead, whichever list is on screen)
        if (c.list != null && !engine.list(c.list)) return { error: t('no list called {name}', { name: c.list }) };
        goFrom = fromText(c.from, c.sender);
        try { engine.go(c.list != null ? c.list : undefined); } finally { goFrom = ''; }
        break;
      }
      // a hard stop silences the audio window outright, whatever the engine believes is playing
      case 'panic': { const hard = c.hard || performance.now() / 1000 - engine.lastPanic < 1.5; engine.panic(); if (c.hard) engine.panic(); if (hard) { playlog.endAll(); audioCmd({ op: 'stopAll' }); } lighting.panic(hard, engine.panicFade); break; }
      // with a cue named: that cue alone is put back as the show has it (stopped, unloaded, armed as written, re-aimed)
      case 'reset': if (c.id != null || c.number != null) { engine.resetCue(idOf(c)!); engine.changed(); break; }
        engine.reset(); playlog.endAll(); audioCmd({ op: 'stopAll' }); stage.clear(); mixLevels.clear(); micsLive = micsModel.liveAfterReset(micsLive); lightFails.clear(); netFails.clear(); lighting.reset(); sendMixer(); break;
      case 'pause': engine.pause(idOf(c)); break;
      case 'resume': engine.resume(idOf(c)); break;
      case 'toggle': { const id = idOf(c); if (id) (engine.isPaused(id) ? engine.resume(id) : engine.pause(id)); break; }
      // `fade` (the ■ beside one active sound): out over the panic time and then stopped, so one cue can be taken out gently
      case 'stop': { const id = idOf(c); if (id && c.fade && engine.running.has(id) && engine.panicFade > 0) { engine.following.delete(engine.topOf(id)); engine.leavePlaylists(id); engine.fadeAudio(id, -60, engine.panicFade, true, `stop:${id}`); } else if (id) engine.stopCue(id); break; }
      // a playlist's "next": what is playing fades out and the next sound comes in
      case 'playlist-next': if (!engine.skipPlaylist(c.id)) return { error: t('that playlist is not playing') }; break;
      case 'fadeall': engine.fadeAll(Number(c.secs) || 5); break;
      // (`id: null`: no cue standing by; a cue of a list that is not on screen moves that list's playhead)
      // (a section heading is not a stop: standing by on one is standing by on its first cue)
      case 'playhead': engine.setPlayhead(c.id == null ? null : sections.landingIn(document.doc, c.id)); break;
      case 'move': engine.movePlayhead(Number(c.step) || 0); break;
      // = and -: to the next or the previous cue that needs a GO of its own
      case 'sequence': if (!engine.moveSequence(Number(c.step) < 0 ? -1 : 1)) return { error: Number(c.step) < 0 ? t('no cue sequence before this one') : t('no cue sequence after this one') }; return { playhead: engine.playhead };
      // the key (or note) that fired a cue was let go: its second trigger, if it asks for one on release
      case 'release': return { did: engine.released(idOf(c)!) };
      case 'list': if (c.name !== engine.listName && document.doc.lists.some((l) => l.name === c.name)) { engine.selectList(c.name); rowsFor = -1; rev++; } break;
      // by a cue's number; failing that, a section's name ("scene 2"), which lands on its first cue
      case 'jump': {
        if (engine.jumpTo(c.number)) { rowsFor = -1; return { playhead: engine.playhead }; }
        const sec = sections.byName(document.doc, c.number), to = sec && sections.landingIn(document.doc, sec.id);
        if (!to || !engine.jumpTo(to)) return { error: sec ? t('nothing after the section {name}', { name: c.number }) : t('no cue numbered {number}', { number: c.number }) };
        rowsFor = -1; return { section: sec.id, playhead: engine.playhead };
      }
      // Load to Time: the cue standing by starts this far in (negative: this far back from its end; 0 clears it)
      // With a cue named: that cue, standing by or not (a remote's load); its next fire starts there.
      case 'load': {
        const id = c.id != null || c.number != null ? sections.landingIn(document.doc, idOf(c)!) : engine.playhead;
        engine.loadToTime(Number(c.secs) || 0, id);
        if (engine.loaded) lastLoad.set(engine.loaded.id, engine.loaded.at);
        return { loaded: id && id !== engine.playhead ? (engine.loads.has(id) ? { id, at: engine.loads.get(id) } : null) : engine.loaded };
      }
      // (`on` 'bar' | 'beat': it leaves on the track's own next bar line or beat, and is decoded so that lands to the sample)
      case 'seek': if (c.on === 'bar' || c.on === 'beat') return onGrid(c, 0); engine.seek(c.id, Number(c.t) || 0); break;
      // the waveform's Fade to: a crossfade inside the track, where a skip jumps
      case 'fadeto': if (c.on === 'bar' || c.on === 'beat') return onGrid(c, Number(c.secs) || 1.5); engine.fadeTo(c.id, Number(c.t) || 0, Number(c.secs) || 1.5); break;
      // a place marked on a playing track: decode it now, so a Fade to there is a real crossfade
      case 'prepare': { const r = engine.running.get(c.id); if (r && !r.exact) { prepared.add(r.file!); decodeAhead(); } break; }
      // "+ here" in the Playing strip: a marker where the track is at this moment, kept with the cue
      case 'mark-here': {
        const r = engine.running.get(c.id), cue = show.index(document.doc).byId.get(c.id);
        if (!r || !cue || cue.type !== 'audio') return { error: t('that sound is not playing') };
        const at = Math.round(engine.positionOf(r) * 100) / 100, was = cue.markers || [];
        return document.edit([{ op: 'cue.set', id: c.id, props: { markers: [...was, { at, name: `M${was.length + 1}` }].sort((x, y) => x.at - y.at) } }], { label: 'add marker' });
      }
      case 'arm': engine.toggleArm(c.id); break;
      // preview (V): the cue alone, where the playhead is
      case 'tempo-find': return findTempos(c).catch((err) => ({ error: err.message }));
      case 'loops-find': return findLoopsIn(c.id).catch((err) => ({ error: err.message }));
      // a tempo changed by hand in the Clip view: a section's bpm or beats in a bar, "1 is here", a new section (core/audio/tempo.ts)
      case 'tempo-edit': {
        const cue = show.index(document.doc).byId.get(c.id);
        if (!cue || cue.type !== 'audio' || !cue.tempo) return { error: t('that sound has no tempo yet') };
        const next = editTempo(cue.tempo, c.edit || {});
        if (!next) return { error: c.edit && c.edit.do === 'split' ? t('a tempo change goes after the start of the section it is in') : c.edit && c.edit.do === 'join' ? t('the first section stays') : t('a tempo is 20 to 400 beats a minute') };
        return document.edit([{ op: 'cue.set', id: c.id, props: { tempo: next } }], { label: { split: 'tempo change', join: 'tempo change removed', one: 'beat one', nudge: 'grid moved', set: 'tempo' }[c.edit.do] || 'tempo' });
      }
      case 'tempo-of': return { tempo: tempos.get(c.file || '') || null, known: tempos.has(c.file || '') };
      // (V: with an audition pair, the cue's sound goes to that pair and nothing of it is seen or sent; without one, it plays as a GO would)
      // (a disarmed cue is auditioned in its pair; without one, V would be a GO to the house, so it is not, and says why)
      case 'fire': { const id = idOf(c); if (!id || !engine.byId.has(id)) return { error: t('no such cue') }; if (routing.settingsOf(document.doc.settings.audio).audition) { audition.mark(engine.byId.get(id)!); engine.audition(id); } else if (engine.disarmed.has(id)) { const q = engine.byId.get(id)!; notice(t('{cue} is disarmed: V plays it only to an audition pair (Settings ▸ Audio). Arm it (A) to fire it.', { cue: `${q.number ? q.number + ' ' : ''}${q.name || ''}`.trim() || t('This cue') })); return {}; } else engine.fire(id); engine.changed(); break; }
      // start, as a trigger or a remote does: the cue and the sequence that continues from it; the playhead stays
      // (a start that says where it came from, a hotkey, a cart, a remote: the same cue started the same way again within
      // the double-GO time is a bounce, ignored and said so. One that does not say is the app's own, and goes.)
      case 'start': {
        const id = idOf(c); if (!id || !engine.byId.has(id)) return { error: t('no such cue') };
        if (c.from) { if (!startBy(id, fromText(c.from, c.sender), `start ${c.from}`)) return { ignored: 'double GO' }; } else engine.start(id);
        break;
      }
      // (a sound that was not expected to loop is streaming: it is decoded now, and goes round once that lands)
      case 'loop': { const did = engine.toggleHold(c.id, c.region, !!c.free); const r = engine.running.get(c.id); if (did === 'armed' && r && !r.exact) { prepared.add(r.file!); decodeAhead(); } return { did }; }
      // the vamp key (L): the track going round a section is let go; with none held, the next section ahead is armed
      case 'hold': {
        const ids = c.id ? [c.id] : engine.active().filter((a): a is ActiveSound => a.kind === 'audio').sort((a, b) => (b.holding ? 1 : 0) - (a.holding ? 1 : 0) || (b.armed.length ? 1 : 0) - (a.armed.length ? 1 : 0)).map((a) => a.id);
        for (const id of ids) {
          const a = engine.active().find((x) => x.id === id) as ActiveSound | undefined;
          const did = a && !a.holding && a.armed.length ? engine.holdOrLetGo(id, 'let go') : engine.holdOrLetGo(id);
          if (did) { notice(did === 'armed' ? t('{name}: will go round its next section until you let go (L)', { name: a!.name || '' }) : did === 'let go' ? t('{name}: let go; it plays on after this pass', { name: a!.name || '' }) : t('{name}: section disarmed', { name: a!.name || '' }), 4000); return { did }; }
        }
        return { error: t('nothing playing is looping or has a loop region ahead') };
      }
      case 'lights': engine.setSkipLights(!c.on); saveConfig({ skipLights: !c.on }); break;
      case 'mode': {
        const was = state.mode; state.mode = c.mode === 'show' ? 'show' : 'edit';
        if (was !== state.mode) showLog.add('show', state.mode === 'show' ? 'Show mode' : 'Edit mode');
        if (state.mode === 'show' && micsDesign) designCmd({ op: 'mics-design', close: true });
        // going into Show mode with something on the Rig not ready: said, once, in words (it does not stop it)
        if (was !== 'show' && state.mode === 'show') { const line = rigCheck.showModeLine((rig.snapshot() as { items?: CheckItem[] }).items || []); if (line) notice(line, 9000); }
        break;
      }

      // editing
      case 'edit': {
        const onlyPatch = document.doc.settings.network.patches.length === 1 ? document.doc.settings.network.patches[0].id : null;
        const r = document.edit(c.ops, { label: c.label || '' });
        // a cue that sent to "the only patch" goes on sending to it when a second patch is added
        if (onlyPatch && document.doc.settings.network.patches.length > 1 && document.doc.settings.network.patches.some((p) => p.id === onlyPatch)) {
          const fix: EditOp[] = [];
          show.walk(document.doc, (q) => { if (q.type === 'network' && !q.patch) fix.push({ op: 'cue.set', id: q.id, props: { patch: onlyPatch } }); });
          if (fix.length) { document.edit(fix, { label: 'keep cues on their patch' }); notice(tn(fix.length, '{n} Network cue stays on {patch}.', '{n} Network cues stay on {patch}.', { patch: document.doc.settings.network.patches[0].name }), 6000); }
        }
        return r;
      }
      // the cue clipboard (core/show/clipboard.ts): this computer's, so it is still there when another show is opened
      case 'clip-copy': {
        clip = clipboard.take(document.doc, c.ids || [], { showDir: document.showDir, cut: !!c.cut });
        if (!clip.cues.length) { clip = null; return { error: t('select a cue first') }; }
        return { count: clip.cues.length, cut: clip.cut };
      }
      case 'clip-info': return { clip: clip ? { count: clip.cues.length, cut: clip.cut, same: clipboard.sameShow(clip, document.doc, document.showDir), cue: clip.cues[0], properties: clipboard.properties(clip.cues[0]) } : null };
      case 'clip-paste': {
        if (!clip) return { error: t('nothing to paste: copy a cue first') };
        const where = c.after ? { after: c.after } : c.before ? { before: c.before } : c.parent ? { parent: c.parent } : { list: (document.doc.lists.find((l) => l.name === engine.listName) || document.doc.lists[0]).id };
        const p = clipboard.pasteOps(clip, document.doc, where, { fileFor: (abs) => adopt(abs), showDir: document.showDir });
        const r = document.edit(p.ops, { label: p.moved ? 'move' : `paste ${p.count} cue${p.count === 1 ? '' : 's'}` });
        if (p.moved) clip = { ...clip, cut: false };        // moved once; a second paste makes them again
        return { ...r, moved: p.moved, count: p.count, made: p.moved ? clip.ids : p.ops.filter((o) => o.op === 'cue.add').map((o) => (r.refs || {})[o.ref!]).filter(Boolean), fromAnotherShow: !p.same };
      }
      // Paste Cue Properties: the chosen fields of the cue on the clipboard, onto the cues named
      case 'clip-props': {
        if (!clip) return { error: t('nothing to paste from: copy a cue first') };
        const { byId } = show.index(document.doc);
        const ops = clipboard.propertyOps(clip.cues[0], (c.ids || []).map((id) => byId.get(id)).filter(Boolean), c.keys || []);
        if (!ops.length) return { error: t('none of the selected cues has those properties') };
        return { ...document.edit(ops, { label: 'paste cue properties' }), count: ops.length };
      }
      // a sound file dropped on an Audio cue: the cue plays that file from now on
      case 'retarget': {
        const cue = show.index(document.doc).byId.get(c.id);
        if (!cue || cue.type !== 'audio') return { error: t('only an Audio cue takes a sound file') };
        if (!AUDIO_EXT.test(String(c.path || ''))) return { error: t('not a sound file: wav, aiff, mp3, m4a, flac or ogg') };
        return document.edit([{ op: 'cue.set', id: cue.id, props: { file: adopt(c.path) } }], { label: 'file' });
      }
      // cue templates (core/show/templates.ts): new cues of this cue's type start like it, or (clear) plain again
      case 'template': {
        const cue = c.id ? show.index(document.doc).byId.get(c.id) : null;
        const type = cue ? cue.type : c.type;
        if (!cueTypes.TYPES[type as CueType]) return { error: t('no such cue type') };
        return document.edit([{ op: 'show.set', path: `settings.templates.${type}`, value: cue && !c.clear ? templates.templateOf(cue) : undefined }], { label: `${cueTypes.TYPES[type as CueType].label} template` });
      }
      case 'undo': if (!document.undo()) return { error: t('nothing to undo') }; break;
      case 'redo': if (!document.redo()) return { error: t('nothing to redo') }; break;
      case 'import': return importFiles(c.paths || [], c);

      // the mixer: a fader moves the sound at once; `commit` (on release) writes it to the show
      case 'bus': {
        audioCmd({ op: 'bus', name: c.name, db: Number(c.db) || 0, secs: 0.03 });
        mixLevels.delete(c.name);
        if (c.commit) { const i = document.doc.settings.audio.buses.findIndex((b) => b.id === c.name); if (i >= 0) document.edit([{ op: 'show.set', path: `settings.audio.buses.${i}.db`, value: Math.round(Number(c.db) * 10) / 10 }], { label: `${c.name} fader` }); }
        break;
      }
      // one playing sound's level, for this playing only (the cue keeps its own)
      case 'level': { if (!engine.running.has(c.id)) return { error: t('that is not playing') }; engine.fadeAudio(c.id, Math.max(-60, Math.min(Math.max(12, engine.limits ? engine.limits.max : 12), Number(c.db) || 0)), 0.05, false, `level:${c.id}`); break; }
      case 'master': {
        if (!state.muted) audioCmd({ op: 'masterDb', db: Number(c.db) || 0 });
        if (c.commit) document.edit([{ op: 'show.set', path: 'settings.audio.masterDb', value: Math.round(Number(c.db) * 10) / 10 }], { label: 'master fader' });
        break;
      }
      // this computer's audio engine (Settings ▸ Audio): at once with nothing playing, else when everything has stopped
      case 'audio-engine': {
        const want: AudioEngine = c.engine === 'native' ? 'native' : 'webaudio';
        if (!smoke || devices) saveConfig({ audio: { ...(getConfig().audio || {}), engine: want } });
        const when = router.choose(want, { playing: engine.running.size > 0 });
        if (when === 'later') notice(want === 'native' ? t('The native engine takes over when nothing is playing.') : t('The Web Audio engine takes over when nothing is playing.'), 6000);
        else if (when === 'failed') notice(t('The native audio engine failed earlier ({why}). Web Audio plays until the app is opened again.', { why: String(router.status().failed || '') }), 9000);
        schedulePush();
        return { engine: want, when };
      }
      case 'device': {
        backTo = null;                 // (the operator has chosen: nothing is waiting to be gone back to)
        outWatch = deviceWatch.step(outWatch, { type: 'chosen', id: c.id, label: (state.devices.find((d) => d.id === c.id) || {}).label || c.label || '' }).state;
        if (smoke && !devices) { state.device = c.id || 'default'; break; }      // (a test run opens no device: the choice is only noted)
        sinkAskedAt = Date.now();
        audioCmd({ op: 'sink', id: c.id });
        break;
      }
      // a Fade cue's "set level from target": its level becomes the level its target has now (playing) or starts at
      case 'fade-from-target': {
        const f = show.index(document.doc).byId.get(idOf(c)!);
        const tg = f && f.type === 'fade' && show.index(document.doc).byId.get(f.target!);
        if (!tg) return { error: t('that Fade cue has no target') };
        const under = tg.type === 'group' ? [...engine.running.keys()].filter((k) => engine.isInside(k, tg.id)) : [tg.id];
        const r = under.map((k) => engine.running.get(k)).find(Boolean);
        const first = show.index(document.doc).byId.get(under[0]) || tg;
        const db = r ? (r.fade ? r.fade.to : r.db) : Number(first.gainDb) || 0;
        const rate = r ? Math.round(engine.rateOf(r) * 1000) / 1000 : Number(first.rate) || 1;
        document.edit([{ op: 'cue.set', id: f.id, props: { db: Math.round(db * 10) / 10, relative: false, ...(f.rate !== undefined ? { rate } : {}) } }], { label: 'level from target' });
        return { db, playing: !!r };
      }
      // "revert fade": what a Fade cue moved goes back to how it was before it fired
      case 'revert-fade': {
        const id = idOf(c)!;
        if (!engine.reverts.has(id)) return { error: t('that Fade cue has nothing to put back') };
        const n = engine.revertFade(id);
        return n ? { reverted: n } : { error: t('what it faded has stopped') };
      }
      // the network: a patch's Test button, the monitor, a message sent by hand, and "learn" for a trigger
      case 'net-test': return { sent: hub.test(c.patch, c.text || '') };
      case 'net-send': return { sent: hub.send(c.patch || null, String(c.text || ''), { label: 'by hand' }) };
      case 'net-monitor': return { entries: hub.monitor(Number(c.since) || 0, !!c.beats) };
      case 'net-clear': hub.clearMonitor(); break;
      case 'osc-learn': {
        learning = true; configureNetwork();
        return hub.learn(Number(c.ms) || 15000).then((m) => { learning = false; configureNetwork(); schedulePush(); return m ? { learned: m } : { error: t('Nothing arrived on port {port}.', { port: document.doc.settings.network.inputPort }) }; });
      }
      case 'osc-learn-cancel': hub.cancelLearn(); break;
      // Hold (H): the track playing goes round the section it is in (or the next) until H again
      case 'hold-all': engine.setHold(); return { held: engine.held };
      case 'record': { if (c.on === false || (c.on === undefined && recording)) { const r = stopRecording(); if (r) notice(t('Recorded {secs} s: {file}', { secs: Math.round(r.secs), file: `recordings/${path.basename(r.file)}` }), 7000); return { stopped: r }; } return startRecording(); }
      // sounds whose files are missing, looked for by name in a folder (and the folders in it); found ones are re-aimed as one edit
      case 'relink': {
        const missing: Cue[] = [];
        show.walk(document.doc, (q) => { if ((q.type === 'audio' || q.type === 'video') && q.file && !(document.resolveFile(q.file) && fs.existsSync(document.resolveFile(q.file)!))) missing.push(q); });
        if (!missing.length) return { missing: 0, found: 0 };
        const names = new Map<string, string>();
        const look = (dir: string, depth: number) => { let list: fs.Dirent[] = []; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } for (const d of list) { const p = path.join(dir, d.name); if (d.isDirectory()) { if (depth < 4 && !d.name.startsWith('.')) look(p, depth + 1); } else if ((AUDIO_EXT.test(d.name) || mediaKind(d.name)) && !names.has(d.name.toLowerCase())) names.set(d.name.toLowerCase(), p); } };
        look(String(c.dir || ''), 0);
        const ops: EditOp[] = [];
        for (const q of missing) { const hit = names.get(path.basename(String(q.file).split('\\').join('/')).toLowerCase()); if (hit) ops.push({ op: 'cue.set', id: q.id, props: { file: adopt(hit) } }); }
        if (ops.length) document.edit(ops, { label: `relink ${ops.length} sound${ops.length === 1 ? '' : 's'}` });
        return { missing: missing.length, found: ops.length };
      }
      case 'midi-send': return { sent: sendMidi(String(c.text || ''), { label: 'by hand' }) };
      case 'midi-learn': {
        if (midiLearner) { clearTimeout(midiLearner.timer); midiLearner.resolve(null); }
        return new Promise((resolve) => { midiLearner = { resolve, timer: setTimeout(() => { midiLearner = null; resolve(null); }, Number(c.ms) || 15000) }; })
          .then((m) => { schedulePush(); return m ? { learned: m } : { error: state.midi.inputs.length ? t('No MIDI message arrived.') : t('No MIDI input is connected to this computer.') }; });
      }
      case 'midi-learn-cancel': if (midiLearner) { clearTimeout(midiLearner.timer); midiLearner.resolve(null); midiLearner = null; } break;
      // sounds in the show's media folder that no cue uses (a file that was replaced): listed, and moved to the Trash when asked
      case 'media-unused': return { files: unusedMedia() };
      case 'media-clean': return cleanMedia();
      case 'peaks': { const p = peaksFor(c.file, !!c.detail); const ok = p && typeof p === 'object'; return { file: c.file, peaks: ok ? p.peaks : null, rms: ok ? p.rms : null, pending: p === 'pending' }; }

      // versions
      case 'versions': return { versions: document.listVersions().slice().reverse() };
      // Nothing is kept until this: write the show and record a version of it.
      case 'save':
      case 'save-version': {
        if (!document.showDir) return { needsFolder: true };
        // a save that cannot be written (a full disk, a drive that has gone) says so where it will be seen, and for long
        // enough to be read: the changes are still pending, and still journalled if the journal can be written
        let v: ReturnType<ShowDocument['save']>;
        try { v = document.save({ note: c.note || '', over: !!c.over }); }
        catch (err) {
          if ((err as Error).name === 'DiskChanged') return saveOverOutside(c);
          const why = whyNotWritten(err); notice(t('The show was not saved: {why}. Its changes are still here; File ▸ Save As puts it somewhere else.', { why }), 20000); throw new Error(t('The show was not saved: {why}.', { why })); }
        if (!away) keepMine(document.showDir, document.doc.id);      // (last saved here: this computer's. A show from elsewhere is not made so by a save)
        showLog.add('show', `saved${c.note ? `: ${c.note}` : ''}`);
        return v ? { version: v } : { version: { ...(document.listVersions().at(-1) || {}), same: true } };
      }
      case 'reload-disk': return reloadFromDisk();
      case 'revert': if (!document.revert()) return { error: t('nothing to revert') }; break;
      // one pending change put back to its saved value (a setting by path; a cue's field is an ordinary cue.set)
      case 'unset': {
        const keys = String(c.path || '').split('.');
        let v: unknown = document.saved;
        for (const k of keys) v = v == null ? undefined : (v as Record<string, unknown>)[k];
        return document.edit([{ op: 'show.set', path: c.path, value: v }], { label: 'put back' });
      }
      case 'compare-version': if (!document.showDir) return { error: t('this show has no versions yet') }; return document.compareVersion(c.id, c.other || null);
      case 'restore-version': return { version: document.restoreVersion(c.id) };

      // proposals (the assistant's edits, reviewed before they land)
      // (`keys`: some of its changes, take.ts; the rest keeps waiting)
      case 'accept': if (state.mode === 'show') return { error: t('Show mode: nothing is accepted') }; return Array.isArray(c.keys) ? document.acceptPart(c.id, c.keys) : document.accept(c.id);
      case 'reject': if (Array.isArray(c.keys)) return document.rejectPart(c.id, c.keys); document.reject(c.id); break;
      case 'ask': if (!assistant) return { error: t('the assistant is not available') }; agentSessions.delete('app');      // (a draft the last turn edited and never proposed does not carry into this one)
        return assistant.ask(c.text, { document, engine, rig: rig.service, ui: pointer, canApply: () => state.mode !== 'show', helper: !!c.helper });
      // pointing at a place in the window (core/ui/places.ts): the assistant's, or a test's; `pointed` is the window's answer
      case 'point': { const r = require('../../core/ui/places').resolve(c.target, { doc: document.doc, cue: c.cue || null }); if (!r.ok) return { error: r.why }; if (r.place.sel === null) return { ok: false, words: r.place.words }; return pointer.point({ ...r.place, say: String(c.say || '').slice(0, 80), cue: c.cue || null }); }
      case 'pointed': pointer.answered(c); break;
      case 'assistant-reset': if (assistant) assistant.reset(); agentSessions.delete('app'); break;
      case 'assistant-config': if (assistant) assistant.configure(c.config || {}); break;

      // a show from another computer: its network features turned on, here and from now on for this show on this computer.
      // Only from this computer's own window (nothing that came in over the network can ask, and nothing can while it is off).
      case 'turn-on': {
        if (c.from) return { error: t('only from this computer') };
        if (!away) return { on: true };
        away = false; document.localOnly = false;
        keepMine(document.showDir, document.doc.id);
        holdOut();
        log('[show] network features turned on for this show');
        showLog.add('show', 'Network features turned on for this show.');
        applyDocument('turn-on');
        probe(); decodedKey = ''; decodeAhead();      // (its sounds on another computer's share are opened now)
        return { on: true };
      }
      // an output held back for a rehearsal, or let go again: { what: 'osc' | 'midi' | 'timecode' | 'dmx', on } (on left out: the other way)
      case 'mics-mute-all': {
        state.micsMuted = c.on === undefined ? !state.micsMuted : !!c.on;
        showLog.add('cue', state.micsMuted ? 'Every mic muted' : 'The mics are open again');
        sendMics(); schedulePush();
        return { muted: state.micsMuted };
      }
      case 'mics-clear': {
        const keys = (Array.isArray(c.keys) ? c.keys : []).filter((k): k is 'voice' | 'mute' | 'level' | 'mix' => ['voice', 'mute', 'level', 'mix'].includes(k));
        micsLive = micsModel.liveCleared(micsLive, String(c.strip || ''), keys);
        if (!micsLive[String(c.strip || '')]) delete micsBy[String(c.strip || '')];
        sendMics(); schedulePush();
        break;
      }
      case 'mics-record': return micsRecord(c.on === undefined ? !micsTake : !!c.on);
      case 'mics-replay': return micsReplay(c.on === undefined ? !state.micsReplay : !!c.on, c.take, !!c.loop);
      case 'mics-design': case 'mics-design-set': case 'mics-design-source': case 'mics-design-match': return designCmd(c);
      case 'mics-set': {
        const change: micsModel.MicChange = { strip: String(c.strip || '') };
        if (typeof c.voice === 'string') change.voice = c.voice;
        if (typeof c.mute === 'boolean') change.mute = c.mute;
        if (Number.isFinite(Number(c.level)) && c.level !== undefined) change.level = Math.max(-60, Math.min(12, Number(c.level)));
        if (Number.isFinite(Number(c.mix)) && c.mix !== undefined) change.mix = Math.max(0, Math.min(1, Number(c.mix)));
        if (!document.doc.settings.mics.strips.some((x) => x.id === change.strip)) return { error: t('There is no mic “{mic}”.', { mic: change.strip }) };
        if (Object.keys(change).length === 1) return { error: t('Nothing to change: give a voice, mute, level or mix.') };
        changeMics([change], Number(c.secs) || 0, 'hand');
        break;
      }
      case 'override': {
        if (!OVERRIDES.some((o) => o.id === c.what)) return { error: `no such output (${OVERRIDES.map((o) => o.id).join(', ')})` };
        overrides[c.what] = c.on === undefined ? !overrides[c.what] : !!c.on;
        holdOut();
        // (LTC that is running stops as timecode is held, and starts again, where it would have got to, as it is let go)
        if (c.what === 'timecode') for (const [key, on] of ltcRuns) audioCmd(overrides.timecode ? { op: 'ltc', key, on: false } : on);
        saveConfig({ overrides: { ...overrides } });
        log(`[override] ${c.what} out ${overrides[c.what] ? 'HELD BACK' : 'sent again'}`);
        return { overrides: { ...overrides } };
      }
      // timed backups (core/show/backups.ts): the list, one taken now, and going back to one (an edit: undoable, unsaved)
      case 'backups': return { backups: backupDir() ? backups.list(backupDir()!).map(({ name, day, time, bytes }) => ({ name, day, time, bytes })) : [], dir: backupDir() };
      case 'backup-now': { const b = backupNow(); return { backup: b ? { name: b.name, day: b.day, time: b.time } : null }; }
      case 'restore-backup': {
        if (!backupDir()) return { error: t('this show has no backups') };
        const changed = document.replace(backups.read(backupDir()!, c.name), { label: `backup of ${String(c.name).replace(/\.json$/, '')}` });
        return { restored: changed };
      }
      // Run from here: what would be going on at a cue had the show run to it, said first (`preview`), then started
      // (core/engine/run-from.ts). A rehearsal's tool: Show mode refuses it, so a show running is never reset by it.
      case 'run-from': {
        if (state.mode === 'show') return { error: t('Show mode: Run from here is for rehearsals. Switch to Edit.') };
        const asked = idOf(c);
        const id = asked && engine.byId.has(asked) ? sections.landingIn(document.doc, engine.topOf(asked)) : asked && sections.landingIn(document.doc, asked);
        if (!id || !engine.byId.has(id)) return { error: t('no such cue') };
        const p = runFrom.plan(document.doc, id, { durations: Object.fromEntries(engine.durations), skipLights: engine.skipLights, disarmed: [...engine.disarmed] });
        if (p.error) return p;
        const name = (x: { id: string; number?: string; name?: string }) => `${x.number ? `${x.number} · ` : ''}${labels[x.id] || x.name || ''}`;
        const lines = [...p.sounds.map((x) => `${name(x)} · ${dbText(x.db)}${x.at > 0 ? ` · from ${cueTypes.formatSeconds(x.at, 1)}` : ''}`), ...p.sends.map(name)];
        if (c.preview) return { text: p.text, lines, playing: engine.running.size > 0 || engine.waits.size > 0, from: id };
        // everything stops dead first (the hard Esc), then what the show would have left is started
        audition.clear();
        engine.panic(); engine.panic(); playlog.endAll(); audioCmd({ op: 'stopAll' }); lighting.panic(true, 0);
        runFrom.apply(engine, p);
        // the mic rig as the cues before it leave it (a mute the operator put on by hand is theirs, and kept)
        micsLive = p.mics; micsBy = Object.fromEntries(Object.keys(p.mics).map((k) => [k, 'Run from here'])); sendMics(); schedulePush();
        showLog.add('show', `run from ${name({ id, number: (engine.byId.get(id) || {}).number })}: ${p.text}`);
        rowsFor = -1;
        return { ok: true, text: p.text, playhead: engine.playhead };
      }
      // Check the show: everything that would go wrong in it, without playing anything (core/show/check.ts)
      case 'check': { const snap = snapshot(false); const lines = showCheck.checkShow(document.doc, { problems: snap.problems, rig: snap.rig.items, triggers: triggerRows }); let flagged = 0; show.walk(document.doc, (x) => { if (x.flagged) flagged++; }); return { lines, summary: showCheck.summary(lines, flagged), imported: !!document.doc.imported }; }
      // the Log view: the lines after `since`, and where the sitting's file is
      case 'log-tail': return { lines: showLog.since(Number(c.since) || 0, 1000), file: showLog.file ? `${showLog.file}.log` : null, dir: showLog.dir };
      // the playback log: what played, when and for how long
      case 'playlog': return { entries: playlog.entries().slice(-(Number(c.last) || 200)), file: playlogFile() };
      // another show's settings (a file written by Export Settings) brought into this one: one undoable edit
      case 'settings-import': {
        const ops = showTemplates.settingsOps(c.file, document.doc);
        const r = document.edit(ops, { label: `settings from ${String((c.file && c.file.from) || 'a file').slice(0, 60)}` });
        return { changed: !!r.changed };
      }
      // files for the show folder, staged for review like any proposal (they are written when it is accepted): a prop's
      // firmware from the kit, and the guide for coding agents. Each module is asked for here, so the app runs without it.
      case 'prop-files': {
        const device = rigDevices.find(document.doc, c.device);
        if (!device) return { error: t('no device with the id {id}', { id: c.device }) };
        const files = require('../../core/kit/kit').files(device, c.options || {}, rigDevices.list(document.doc));
        const p = document.proposeDocument(document.doc, { summary: `Firmware for ${device.name}`, author: 'you', files });
        return { proposal: p.id, files: p.files.map((f) => f.path) };
      }
      case 'agent-guide': {
        const files = require('../../core/assistant/guide').agentGuide(document.doc, { showDir: document.showDir, bin: path.join(__dirname, '../../bin') });
        const p = document.proposeDocument(document.doc, { summary: 'The guide for coding agents', author: 'you', files });
        return { proposal: p.id, files: p.files.map((f) => f.path) };
      }
      case 'file-seen': fileTrouble = null; break;
      case 'import-seen': state.imported = null; break;
      // the report of the QLab import this show was made from, again (File ▸ Import Report…, and Check)
      case 'import-report': if (!document.doc.imported) return { error: t('This show was not imported from QLab.') }; state.imported = document.doc.imported; break;
      case 'added-seen': state.added = null; break;
      case 'state': sentRev.clear(); break;       // a page that has just loaded: everything, once
      default: return { error: `unknown command ${c.op}` };
    }
    return null;
  }

  /** Sound files dropped on the list (or picked): copied into the show's media folder, one Audio cue each. */
  function importFiles(paths: string[], opts: ImportOptions = {}): HostResult | Promise<HostResult> {
    if (document.doc.settings.audio.sortNew === true) return importSorted(paths, opts);     // (asked for in Settings ▸ Audio: below)
    const sounds = paths.filter((p) => AUDIO_EXT.test(p));
    const music = document.doc.settings.audio.buses.find((b) => b.id === 'music');
    // no bus asked for: a long sound is music, a short one an effect. Their lengths are measured first.
    // (only when the show asks for it, Settings ▸ Show: by itself a new sound goes on the bus every Audio cue starts on)
    if (!(document.doc.settings.editing || {}).longSoundsToMusic) return addSounds(paths, opts);
    if (opts.bus || !music || !state.audioReady || !sounds.length) return addSounds(paths, opts);
    const measure = (p: string) => new Promise<number>((resolve) => {
      probeWaits.set(p, resolve);
      setTimeout(() => { if (probeWaits.get(p) === resolve) { probeWaits.delete(p); resolve(0); } }, 4000);
    });
    const waits = sounds.map(measure);
    audioCmd({ op: 'probe', files: sounds.map((p) => ({ file: p, url: pathToFileURL(p).href })) });
    return Promise.all(waits).then((secs) => {
      // (a short one goes on Effects, not on the bus a new show's template names, or the rule would put both on Music)
      const short = document.doc.settings.audio.buses.some((b) => b.id === 'effects') ? 'effects' : null;
      const busOf = Object.fromEntries(sounds.map((p, i) => [p, secs[i] >= MUSIC_SECS ? 'music' : short]));
      try {
        const r = addSounds(paths, { ...opts, busOf });
        const n = Object.values(busOf).filter(Boolean).length;
        if (n && !r.error) notice(n === sounds.length ? tn(n, 'Added on the {bus} bus: 30 s or longer counts as music.', 'All {n} added on the {bus} bus: 30 s or longer counts as music.', { bus: music.name }) : tn(sounds.length, '{added} of {n} added on the {bus} bus: 30 s or longer counts as music.', '{added} of {n} added on the {bus} bus: 30 s or longer counts as music.', { added: n, bus: music.name }), 7000);
        return r;
      } catch (err) { return { error: (err as Error).message }; }
    });
  }
  /** With "Sort new sounds by kind" on (settings.audio.sortNew; it is off unless a person turned it on), and no
   *  bus asked for: each sound is listened to first and put on the show's first bus of the kind it sounds
   *  like (core/audio/kinds.ts `guessKind`: speech, a steady pulse, short, long and steady), and what was guessed
   *  is shown for the person to confirm or change (`state.added`: the chooser in the window). A guess is never
   *  silent, and a template that names a bus is kept over it. */
  function importSorted(paths: string[], opts: ImportOptions = {}): HostResult | Promise<HostResult> {
    const sounds = paths.filter((p) => AUDIO_EXT.test(p));
    if (opts.bus || !state.audioReady || !sounds.length) return addSounds(paths, opts);
    const audio = document.doc.settings.audio;
    // (the same small decode its tempo is found in; a sound that cannot be read in time is added with no guess)
    const hear = (p: string) => Promise.race([(guessWanted.add(p), tempoIn(p)).then(() => kindGuess.get(p) || null), new Promise<null>((resolve) => setTimeout(() => resolve(null), 15000))]);
    return Promise.all(sounds.map(hear)).then((guesses) => {
      const busOf: Record<string, string | null> = {}, more: Record<string, { loop: boolean }> = {};
      sounds.forEach((p, i) => {
        const g = guesses[i];
        busOf[p] = g ? kinds.busFor(audio, g.kind) : null;
        if (g && g.kind === 'ambience' && busOf[p]) more[p] = { loop: true };             // a bed goes round
      });
      try {
        const r = addSounds(paths, { ...opts, busOf, more });
        if (r.error || !r.refs) return r;
        const tplBus = (templates.templateFor(document.doc, 'audio') || {}).bus;
        const items = sounds.map((p, i): NonNullable<HostRun['added']>['items'][number] | null => {
          const id = r.refs[`imp${paths.filter((x) => AUDIO_EXT.test(x) || MIDI_EXT.test(x) || mediaKind(x)).indexOf(p)}`];
          const c = id && show.index(document.doc).byId.get(id), g = guesses[i];
          return c ? { id, name: path.basename(p), kind: g ? g.kind : null, why: g ? g.why : t('it could not be listened to in time'), bus: c.bus || 'effects', loop: !!c.loop, template: !!tplBus && !(g && busOf[p]) } : null;
        }).filter((x) => x !== null);
        const names: Record<string, string> = Object.fromEntries(audio.buses.map((b) => [b.id, b.name]));
        if (items.length === 1) {
          const it = items[0];
          const bus = names[it.bus] || it.bus;
          // i18n: {kind} is a kind of sound: speech, music, ambience, effect
          notice(it.template ? (it.loop ? t('Added on the {bus} bus, from the template, as a loop.', { bus }) : t('Added on the {bus} bus, from the template.', { bus }))
            : it.kind ? (it.loop ? t('Added on the {bus} bus: it sounds like {kind}, as a loop.', { bus, kind: it.kind }) : t('Added on the {bus} bus: it sounds like {kind}.', { bus, kind: it.kind }))
            : (it.loop ? t('Added on the {bus} bus, as a loop.', { bus }) : t('Added on the {bus} bus.', { bus })), 8000);
        } else if (items.length > 1) { state.added = { at: Date.now(), items }; schedulePush(); }
        return r;
      } catch (err) { return { error: (err as Error).message }; }
    });
  }
  function addSounds(paths: string[], { after = null, parent = null, list = null, cell = null, copy = true, bus = null, busOf = {}, more = {} }: ImportOptions = {}): HostResult {
    const ops: EditOp[] = [];
    let anchor = after;
    let n = 0;
    for (const p of paths) {
      const picture = !AUDIO_EXT.test(p) && !MIDI_EXT.test(p) && mediaKind(p);        // a video or a still dropped in: a Video cue
      const kind = MIDI_EXT.test(p) ? 'midifile' : picture ? 'video' : AUDIO_EXT.test(p) ? 'audio' : null;
      if (!kind) continue;
      const file = adopt(p, copy);
      const ref = `imp${n++}`;
      // (`list` and `cell`: sounds dropped on a cart's button; the first takes that button, the rest the free ones after it)
      // (the show's template for the cue's type first; a bus guessed from the sound, which a person switched on in
      // Settings, is kept over the template's: a new show's template names its Music bus for every sound)
      const tpl = templates.templateFor(document.doc, kind);
      ops.push({ op: 'cue.add', ref, cue: { type: kind, ...tpl, file, ...(kind === 'audio' && (bus || busOf[p]) ? { bus: bus || busOf[p], ...(!bus && more[p] ? more[p] : {}) } : {}), ...(cell && n === 1 ? { cell } : {}) }, ...(anchor ? { after: anchor } : parent ? { parent } : { list: list || (document.doc.lists.find((l) => l.name === engine.listName) || document.doc.lists[0]).id }) });
      anchor = `@${ref}`;
    }
    if (!ops.length) return { error: t('no sound or MIDI files there') };
    return document.edit(ops, { label: `add ${ops.length} sound${ops.length === 1 ? '' : 's'}` });
  }
  /** A sound file made the show's: copied into its media folder (unless it is already inside the show), and
   *  named relative to the show so the folder can move. An untitled show keeps the absolute path until it is saved. */
  function adopt(p: string, copy = true) {
    if (!document.showDir) return p;
    const rel = path.relative(document.showDir, p);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
    if (!copy) return p;
    const media = path.join(document.showDir, 'media');
    fs.mkdirSync(media, { recursive: true });
    let name = path.basename(p), k = 1;
    while (fs.existsSync(path.join(media, name)) && !sameFile(path.join(media, name), p)) name = `${path.basename(p, path.extname(p))}-${++k}${path.extname(p)}`;
    if (!fs.existsSync(path.join(media, name))) fs.copyFileSync(p, path.join(media, name));
    return `media/${name}`;
  }
  /** Files in the show's media folder that neither the show as it is nor the show as saved plays. */
  function unusedMedia() {
    if (!document.showDir) return [];
    const media = path.join(document.showDir, 'media');
    const used = new Set();
    for (const d of [document.doc, document.saved]) if (d) show.walk(d, (c) => { if (c.file) used.add(String(c.file).split('\\').join('/')); });
    let names = [];
    try { names = fs.readdirSync(media); } catch { return []; }
    return names.filter((n) => AUDIO_EXT.test(n) && !used.has(`media/${n}`)).map((n) => ({ name: n, bytes: fs.statSync(path.join(media, n)).size }));
  }
  async function cleanMedia() {
    if (!trash) return { error: t('cannot move files to the Trash on this computer') };
    const files = unusedMedia();
    let moved = 0;
    for (const f of files) { try { await trash(path.join(document.showDir!, 'media', f.name)); moved++; } catch (err) { log(`[show] could not move ${f.name} to the Trash: ${(err as Error).message}`); } }
    return { moved, of: files.length };
  }
  /** The same sound: the same bytes (a copy has a new date, so the date says nothing). */
  function sameFile(a: string, b: string) {
    try {
      if (fs.statSync(a).size !== fs.statSync(b).size) return false;
      const hash = (p: string) => (require('crypto') as typeof import('crypto')).createHash('sha1').update(fs.readFileSync(p)).digest('hex');
      return hash(a) === hash(b);
    } catch { return false; }
  }

  // ── opening shows ─────────────────────────────────────────────────────
  // which shows are this computer's own (core/show/trust.ts): kept in config.json as `shows`
  let shows: TrustRecord | null = null;
  function record() {
    if (shows) return shows;
    const c = getConfig() || {};
    shows = c.shows && typeof c.shows === 'object' ? { ...c.shows } : {};
    return shows;
  }
  function keepMine(dir: string | null, id: string) { if (!dir) return; shows = trust.remember(record(), dir, id); saveConfig({ shows }); }
  /** Whether a show folder is this computer's: made here just now, in this computer's own settings folder (the demo),
   *  in the record, or (a test run, which makes its own shows) any show not opened `elsewhere`. */
  function isMine(doc: ShowDocument, showDir: string, elsewhere: boolean) {
    if (doc.made) return true;
    if (userDir) { const rel = path.relative(trust.keyOf(userDir), trust.keyOf(showDir)); if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return true; }
    if (trust.isMine(record(), showDir, doc.doc.id)) return true;
    return smoke && !elsewhere;
  }
  /** `elsewhere`: a test run's way of opening a show as one from another computer. */
  /** `rescue`: a show file that cannot be read is replaced by what its folder has (ShowDocument.open), when the person has said so. */
  function open(showDir: string, keep = false, { elsewhere = false, rescue = false } = {}) {
    const doc = ShowDocument.open(showDir, { rescue });
    if (doc.remoteKey) {
      const keys = { ...((getConfig() || {}).remoteKeys || {}) };
      if (keys[doc.doc.id] !== doc.remoteKey) { keys[doc.doc.id] = doc.remoteKey; saveConfig({ remoteKeys: keys }); }
      log('[show] the web remote\'s key was in the show file: it is kept on this computer now, and the next save leaves it out of the show');
    }
    away = !isMine(doc, showDir, elsewhere);
    doc.localOnly = away;
    if (doc.made) keepMine(showDir, doc.doc.id);
    // a show made here just now (Start from a Folder) has itself as it started for a first version
    if (doc.made && !doc.listVersions().length) versionStore.save(showDir, doc.doc, { note: t('as started') });      // i18n: a version's note: the show as it was made, before any change
    holdOut();
    bind(doc, keep);
    if (away) { log(`[show] ${showDir} came from another computer: its network features are off until they are turned on`); showLog.add('show', 'This show came from another computer: its network features are off until you turn them on.'); }
    const recent = [showDir, ...((getConfig() || {}).recent || []).filter((p) => p !== showDir)].slice(0, 8);
    saveConfig({ lastShow: showDir, recent });
    log(`[show] opened ${showDir}${doc.warnings.length ? ` (${doc.warnings.length} warnings)` : ''}${doc.recovered ? ' with unsaved changes from last time' : ''}`);
    if (doc.rescued) notice(doc.recovered ? t('The show file could not be read. This is {version}, with the unsaved changes made since. The unreadable file is kept in the show folder.', { version: doc.rescued }) : t('The show file could not be read. This is {version}. The unreadable file is kept in the show folder.', { version: doc.rescued }), 15000);
    else if (doc.recovered) notice(t('Unsaved changes from last time are back. Save keeps them; Revert discards them.'), 9000);
    // what was in the file and could not be kept as written (a cue of a kind this version does not have, an id used twice)
    if (doc.warnings.length) {
      for (const w of doc.warnings.slice(0, 20)) showLog.add('warning', `opening the show: ${w}`);
      notice(doc.warnings.length > 1 ? t('{n} things in this show could not be read as written: {first} (and {more} more, in the show log).', { n: doc.warnings.length, first: doc.warnings[0], more: doc.warnings.length - 1 })
        : t('1 thing in this show could not be read as written: {first}.', { first: doc.warnings[0] }), 15000);
    }
    return doc;
  }
  /** A show made here (new, imported, from a template): this computer's. */
  function madeHere() { away = false; holdOut(); }
  function untitled(doc?: ShowDoc) { const d = new ShowDocument({ doc, journalFile: untitledJournal }); bind(d); d.journal(); saveConfig({ lastShow: null }); return d; }
  function openUntitled() { madeHere(); untitled(); }
  /** At the start of the app: the show that was in no folder when it last stopped, back as it was. False when there is none. */
  function recoverUntitled() {
    if (!untitledJournal || !fs.existsSync(untitledJournal)) return false;
    let doc: ShowDoc;
    try { doc = show.normalise(JSON.parse(fs.readFileSync(untitledJournal, 'utf8'))).doc; }
    catch (err) { log(`[show] the unsaved show from last time cannot be read: ${(err as Error).message}`); try { fs.renameSync(untitledJournal, `${untitledJournal}.unreadable`); } catch { /* left */ } return false; }
    if (!doc.lists.some((l) => l.cues.length)) { try { fs.unlinkSync(untitledJournal); } catch { /* gone */ } return false; }
    madeHere();
    const d = new ShowDocument({ doc, journalFile: untitledJournal });
    d.journalOwned = true; d.recovered = true;
    bind(d);
    d.journal();
    saveConfig({ lastShow: null });
    log(`[show] the unsaved show from last time is back: ${doc.title}`);
    notice(t('“{title}” was not saved to a folder when the app last stopped. It is back as it was: Save keeps it.', { title: doc.title }), 15000);
    return true;
  }
  /** At the start of the app, when another show is being opened instead: last time's unsaved show is put with the
   *  backups of shows with no folder (View ▸ Backups on a new show), so the next one cannot write over it. */
  function shelveUntitled() {
    if (!untitledJournal || !fs.existsSync(untitledJournal)) return false;
    try {
      const doc = show.normalise(JSON.parse(fs.readFileSync(untitledJournal, 'utf8'))).doc;
      if (doc.lists.some((l) => l.cues.length)) backups.write(path.join(userDir!, 'backups', 'untitled'), doc);
      fs.unlinkSync(untitledJournal);
      log(`[show] last time's unsaved show (${doc.title}) is with the backups of unsaved shows`);
      return true;
    } catch (err) { log(`[show] last time's unsaved show could not be put with the backups: ${(err as Error).message}`); return false; }
  }
  /** A show read from another program's file (a QLab workspace): open, untitled, with the report of what came across. */
  function openImported(doc: ShowDoc, report: ImportReport) {
    madeHere();
    untitled(doc);
    state.imported = report;
    startedAs = { doc: JSON.parse(show.stringify(doc)), note: t('as imported') };      // i18n: a version's note: the show as it came from QLab, before any change
    endAtFileEnd = new Set(report.endAtFileEnd || []);
    log(`[show] imported ${report.source}: ${report.counts.cues} cues, ${report.issues.length} notes`);
    schedulePush();
  }
  /** A new show started from a template (core/show/show-templates.ts): open, untitled, nothing saved. */
  function openTemplate(doc: ShowDoc) { madeHere(); untitled(doc); log(`[show] new from a template: ${doc.lists.reduce((n, l) => n + l.cues.length, 0)} cues`); }
  /** Save an untitled show (or a copy of this one) to a new folder and carry on there. */
  function saveAs(showDir: string) {
    fs.mkdirSync(path.join(showDir, 'media'), { recursive: true });
    const was = document.showDir, start = startedAs;
    if (was && fs.existsSync(path.join(was, 'media'))) fs.cpSync(path.join(was, 'media'), path.join(showDir, 'media'), { recursive: true });
    // every file a cue names comes along (core/show/collect.ts): those inside the old folder in the same place, those
    // from anywhere else into media/ with the cue re-aimed; a file that is not there is said by name
    const skip = (f: string) => away && trust.isRemote(f);
    const got = collect(document.doc, { from: was, to: showDir, skip });
    const moved = got.ops.length ? applyOps(document.doc, got.ops).doc : document.doc;
    // the title follows the folder's name unless the person gave it one: a show with no folder yet, or one whose title is
    // still its old folder's name (Start from a Folder, or a Save As before), is called what it was saved as
    const folderName = (dir: string) => path.basename(dir).replace(/\.ecshow$/i, '');
    const title = !was || document.doc.title === folderName(was) ? folderName(showDir) : document.doc.title;
    // the show file last, and whole or not at all: a folder that a full disk stopped half-way is not yet a show
    atomicWrite(ShowDocument.filePath(showDir), show.stringify({ ...moved, title }), { durable: true });
    // (Undo carries on through what was done, its steps aimed at the files where they are now: going back does not
    // point a sound back outside the show folder)
    const aim = (steps: typeof document.undoStack) => (Object.keys(got.names).length ? steps.map((x) => ({ ...x, doc: show.stringify(reaim(JSON.parse(x.doc), got.names)) })) : steps);
    const before = { undo: aim(document.undoStack), redo: aim(document.redoStack) };
    // (saved here, a show of this computer's is this computer's in its new folder too; one from elsewhere stays held back)
    if (!away) keepMine(showDir, document.doc.id);
    const doc = open(showDir, true, { elsewhere: away });
    doc.undoStack = before.undo; doc.redoStack = before.redo;      // the same show carrying on: Undo still goes back through what was done
    const said = collectedText(got);
    if (said) notice(said, got.missing.length ? 15000 : 9000);
    for (const f of got.missing) showLog.add('warning', `save as: ${f} could not be found and did not come along`);
    // a show saved to a folder has a version to go back to from then on; an imported one has the show as it came in
    // first, its sounds in the folder too, so going back to it is one Restore
    if (!doc.listVersions().length) {
      if (start) {
        const first = reaim(JSON.parse(show.stringify({ ...start.doc, id: doc.doc.id, title })), got.names);
        const more = collect(first, { from: showDir, to: showDir, skip });
        versionStore.save(showDir, more.ops.length ? applyOps(first, more.ops).doc : first, { note: start.note });
        versionStore.save(showDir, doc.doc, { note: t('first version') });       // (the file was just written whole: this is it)
        doc.emit('change', { doc: doc.doc, reason: 'save' });
      } else doc.save({ note: t('first version') });
    }
    return doc;
  }

  // ── pointing: the assistant rings a place in the window (show_in_app, core/ui/places.ts) ───────────────
  // The place goes out with the state; the main window brings it into view, rings it, and says (`pointed`) whether it
  // could. Never in Show mode: nothing is drawn over the show while it runs.
  const pointer = (() => {
    let seq = 0;
    const waiting = new Map<number, (r: Pointed) => void>();
    return {
      locked: () => state.mode === 'show',
      point(place: PointAt): Pointed | Promise<Pointed> {
        if (state.mode === 'show') return { ok: false, why: 'Show mode' };
        const id = ++seq;
        state.point = { ...place, id, at: Date.now() };
        schedulePush();
        return new Promise<Pointed>((resolve) => {
          const t = setTimeout(() => { waiting.delete(id); if (state.point && state.point.id === id) state.point = null; resolve({ ok: false, why: 'the window did not answer' }); }, 3000);
          waiting.set(id, (r: Pointed) => { clearTimeout(t); resolve(r); });
        });
      },
      // (answered, it is not sent again: a window started afresh does not ring an old place)
      answered(c: Commands['pointed']) { if (state.point && c && state.point.id === c.id) state.point = null; const done = waiting.get(c && c.id); if (!done) return; waiting.delete(c.id); done({ ok: !!c.ok, why: c.why || '', instead: c.instead || '' }); },
    };
  })();

  // ── agents outside the app (Claude Code, Codex, anything speaking MCP), through the bridge ───────────────
  // Each has its own draft, exactly as the built-in assistant's turn does; a proposal lands in the same review.
  const agentTools = require('../../core/assistant/tools') as typeof import('../../core/assistant/tools');
  const agentSessions = new Map<string, Partial<ToolContext> & { draft: ShowDoc | null; of: ShowDocument }>();          // session -> { draft, of: the ShowDocument it was made from }
  async function agentCall(session: string, name: string, input: ToolInput, client = 'an agent') {
    let ctx = agentSessions.get(session);
    if (!ctx || ctx.of !== document) { ctx = { draft: null, of: document }; agentSessions.set(session, ctx); }
    ctx.document = document; ctx.engine = engine; ctx.rig = rig.service; ctx.ui = pointer;
    if (assistant) assistant.noteStep(agentTools.describeCall(name, input));
    const r = await agentTools.execute(name, input, ctx as ToolContext);      // (a tool that asks a device waits for its answer)
    log(`[agent] ${client}: ${name}${r.is_error ? ' (refused)' : ''}`);
    if (r.point && assistant) assistant.notePoint(r.point);
    if (r.proposal) {
      ctx.draft = null;
      // (a turn started from the app's own drawer applies or not when it ends; this is for an agent run from outside)
      if (assistant && !assistant.busy) landOutside(r.proposal, client);
    }
    schedulePush();
    return { content: r.content, is_error: !!r.is_error };
  }
  /** A proposal from outside the app (an agent, the API, show.json changed on disk): applied at once when the person
   *  has said so (Settings ▸ Assistant ▸ Apply at once; never in Show mode), else waiting in the review, said once. */
  function landOutside(id: string, client: string) {
    const summary = document.proposal ? document.proposal.summary : '';
    let applied = false;
    if (assistant && assistant.config.autoApply && state.mode !== 'show') { try { document.accept(id); applied = true; } catch { /* stale */ } }
    if (assistant) assistant.noteExternal(client, summary, applied);
    if (!applied) notice(t('{client} has a change for you to review (Assistant).', { client }), 6000);      // i18n: {client} is a program's name, e.g. Claude Code, or "an agent"
    schedulePush();
    return applied;
  }

  // ── the agent door (docs/agents.md): live state, events, control in Edit mode, edits as proposals, and show.json
  //    watched for changes made outside. All of it only while the person has said "Let coding agents work on the
  //    show" (Settings ▸ Assistant): the app's own assistant reaches the bridge too, and gets none of this. ──
  const agentsAllowed = () => (require('../../core/assistant/mcp') as typeof import('../../core/assistant/mcp')).agentsLetIn(getConfig());
  /** The show as it is playing, in one object: what an agent reads before it acts (`GET /api/state`). */
  function liveView() {
    const e = engine.snapshot(), idx = show.index(document.doc).byId;
    const named = (id: string | null | undefined) => { const c = id ? idx.get(id) : null; return c ? { id: c.id, number: c.number || null, name: c.name || cueTypes.defaultName(c, idx), type: c.type } : null; };
    return {
      at: Date.now(),
      show: { title: document.doc.title, folder: document.showDir, saved: !document.dirty, unsaved: document.dirty ? document.unsaved().length : 0 },
      mode: state.mode,
      list: engine.listName,
      standingBy: named(e.playhead),
      // (each with its id, number and name, also one the show's index does not have: a cue removed while it plays)
      playing: (e.active as { id: string; kind: string; elapsed: number; total: number; paused?: boolean; name?: string }[]).map((a) => ({ ...(named(a.id) || { id: a.id, number: null, name: a.name || a.id, type: a.kind }), kind: a.kind, elapsed: Math.round(a.elapsed * 100) / 100, total: Math.round(a.total * 100) / 100, paused: !!a.paused })),
      proposal: document.proposal ? { id: document.proposal.id, summary: document.proposal.summary, changes: document.proposal.changes.length } : null,
      rig: (rig.snapshot() as { summary?: unknown }).summary || null,
      log: showLog.n,
    };
  }
  /** What an agent may do to the show while it plays, each as the app's own command (Edit mode only). */
  const CONTROL: Record<string, string> = {
    go: 'GO: the cue standing by', stop: 'stop a cue (`id` or `number`; `fade`: fade it out first), or everything with neither', pause: 'pause a cue, or everything', resume: 'resume a cue, or everything',
    playhead: 'stand by on a cue (`id` or `number`)', jump: 'stand by on a cue or a section by number or name (`number`)', start: 'start one cue and what continues from it, leaving the playhead (`id` or `number`)',
    load: 'Load to Time: the cue standing by (or `id`) starts `secs` in', fadeall: 'fade everything out over `secs` and stop it', panic: 'stop everything now', reset: 'stop everything and put the show back as it was saved to play',
    level: 'one playing cue\'s level, for this playing only (`id`, `db`)', bus: 'a bus fader (`name`, `db`), not kept in the show', master: 'the master fader (`db`), not kept in the show',
  };
  function control(c: { op?: string; [k: string]: unknown }, client: string) {
    const op = String(c.op || '');
    if (!CONTROL[op]) return { error: `no such control: ${op || '(none)'} (one of ${Object.keys(CONTROL).join(', ')})` };
    if (state.mode === 'show') return { error: 'Show mode: only a person runs the show. An agent can read it (state, events), and act again in Edit mode.' };
    // (stop / pause / resume with no cue named: every cue)
    if ((op === 'stop' || op === 'pause' || op === 'resume') && c.id == null && c.number == null) {
      for (const id of [...engine.running.keys()]) cmd({ op, id, from: `agent:${client}` } as HostCommand);
      showLog.add('show', `${client}: ${op} everything`);
      schedulePush(); return { ok: true };
    }
    if (op === 'stop' && (c.id != null || c.number != null) && !idOf(c as CueNamed)) return { error: `no cue ${c.number != null ? `numbered ${c.number}` : c.id}` };
    const { commit, ...rest } = c;           // (a fader from outside is never written into the show)
    const r = cmd({ ...rest, op, from: `agent:${client}` } as HostCommand);
    if (op !== 'level' && op !== 'bus' && op !== 'master') showLog.add('show', `${client}: ${op}${c.number != null ? ` ${c.number}` : ''}`);
    schedulePush();
    return r && typeof r === 'object' ? r : { ok: true };
  }
  /** The API's routes (`/api/…` on the bridge), each with what it does: `GET /api` answers this list. */
  const ROUTES = [
    ['GET', '/api', 'this list'],
    ['GET', '/api/state', 'the show as it is playing: mode, standing by, what is playing, unsaved changes, the waiting proposal, the Rig'],
    ['GET', '/api/events', 'a stream (text/event-stream) of `state` as it changes and `log` lines as they happen'],
    ['GET', '/api/log?since=N', 'the show log after line N'],
    ['GET', '/api/show', 'the show document (show.json as the app has it, unsaved changes included) and its hash'],
    ['GET', '/api/outline', 'every cue, as the assistant is shown it'],
    ['GET', '/api/reference', 'the edit operations and every cue type\'s fields'],
    ['POST', '/api/propose', '{ ops, summary }: edit operations, checked and staged as a proposal (applied at once if the person has said so)'],
    ['POST', '/api/check', '{ ops? }: what would not work in a performance, with these operations or as it is'],
    ['POST', '/api/simulate', '{ from?, gos?, gap?, ops? }: a dry run of pressing GO, second by second (with these operations first, if given)'],
    ['POST', '/api/control', '{ op, … }: run the show (Edit mode only): ' + Object.keys(CONTROL).join(', ')],
    ['POST', '/api/accept', '{ keys? }: accept the waiting proposal, or some of its changes (as the person would)'],
    ['POST', '/api/reject', '{ keys? }: turn it down, or some of its changes'],
    ['POST', '/api/save', 'save the show (a new version)'],
    ['POST', '/api/tool', '{ name, input, session? }: any of the assistant\'s tools, by name'],
  ] as const;
  /** One API request: `{ code, body }`. Nothing here is reached unless the person allows agents. */
  async function agentApi(method: string, url: string, body: Record<string, unknown> = {}, client = 'an agent'): Promise<{ code: number; body: unknown }> {
    const ok = (b: unknown) => ({ code: 200, body: b }), bad = (code: number, error: string) => ({ code, body: { error } });
    if (!agentsAllowed()) return bad(403, 'Endless Cues is not letting agents work on the show: turn on “Let coding agents work on the show” in Settings ▸ Assistant.');
    const u = new URL(url, 'http://local'), route = `${method} ${u.pathname.replace(/\/$/, '') || '/'}`;
    // (a tool on a draft of its own, thrown away after: with `ops`, they are put on the draft first, so a check or a dry
    // run can be of a change before it is proposed)
    const tool = async (name: string, input: ToolInput, ops?: unknown) => {
      const ctx = { document, engine, rig: rig.service, ui: pointer, draft: null } as unknown as ToolContext;
      if (Array.isArray(ops)) { const e = await agentTools.execute('edit_show', { ops } as ToolInput, ctx); if (e.is_error) return bad(422, e.content); }
      const r = await agentTools.execute(name, input, ctx);
      return r.is_error ? bad(422, r.content) : ok({ text: r.content });
    };
    switch (route) {
      case 'GET /api': return ok({ app: 'Endless Cues', version: require('../../package.json').version, docs: 'https://github.com/jeshua/endless_cues/blob/main/docs/agents.md', routes: ROUTES.map(([m, p, says]) => ({ method: m, path: p, says })), control: CONTROL });
      case 'GET /api/state': return ok(liveView());
      case 'GET /api/log': return ok({ lines: showLog.since(Number(u.searchParams.get('since')) || 0, 500) });
      case 'GET /api/show': return ok({ hash: show.hash(document.doc), doc: document.doc });
      case 'GET /api/outline': return tool('read_show', {});
      case 'GET /api/reference': return tool('read_reference', {});
      case 'POST /api/check': return tool('check_show', {}, body.ops);
      case 'POST /api/simulate': { const { ops, ...input } = body; return tool('simulate', input as ToolInput, ops); }
      case 'POST /api/tool': { const r = await agentCall(String(body.session || client), String(body.name || ''), (body.input || {}) as ToolInput, client); return r.is_error ? bad(422, r.content) : ok({ text: r.content }); }
      case 'POST /api/propose': {
        if (!Array.isArray(body.ops)) return bad(400, '`ops`: a list of edit operations (GET /api/reference lists them)');
        if (state.mode === 'show') return bad(409, 'Show mode: editing is locked. Ask again in Edit mode.');
        let p;
        try { p = document.propose(body.ops as EditOp[], { summary: String(body.summary || ''), author: client }); } catch (err) { return bad(422, (err as Error).message); }
        const applied = landOutside(p.id, client);
        return ok({ proposal: applied ? null : p.id, applied, summary: p.summary, changes: p.changes.length });
      }
      case 'POST /api/accept': {
        if (!document.proposal) return bad(404, 'no change is waiting');
        const r = cmd({ op: 'accept', id: document.proposal.id, ...(Array.isArray(body.keys) ? { keys: body.keys as string[] } : {}) } as HostCommand) as { error?: string };
        return r && r.error ? bad(409, r.error) : ok(r || { ok: true });
      }
      case 'POST /api/reject': {
        if (!document.proposal) return bad(404, 'no change is waiting');
        const r = cmd({ op: 'reject', id: document.proposal.id, ...(Array.isArray(body.keys) ? { keys: body.keys as string[] } : {}) } as HostCommand);
        return ok(r || { ok: true });
      }
      case 'POST /api/save': {
        if (!document.showDir) return bad(409, 'the show has no folder yet: a person saves it the first time (File ▸ Save)');
        const r = cmd({ op: 'save', note: String(body.note || `saved by ${client}`), asking: false } as HostCommand) as { error?: string };
        return r && r.error ? bad(409, r.error) : ok(r || { ok: true });
      }
      case 'POST /api/control': { const r = control(body as { op?: string }, client) as { error?: string }; return r && r.error ? bad(409, r.error) : ok(r); }
      default: return bad(404, `no route ${route}: GET /api lists them`);
    }
  }
  /** Follow the show as it plays (`GET /api/events`): `send(event, data)` with the state as it changes (at most ten
   *  times a second) and each new line of the show log. Returns the way to stop. */
  function agentEvents(send: (event: string, data: unknown) => void) {
    let lastLog = showLog.n, lastKey = '';
    const tick = () => {
      if (!agentsAllowed()) return;
      const v = liveView(), { at, ...rest } = v, key = JSON.stringify(rest);
      if (key !== lastKey) { lastKey = key; send('state', v); }
      for (const l of showLog.since(lastLog, 200)) { send('log', l); lastLog = l.n; }
    };
    tick();
    const t = setInterval(tick, 100);
    return () => clearInterval(t);
  }

  // show.json changed outside the app (core/show/outside.ts). Always watched, whatever is let in: while agents are let
  // in, only what changed outside comes in, as a proposal; while they are not, nothing is read in, and a line says the
  // file changed (with Turn on, or Reload from disk, both the person's own choice). Either way the change is not lost to
  // the next save: save() refuses to write over a change nobody has answered (core/show/document.ts `DiskChanged`).
  let watcher: fs.FSWatcher | null = null, watchedDir: string | null = null, outsideDue: NodeJS.Timeout | null = null, lastOutside = '';
  function watchOutside() {
    const dir = document.showDir;
    if (dir === watchedDir && watcher) { lastOutside = ''; if (outsideDue) clearTimeout(outsideDue); outsideDue = setTimeout(readOutside, 50); return; }      // (let in or out since: read again)
    if (watcher) { try { watcher.close(); } catch { /* closed */ } watcher = null; }
    watchedDir = dir; lastOutside = '';
    if (!dir) return;
    try {
      // (the folder, not the file: an editor that saves by writing a new file and renaming it replaces the file watched)
      watcher = fs.watch(dir, (_ev, name) => { if (name && String(name) !== 'show.json') return; if (outsideDue) clearTimeout(outsideDue); outsideDue = setTimeout(readOutside, 250); });
      watcher.on('error', () => { watcher = null; });
    } catch (err) { log(`[outside] cannot watch ${dir}: ${(err as Error).message}`); }
  }
  /** The heading of a change read from show.json: which cue, and what changed of it, in plain words ("Cue 30 Storm:
   *  number 3 → 30, name — → Storm"). Anything else as the show's own describer says it. */
  function outsideWords(changes: Change[]) {
    const views = changes.map((c) => c.kind === 'changed' && c.fields.length
      ? t('Cue {cue}: {what}', { cue: c.label, what: c.fields.map((f) => t('{field} {from} → {to}', { field: inSentence(t(f.label)), from: f.from, to: f.to })).join(', ') })      // i18n: {cue} is the cue's number and name; {what} lists its changes, e.g. "number 3 → 30, name — → Storm"
      : describeChanges([c]));
    return views.length > 3 ? t('{list}; and {n} more', { list: views.slice(0, 3).join('; '), n: views.length - 3 }) : views.join('; ');
  }
  function readOutside() {
    outsideDue = null;
    if (!document.showDir || document.showDir !== watchedDir) return;
    const d = document.diskChange();
    // (nothing new: the app's own save read back, a change already answered, or a file half-written that the next write will finish)
    if (!d) { if (state.outside) { state.outside = null; schedulePush(); } lastOutside = ''; return; }
    const key = show.stringify(d.disk);
    if (key === lastOutside && (state.outside || (document.proposal && document.proposal.disk))) return;      // (said already)
    lastOutside = key;
    const r = d.outside;
    if (!r) { document.answerDisk(d.disk); return; }       // (the window already has every change in it)
    const what = outsideWords(r.changes);
    log(`[outside] show.json changed: ${describeChanges(r.changes)}`);
    if (!agentsAllowed()) {
      state.outside = { what, at: Date.now() };
      notice(t('show.json was changed outside the app. It is not read in: see the line above the list.'), 6000);
      return;
    }
    state.outside = null;
    const summary = r.whole ? t('show.json changed outside the app: {what} (the file as a whole: unsaved changes in the window are not in it)', { what })
      : r.skipped.length ? t('show.json changed outside the app: {what} ({n} more could not be brought across alone)', { what, n: r.skipped.length })
      : t('show.json changed outside the app: {what}', { what });
    const p = document.proposeDocument(r.doc, { summary, author: 'outside', disk: d.disk });
    landOutside(p.id, 'show.json, changed outside the app');
  }
  /**
   * Save, with show.json holding a change made outside that nobody has answered: never written over in silence. The
   * person is asked: bring it in and save (when the file's change and the window's can both be kept), keep mine and
   * save (what the file held is kept as a version first), or cancel. An agent's save (`asking: false`) is refused.
   */
  function saveOverOutside(c: Extract<HostCommand, { op: 'save' | 'save-version' }>): HostResult | Promise<HostResult> | null {
    const d = document.diskChange();
    if (!d) return run({ ...c, over: true });      // (answered meanwhile)
    const r = d.outside, both = !!(r && !r.whole && !r.skipped.length);
    if (c.asking === false || !ask) return { error: t('Not saved: show.json was changed outside the app, and that change has not been accepted or turned down yet.'), outside: true };
    const BRING = t('Bring It In and Save'), MINE = t('Keep Mine and Save'), CANCEL = t('Cancel');
    const buttons = [...(both ? [BRING] : []), MINE, CANCEL];
    const said = [r ? outsideWords(r.changes) : '',
      both ? t('Bring It In and Save keeps both: the change in the file, and your changes in the window.') : t('The change in the file and your changes touch the same thing: both cannot be kept as they are.'),
      t('Keep Mine and Save writes the show over the file. What the file held is kept in Versions.')].filter(Boolean);
    const k = ask({ type: 'warning', message: t('show.json was changed outside the app since it was last saved.'), detail: said.join('\n\n'), buttons, defaultId: 0, cancelId: buttons.length - 1 });
    if (buttons[k] === BRING) { reloadFromDisk(); return run({ ...c, over: false }); }
    if (buttons[k] === MINE) {
      if (document.proposal && document.proposal.disk) document.reject(document.proposal.id);
      state.outside = null;
      return run({ ...c, over: true });
    }
    notice(t('Not saved: show.json was changed outside the app. Review that change, or save again to choose.'), 8000);
    return { canceled: true };
  }
  /** Reload from disk (the person's own choice): what changed in show.json comes into the show, the window's unsaved
   *  changes kept where they can be (outside.ts); one undoable edit, and the file is answered. */
  function reloadFromDisk() {
    const d = document.diskChange();
    state.outside = null;
    if (!d) return { ok: true, same: true };
    if (document.proposal && document.proposal.disk) document.reject(document.proposal.id);
    const r = d.outside;
    if (r) document.replace(r.doc, { label: t('reload show.json from disk'), reason: 'proposal' });
    document.answerDisk(d.disk);
    lastOutside = '';
    schedulePush();
    return { ok: true, whole: !!(r && r.whole) };
  }

  /** Why a file could not be written, in words a person can act on (the system's own sentence when it is none of these). */
  function whyNotWritten(err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOSPC' || code === 'EDQUOT' ? t('the disk is full')
      : code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? t('its folder cannot be written to')
      : code === 'ENOENT' || code === 'ENXIO' || code === 'EIO' ? t('its folder cannot be reached (a drive that has been unplugged?)')
      : (err as Error).message;
  }

  // ── timed backups: a copy of the working document, every few minutes while it is changing ──
  let lastBackupAt = Date.now();
  /** Where this show's backups are: in its folder, or (a show not saved to a folder yet) in this computer's settings folder. */
  function backupDir() { return document.showDir ? backups.dirOf(document.showDir) : userDir ? path.join(userDir, 'backups', 'untitled') : null; }
  function backupNow() {
    lastBackupAt = Date.now();
    const dir = backupDir();
    if (!dir) return null;
    // (an untitled show with nothing in it is not worth a file)
    if (!document.showDir && !document.doc.lists.some((l) => l.cues.length)) return null;
    try { const b = backups.write(dir, document.doc, { keep: Number((document.doc.settings.backup || {}).keep) || backups.KEEP }); if (b) log(`[backup] ${b.name}`); return b; }
    catch (err) { log(`[backup] could not be written: ${(err as Error).message}`); return null; }
  }
  function checkBackup() {
    const mins = Number((document.doc.settings.backup || {}).minutes);
    if (mins > 0 && Date.now() - lastBackupAt >= mins * 60000) backupNow();
  }
  let backupTimer: ReturnType<typeof setInterval> | undefined;
  /** The playback log as CSV: all of it from the show's folder, or (an untitled show) what this session has played. */
  function playlogCsv() {
    const file = playlogFile();
    try { if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8'); } catch { /* fall through to memory */ }
    return toCsv(playlog.entries());
  }
  /** This show as a template, and its settings as a file (core/show/show-templates.ts). */
  const templateOf = (name: string) => showTemplates.templateOf(document.doc, { name, showDir: document.showDir });
  const settingsFile = () => showTemplates.settingsOf(document.doc);

  // Ops a module may only use where the host has them, named here once it does (OSC control asks before it sends
  // "/cue/x/loadAt" for a cue that is not standing by, "/cue/x/reset", "/playhead/none"):
  //   'load-id'  load { id, secs }      'reset-id'  reset { id }      'playhead-none'  playhead { id: null }
  //   'sequence'  sequence { step }: the playhead to the next or the previous cue that needs a GO
  const SUPPORTS = new Set(['load-id', 'reset-id', 'playhead-none', 'sequence']);
  const api: HostApi = { cmd, snapshot, notice, showId: () => document.doc.id, remoteKey, onPush: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
                onCmd: (fn) => { cmdListeners.add(fn); return () => cmdListeners.delete(fn); }, supports: (what) => SUPPORTS.has(what) };

  // ── recording the show's sound (what the main outputs get, after the limiter) into the show folder ──
  let recording: { fd: number; file: string; bytes: number; rate: number; since: number } | null = null;
  function wavHeader(bytes: number, rate: number) {
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + bytes, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
    h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(bytes, 40);
    return h;
  }
  function startRecording() {
    if (recording) return { file: recording.file };
    if (!document.showDir) { notice(t('Save the show to a folder first.'), 6000); return { error: t('Save the show to a folder first') }; }
    const dir = path.join(document.showDir, 'recordings');
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date(), p2 = (n: number) => String(n).padStart(2, '0');
    const file = path.join(dir, `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}.${p2(d.getMinutes())}.${p2(d.getSeconds())}.wav`);
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, wavHeader(0, 48000));
    recording = { fd, file, bytes: 0, rate: 48000, since: Date.now() };
    audioCmd({ op: 'record', on: true });
    log(`[rec] recording to ${file}`);
    return { file };
  }
  function stopRecording() {
    if (!recording) return null;
    const r = recording; recording = null;
    audioCmd({ op: 'record', on: false });
    try { fs.writeSync(r.fd, wavHeader(r.bytes, r.rate), 0, 44, 0); fs.closeSync(r.fd); } catch (err) { log(`[rec] ${(err as Error).message}`); }
    log(`[rec] stopped: ${Math.round(r.bytes / (r.rate * 4))} s`);
    return { file: r.file, secs: r.bytes / (r.rate * 4) };
  }

  // ── clock triggers: a cue that fires at a time of day ───────────────────
  let clockDay = '', clockFired = new Set<string>();
  /** `now`: the time to check against (a test hands in a time of its own). */
  function checkClock(now = new Date()) {
    if (away) return;                 // (a show from another computer: no clock trigger until it is turned on)
    const day = now.toDateString();
    if (day !== clockDay) { clockDay = day; clockFired = new Set<string>(); }
    // (which are due, and that a time long past does not fire: core/show/triggers.ts)
    for (const c of clockDue(document.doc, now, clockFired)) {
      if (!engine.byId.has(c.id)) continue;
      log(`[clock] ${c.clockTrigger} fires ${c.number || c.id}`); notice(t('{time}: {cue} started by its clock', { time: String(c.clockTrigger), cue: `${c.number ? `${c.number} · ` : ''}${labels[c.id] || c.name || t('a cue')}` }), 6000); startBy(c.id, `the clock, ${c.clockTrigger}`);
    }
  }
  let clockTimer: ReturnType<typeof setInterval> | undefined;

  function start() {
    if (!smoke) clockTimer = setInterval(() => { try { checkClock(); } catch (err) { log(`[clock] ${(err as Error).message}`); } }, 500);
    if (!smoke) backupTimer = setInterval(() => { try { checkBackup(); } catch (err) { log(`[backup] ${(err as Error).message}`); } }, 20000);
    startAudio();
    router.choose(engineChosen());
    stage.start();
    ticker = setInterval(() => {
      // (an engine chosen while something played takes over once nothing does)
      const r = router.status();
      if (r.pending && !engine.running.size) router.choose(r.pending);
      if (engine.active().length || state.level) schedulePush();
    }, TICK_MS);
    bind(document);                 // the untitled show the app starts on is a show like any other: its edits reach the engine
  }
  /** The show log's last lines as a problem report may carry them: no cue's name and no file's (core/log/show-log.ts). */
  function reportLog(count = 200) {
    const names = [];
    show.walk(document.doc, (c) => { names.push(c.name, labels[c.id]); if (c.file) names.push(path.basename(String(c.file)), String(c.file)); });
    names.push(document.doc.title);
    return bareLines(showLog.tail(count), names);
  }
  function stop() {
    stopRecording(); playlog.endAll(); transport.stop();
    showLog.add('show', 'closed'); showLog.flushSync();
    clearInterval(ticker); clearInterval(clockTimer); clearInterval(backupTimer); clearInterval(wallTimer);
    for (const inst of running.values()) { try { inst.stop(); } catch { /* going */ } }
    running.clear();
    rig.close();
    hub.close();
    lighting.close();
    if (audioWin && !audioWin.isDestroyed()) audioWin.destroy();
    lostFiles.stop();
    router.stop();
    stage.stop();
  }

  return { start, stop, cmd, snapshot, open, openUntitled, openImported, openTemplate, saveAs, adopt, agentCall, agentApi, agentEvents, watchOutside, liveView, engine, lighting, addView: (wc: WebContents) => { views.add(wc); schedulePush(); }, removeView: (wc: WebContents) => views.delete(wc),
           get document() { return document; }, isDirty: () => document.dirty, isUnkept: () => document.unkept, recoverUntitled, shelveUntitled, isSounding: () => engine.running.size > 0, notice, midiIn, backupNow, playlogCsv, templateOf, settingsFile, checkClock, transport, played: () => played, moduleDefs: MODULES, stage, audioWindow: () => audioWin, audioEvent: onAudioEvent,
           pretendHeard: (id: string, text: string) => hub.pretendHeard(id, text), pretendInput: (text: string, from: HubFrom, reply?: HubReply) => hub.pretendInput(text, from, reply),
           showLog, reportLog };      // (a test run sends and hears nothing: this stands in for a device's answer)
}

/** The show host, as main.ts and the modules have it. */
export type Host = ReturnType<typeof createHost>;
/** What the host pushes to each window on 'ec-state' (`window.ec.onState`): everything on a show's first push and
 *  whenever the document has changed since that window was last sent it (`doc`, `labels`, …), less otherwise. */
export type HostState = ReturnType<Host['snapshot']>;

export { createHost };
