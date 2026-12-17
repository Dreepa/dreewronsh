export type Blip = 'click' | 'ok' | 'fail' | 'alarm' | 'weird';

/* ------------------------------------------------------------------------- *
 * Vollständig prozedurales Audio (WebAudio). Keine Samples, keine Dateien.
 *
 * Schichten:
 *   1. Score     – Akkordbett (4 Pad-Stimmen, A-Phrygisch), Subbass, Drone,
 *                  fernes Motiv mit Feedback-Delay, Puls ab heat > ~0.4.
 *   2. Unterton  – verstimmter Tritonus-/Sekund-Cluster, Flüsterrauschen;
 *                  ab resonance > 0.6 verstimmt sich der Score und verliert
 *                  den Takt, nahe 1.0 rastet alles in einen Tritonus ein.
 *   3. Master    – Faltungshall, Kompressor, Soft-Clipper.
 *   4. SFX       – fünf UI-Töne.
 *
 * Getaktet wird über einen Lookahead-Scheduler (setInterval + currentTime).
 * ------------------------------------------------------------------------- */

// --- kleine Helfer ---------------------------------------------------------

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mtof = (midi: number): number => 440 * Math.pow(2, (midi - 69) / 12);
const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(Math.random() * arr.length)] as T;

// --- musikalisches Material -------------------------------------------------

interface Chord {
  /** Vier von Hand gesetzte Stimmen (MIDI), enge Stimmführung in den Oberstimmen. */
  readonly notes: readonly [number, number, number, number];
  /** Erlaubte Folgeakkorde (Indizes). */
  readonly next: readonly number[];
}

/** A-Phrygisch: A B♭ C D E F G. */
const CHORDS: readonly Chord[] = [
  { notes: [45, 52, 57, 60], next: [1, 2, 3, 6] }, // 0  Am
  { notes: [46, 53, 57, 62], next: [0, 2, 4] }, //    1  B♭maj7
  { notes: [45, 53, 57, 62], next: [0, 1, 5, 6] }, // 2  Dm/A
  { notes: [41, 52, 57, 60], next: [0, 2, 7] }, //    3  Fmaj7
  { notes: [43, 50, 58, 62], next: [0, 1, 5] }, //    4  Gm
  { notes: [40, 55, 58, 62], next: [0, 3, 6] }, //    5  Em7♭5
  { notes: [45, 52, 55, 62], next: [0, 3, 4] }, //    6  Am11 (ohne Terz)
  { notes: [43, 52, 55, 60], next: [0, 3, 4] }, //    7  C/G
];

/** Zielintervall, in das bei maximaler Resonanz alles einrastet: A + E♭. */
const COLLAPSE_NOTES: readonly [number, number, number, number] = [45, 51, 57, 63];

/** Dunkle Pentatonik (In-Skala auf A) für das ferne Motiv. */
const MOTIF_SCALE: readonly number[] = [64, 65, 69, 70, 74, 76, 77, 81];

/** Unterton-Cluster: Tritonus (E♭) und kleine Sekunde (B♭), bewusst daneben gestimmt. */
const CLUSTER: readonly { midi: number; cents: number; tritone: boolean; level: number }[] = [
  { midi: 51, cents: 19, tritone: true, level: 0.5 },
  { midi: 51, cents: 31, tritone: true, level: 0.4 },
  { midi: 46, cents: -23, tritone: false, level: 0.45 },
  { midi: 58, cents: 14, tritone: false, level: 0.25 },
  { midi: 63, cents: -27, tritone: true, level: 0.22 },
];

// --- Pegel -------------------------------------------------------------------

// Der Kompressor hebt leise Signale um rund 9 dB an (automatisches Make-up); das gleicht dieser Pegel aus.
const MASTER_LEVEL = 0.42;
const PAD_VOICE_LEVEL = 0.06;
/** Grundverstimmung der beiden Oszillatoren je Pad-Stimme (Cent). */
const PAD_BASE_CENTS: readonly number[] = [-7, 7];

const STEPS_PER_BAR = 16;

interface PadVoice {
  oscs: OscillatorNode[];
  gain: GainNode;
  midi: number;
}

interface ClusterVoice {
  osc: OscillatorNode;
  gain: GainNode;
  cents: number;
  tritone: boolean;
  level: number;
}

/** Alle dauerhaft bestehenden Knoten. Wird einmalig in build() angelegt. */
interface Graph {
  ctx: AudioContext;
  mute: GainNode;
  master: GainNode;
  musicBus: GainNode;
  sfxBus: GainNode;
  sfxWet: GainNode;
  reverbSend: GainNode;
  noise: AudioBuffer;
  // Score
  pad: PadVoice[];
  padFilter: BiquadFilterNode;
  sub: OscillatorNode;
  droneGain: GainNode;
  droneFilter: BiquadFilterNode;
  airGain: GainNode;
  motifBus: GainNode;
  delay: DelayNode;
  kickBus: AudioNode;
  hatBus: AudioNode;
  bassBus: AudioNode;
  // Unterton
  cluster: ClusterVoice[];
  underGain: GainNode;
  whisperGain: GainNode;
}

export class AudioEngine {
  private g: Graph | null = null;
  private failed = false;
  private muted = false;
  /** Stumm, weil das Fenster im Hintergrund liegt (unabhängig vom Schalter des Spielers). */
  private bgMuted = false;
  private masterVol = 1;
  private musicVol = 1;
  private sfxVol = 1;

  // Spannungszustand (Zielwerte und geglättete Werte für den Scheduler).
  private heat = 0;
  private resonance = 0;
  private heatS = 0;
  private resS = 0;
  private collapsed = false;

  // Scheduler.
  private timer: ReturnType<typeof setInterval> | null = null;
  private suspendTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTick = 0;
  private nextStep = 0;
  private step = 0;
  private nextChord = 0;
  private nextMotif = 0;
  private nextDrift = 0;
  private chordIdx = 0;
  private rootMidi = 33;
  private lastClick = -1;

  /** Muss aus einer Nutzergeste heraus aufgerufen werden. Mehrfachaufrufe sind harmlos. */
  start(): void {
    if (this.g) {
      if (this.g.ctx.state === 'suspended' && !this.silent) void this.g.ctx.resume().catch(() => undefined);
      return;
    }
    if (this.failed || typeof window === 'undefined') return;
    try {
      const Ctor =
        window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) {
        this.failed = true;
        return;
      }
      const ctx = new Ctor();
      this.g = this.build(ctx);
      const now = ctx.currentTime;
      this.lastTick = now;
      this.nextStep = now + 0.1;
      this.nextChord = now + rnd(14, 22);
      this.nextMotif = now + rnd(7, 14);
      this.nextDrift = now + 2;
      this.applyTension(0.5);
      this.timer = setInterval(this.tick, 50);
      if (ctx.state === 'suspended' && !this.silent) void ctx.resume().catch(() => undefined);
    } catch {
      // Kein Audio verfügbar: still bleiben, nicht erneut versuchen.
      this.failed = true;
      this.g = null;
    }
  }

  /** heat und resonance jeweils 0..1. */
  setTension(heat: number, resonance: number): void {
    this.heat = clamp01(heat);
    this.resonance = clamp01(resonance);
    this.applyTension(2.2);
  }

  setMuted(m: boolean): void {
    this.muted = m;
    this.applyMute();
  }

  /** Stumm, solange das Fenster im Hintergrund liegt. Wirkt zusätzlich zu setMuted und ändert es nicht. */
  setBackgroundMuted(m: boolean): void {
    if (this.bgMuted === m) return;
    this.bgMuted = m;
    this.applyMute();
  }

  /** Ist gerade nichts zu hören (Schalter des Spielers oder Fenster im Hintergrund)? */
  private get silent(): boolean {
    return this.muted || this.bgMuted;
  }

  private applyMute(): void {
    const m = this.silent;
    const g = this.g;
    if (!g) return;
    if (this.suspendTimer !== null) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
    try {
      if (m) {
        g.mute.gain.setTargetAtTime(0, g.ctx.currentTime, 0.04);
        // Nach dem Ausblenden den Kontext anhalten, damit stumm keine CPU verbraucht wird.
        this.suspendTimer = setTimeout(() => {
          this.suspendTimer = null;
          if (this.silent && this.g) void this.g.ctx.suspend().catch(() => undefined);
        }, 500);
      } else {
        if (g.ctx.state === 'suspended') void g.ctx.resume().catch(() => undefined);
        g.mute.gain.setTargetAtTime(1, g.ctx.currentTime, 0.08);
      }
    } catch {
      /* ignorieren */
    }
  }

  /**
   * Lautstärke von Musik und Effekten getrennt, jeweils 0..1 (Verstärkung der beiden Busse). Das dritte
   * Argument ist die Gesamtlautstärke hinter beiden; fehlt es, bleibt sie, wie sie ist.
   */
  setVolume(music: number, sfx: number, master?: number): void {
    this.musicVol = clamp01(music);
    this.sfxVol = clamp01(sfx);
    if (master !== undefined) this.masterVol = clamp01(master);
    const g = this.g;
    if (!g) return;
    const t = g.ctx.currentTime;
    // Kurze Zeitkonstante: Der Regler soll sofort zu hören sein, aber nicht knacken.
    g.musicBus.gain.setTargetAtTime(this.musicVol, t, 0.04);
    g.sfxBus.gain.setTargetAtTime(this.sfxVol, t, 0.04);
    g.master.gain.setTargetAtTime(MASTER_LEVEL * this.masterVol, t, 0.04);
  }

  /** Gesamtlautstärke 0..1, hinter Musik und Effekten. */
  setMasterVolume(master: number): void {
    this.setVolume(this.musicVol, this.sfxVol, master);
  }

  /** Die eingestellten Verstärkungen (0..1) und ob gerade etwas zu hören wäre. */
  get levels(): { master: number; music: number; sfx: number; silent: boolean } {
    return { master: this.masterVol, music: this.musicVol, sfx: this.sfxVol, silent: this.silent };
  }

  /** Optional: alles abbauen (z. B. beim Beenden der Anwendung). */
  dispose(): void {
    if (this.timer !== null) clearInterval(this.timer);
    if (this.suspendTimer !== null) clearTimeout(this.suspendTimer);
    this.timer = null;
    this.suspendTimer = null;
    const g = this.g;
    this.g = null;
    if (g) void g.ctx.close().catch(() => undefined);
  }

  blip(kind: Blip): void {
    const g = this.g;
    if (!g || this.silent || g.ctx.state !== 'running') return;
    try {
      const t = g.ctx.currentTime + 0.005;
      switch (kind) {
        case 'click':
          this.sfxClick(g, t);
          break;
        case 'ok':
          this.sfxOk(g, t);
          break;
        case 'fail':
          this.sfxFail(g, t);
          break;
        case 'alarm':
          this.sfxAlarm(g, t);
          break;
        case 'weird':
          this.sfxWeird(g, t);
          break;
      }
    } catch {
      /* Ein fehlgeschlagener Effekt darf das Spiel nie stören. */
    }
  }

  // =========================================================================
  // Aufbau des Graphen
  // =========================================================================

  private build(ctx: AudioContext): Graph {
    const sr = ctx.sampleRate;

    // --- Master: Bus -> Kompressor -> Soft-Clip -> Pegel -> Mute -> Ausgang ---
    const mute = ctx.createGain();
    mute.gain.value = this.silent ? 0 : 1;
    mute.connect(ctx.destination);
    const master = ctx.createGain();
    master.gain.value = MASTER_LEVEL * this.masterVol;
    master.connect(mute);
    const clip = ctx.createWaveShaper();
    clip.curve = makeSoftClipCurve();
    clip.oversample = '2x';
    clip.connect(master);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = 0.006;
    comp.release.value = 0.3;
    comp.connect(clip);

    const musicBus = ctx.createGain();
    musicBus.gain.value = this.musicVol;
    musicBus.connect(comp);
    const sfxBus = ctx.createGain();
    sfxBus.gain.value = this.sfxVol;
    sfxBus.connect(comp);

    // --- Hall: Faltung mit erzeugter Rauschfahne ---
    const reverb = ctx.createConvolver();
    reverb.buffer = makeImpulse(ctx, 3.4);
    const reverbReturn = ctx.createGain();
    reverbReturn.gain.value = 0.55;
    reverb.connect(reverbReturn).connect(musicBus);
    const reverbSend = ctx.createGain();
    reverbSend.gain.value = 1;
    reverbSend.connect(reverb);
    // Effekte bekommen einen eigenen, vom Musikregler unabhängigen Hallweg.
    const sfxReverb = ctx.createConvolver();
    sfxReverb.buffer = reverb.buffer;
    const sfxWet = ctx.createGain();
    sfxWet.gain.value = 0.5;
    sfxWet.connect(sfxReverb).connect(sfxBus);

    // --- gemeinsames Rauschen ---
    const noise = ctx.createBuffer(1, Math.floor(sr * 2.3), sr);
    const nd = noise.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

    /** Dauerhafter LFO auf einen Parameter. */
    const lfo = (freq: number, depth: number, target: AudioParam): void => {
      const o = ctx.createOscillator();
      o.frequency.value = freq;
      const d = ctx.createGain();
      d.gain.value = depth;
      o.connect(d).connect(target);
      o.start();
    };
    const loopNoise = (offset: number): AudioBufferSourceNode => {
      const s = ctx.createBufferSource();
      s.buffer = noise;
      s.loop = true;
      s.start(0, offset);
      return s;
    };

    // --- Pad: vier Stimmen, je zwei verstimmte Sägezähne, gemeinsamer Tiefpass ---
    const padFilter = ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    padFilter.frequency.value = 480;
    padFilter.Q.value = 0.9;
    // Zwei LFOs mit inkommensurablen Raten: die Filterbewegung wiederholt sich nie hörbar.
    lfo(0.043, 110, padFilter.frequency);
    lfo(0.0713, 70, padFilter.frequency);
    const padGain = ctx.createGain();
    padGain.gain.value = 0.36;
    padFilter.connect(padGain);
    padGain.connect(musicBus);
    const padSend = ctx.createGain();
    padSend.gain.value = 0.5;
    padGain.connect(padSend).connect(reverbSend);

    const first = CHORDS[0] as Chord;
    const pans = [0, -0.45, 0.4, -0.15];
    const pad: PadVoice[] = first.notes.map((midi, i) => {
      const gain = ctx.createGain();
      gain.gain.value = 0;
      // Sanft einblenden, gestaffelt.
      gain.gain.setTargetAtTime(PAD_VOICE_LEVEL, ctx.currentTime + 0.3 + i * 1.4, 2.5);
      const pan = ctx.createStereoPanner();
      pan.pan.value = pans[i] ?? 0;
      gain.connect(pan).connect(padFilter);
      // Langsames, je Stimme anderes Atmen der Lautstärke.
      lfo(0.021 + i * 0.0137, PAD_VOICE_LEVEL * 0.3, gain.gain);
      const oscs = PAD_BASE_CENTS.map((cents) => {
        const o = ctx.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = mtof(midi);
        o.detune.value = cents;
        o.connect(gain);
        o.start();
        return o;
      });
      return { oscs, gain, midi };
    });

    // --- Subbass (folgt dem Akkordgrundton) ---
    const sub = ctx.createOscillator();
    sub.type = 'sine';
    sub.frequency.value = mtof(first.notes[0] - 12);
    const subGain = ctx.createGain();
    subGain.gain.value = 0;
    subGain.gain.setTargetAtTime(0.13, ctx.currentTime + 0.5, 3);
    sub.connect(subGain).connect(musicBus);
    sub.start();

    // --- Stadt-Drone: zwei verstimmte Sägezähne auf A1 durch engen Tiefpass ---
    const droneFilter = ctx.createBiquadFilter();
    droneFilter.type = 'lowpass';
    droneFilter.frequency.value = 150;
    droneFilter.Q.value = 3;
    lfo(0.057, 35, droneFilter.frequency);
    const droneGain = ctx.createGain();
    droneGain.gain.value = 0.045;
    droneFilter.connect(droneGain).connect(musicBus);
    for (const f of [55, 55.37]) {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = f;
      o.connect(droneFilter);
      o.start();
    }

    // --- Regen/Netzrauschen ---
    const airBand = ctx.createBiquadFilter();
    airBand.type = 'bandpass';
    airBand.frequency.value = 2400;
    airBand.Q.value = 0.6;
    lfo(0.033, 500, airBand.frequency);
    const airGain = ctx.createGain();
    airGain.gain.value = 0.008;
    loopNoise(0).connect(airBand).connect(airGain).connect(musicBus);

    // --- Motiv: trockener Anteil + Feedback-Delay + Hall ---
    const motifBus = ctx.createGain();
    motifBus.gain.value = 1;
    const motifDry = ctx.createGain();
    motifDry.gain.value = 0.45;
    motifBus.connect(motifDry).connect(musicBus);
    const delay = ctx.createDelay(1.5);
    delay.delayTime.value = 0.47;
    const feedback = ctx.createGain();
    feedback.gain.value = 0.52;
    const fbTone = ctx.createBiquadFilter();
    fbTone.type = 'lowpass';
    fbTone.frequency.value = 1700;
    motifBus.connect(delay);
    delay.connect(fbTone).connect(feedback).connect(delay);
    const delayOut = ctx.createGain();
    delayOut.gain.value = 0.5;
    delay.connect(delayOut);
    delayOut.connect(musicBus);
    delayOut.connect(reverbSend);
    motifBus.connect(reverbSend);

    // --- Puls: gemeinsame Filterbusse, die Einzelschläge sind kurzlebig ---
    const pulseBus = ctx.createGain();
    pulseBus.gain.value = 1;
    pulseBus.connect(musicBus);
    const pulseSend = ctx.createGain();
    pulseSend.gain.value = 0.1;
    pulseBus.connect(pulseSend).connect(reverbSend);
    const kickBus = ctx.createBiquadFilter();
    kickBus.type = 'lowpass';
    kickBus.frequency.value = 210;
    kickBus.connect(pulseBus);
    const hatBus = ctx.createBiquadFilter();
    hatBus.type = 'highpass';
    hatBus.frequency.value = 6800;
    hatBus.connect(pulseBus);
    const bassBus = ctx.createBiquadFilter();
    bassBus.type = 'lowpass';
    bassBus.frequency.value = 360;
    bassBus.Q.value = 2;
    bassBus.connect(pulseBus);

    // --- Der Unterton: Cluster ---
    const underGain = ctx.createGain();
    underGain.gain.value = 0;
    underGain.connect(musicBus);
    const underSend = ctx.createGain();
    underSend.gain.value = 0.6;
    underGain.connect(underSend).connect(reverbSend);
    const cluster: ClusterVoice[] = CLUSTER.map((c, i) => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = mtof(c.midi);
      osc.detune.value = c.cents;
      // Langsames Tremolo, je Stimme andere Rate: zusammen mit der Verstimmung entsteht Schwebung.
      // Eigener Knoten vor dem Pegel, damit eine ausgeblendete Stimme wirklich schweigt.
      const trem = ctx.createGain();
      trem.gain.value = 1;
      lfo(0.09 + i * 0.047, 0.55, trem.gain);
      const gain = ctx.createGain();
      gain.gain.value = c.level;
      const pan = ctx.createStereoPanner();
      pan.pan.value = (i % 2 === 0 ? -1 : 1) * (0.25 + i * 0.12);
      osc.connect(trem).connect(gain).connect(pan).connect(underGain);
      osc.start();
      return { osc, gain, cents: c.cents, tritone: c.tritone, level: c.level };
    });

    // --- Der Unterton: Flüstern (zwei wandernde Formanten über Rauschen) ---
    const whisperGain = ctx.createGain();
    whisperGain.gain.value = 0;
    whisperGain.connect(musicBus);
    const whisperSend = ctx.createGain();
    whisperSend.gain.value = 0.7;
    whisperGain.connect(whisperSend).connect(reverbSend);
    const whisperAmp = ctx.createGain();
    whisperAmp.gain.value = 0.5;
    // Unregelmäßige "Silben": zwei überlagerte Amplituden-LFOs.
    lfo(0.37, 0.3, whisperAmp.gain);
    lfo(1.93, 0.2, whisperAmp.gain);
    whisperAmp.connect(whisperGain);
    const whisperSrc = loopNoise(1.1);
    const formants: readonly [number, number, number, number][] = [
      [750, 320, 0.13, 1],
      [2500, 900, 0.21, 0.7],
    ];
    for (const [freq, depth, rate, level] of formants) {
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = freq;
      bp.Q.value = 7;
      lfo(rate, depth, bp.frequency);
      const fg = ctx.createGain();
      fg.gain.value = level;
      whisperSrc.connect(bp).connect(fg).connect(whisperAmp);
    }

    return {
      ctx,
      mute,
      master,
      musicBus,
      sfxBus,
      sfxWet,
      reverbSend,
      noise,
      pad,
      padFilter,
      sub,
      droneGain,
      droneFilter,
      airGain,
      motifBus,
      delay,
      kickBus,
      hatBus,
      bassBus,
      cluster,
      underGain,
      whisperGain,
    };
  }

  // =========================================================================
  // Spannung -> Parameter
  // =========================================================================

  /** Anteil 0..1: Verstimmung und Taktverlust (ab Resonanz 0.6). */
  private static wrongness(res: number): number {
    return smoothstep(0.6, 0.9, res);
  }

  /** Anteil 0..1: Einrasten in das eine Intervall (nahe Resonanz 1.0). */
  private static sync(res: number): number {
    return smoothstep(0.84, 0.98, res);
  }

  private applyTension(tc: number): void {
    const g = this.g;
    if (!g) return;
    try {
      const t = g.ctx.currentTime;
      const heat = this.heat;
      const res = this.resonance;
      const sync = AudioEngine.sync(res);

      // Hitze: Filter öffnen sich, die Stadt wird präsenter.
      g.padFilter.frequency.setTargetAtTime(440 + heat * 850, t, tc);
      g.droneFilter.frequency.setTargetAtTime(140 + heat * 120, t, tc);
      g.droneGain.gain.setTargetAtTime(0.04 + heat * 0.035, t, tc);
      g.airGain.gain.setTargetAtTime(0.007 + heat * 0.006, t, tc);

      // Resonanz: der Unterton kriecht herein – leise, nicht laut.
      g.underGain.gain.setTargetAtTime(Math.pow(res, 1.8) * 0.085, t, tc * 1.3);
      g.whisperGain.gain.setTargetAtTime(smoothstep(0.12, 0.85, res) * 0.05 * (1 - sync * 0.5), t, tc * 1.3);
      for (const c of g.cluster) {
        // Beim Einrasten stimmt sich der Tritonus rein, die Sekunden verschwinden.
        c.osc.detune.setTargetAtTime(c.cents * (1 - sync), t, tc * 1.5);
        c.gain.gain.setTargetAtTime(c.level * (c.tritone ? 1 : 1 - sync), t, tc * 1.5);
      }

      // Einrasten mit Hysterese, damit es an der Schwelle nicht flattert.
      if (!this.collapsed && res > 0.9) {
        this.collapsed = true;
        this.applyChord(t + 0.05);
      } else if (this.collapsed && res < 0.82) {
        this.collapsed = false;
        this.applyChord(t + 0.05);
        this.nextChord = t + rnd(16, 30);
      }
    } catch {
      /* ignorieren */
    }
  }

  // =========================================================================
  // Scheduler
  // =========================================================================

  private readonly tick = (): void => {
    const g = this.g;
    if (!g || g.ctx.state !== 'running') return;
    try {
      const now = g.ctx.currentTime;
      const dt = Math.max(0, Math.min(2, now - this.lastTick));
      this.lastTick = now;
      const k = 1 - Math.exp(-dt / 2);
      this.heatS += (this.heat - this.heatS) * k;
      this.resS += (this.resonance - this.resS) * k;

      // Im Hintergrund drosseln Browser Timer auf ~1 s: dann weiter vorausplanen.
      const hidden = typeof document !== 'undefined' && document.hidden;
      const horizon = now + (hidden ? 1.6 : 0.3);

      // Puls. Nach einer Pause (Tab-Wechsel, Suspend) nicht nachholen, sondern neu ansetzen.
      if (this.nextStep < now + 0.02) this.nextStep = now + 0.06;
      const stepDur = 60 / (82 + 8 * this.heatS) / 4;
      while (this.nextStep < horizon) {
        this.scheduleStep(g, this.nextStep, this.step, stepDur);
        this.nextStep += stepDur;
        this.step = (this.step + 1) % STEPS_PER_BAR;
      }

      if (now >= this.nextChord) {
        this.nextChord = now + rnd(16, 30);
        if (!this.collapsed) {
          const cur = CHORDS[this.chordIdx] as Chord;
          this.chordIdx = pick(cur.next);
          this.applyChord(now + 0.1);
        }
      }
      if (now >= this.nextMotif) {
        this.nextMotif = now + rnd(14, 38);
        this.playMotif(g, now + 0.1);
      }
      if (now >= this.nextDrift) {
        this.nextDrift = now + rnd(3, 6);
        this.applyDrift(g, now);
      }
    } catch {
      /* Der Scheduler darf nie sterben. */
    }
  };

  /** Akkordwechsel mit Stimmführung: Stimmen bewegen sich gestaffelt, jede atmet kurz ab. */
  private applyChord(time: number): void {
    const g = this.g;
    if (!g) return;
    const target = this.collapsed ? COLLAPSE_NOTES : (CHORDS[this.chordIdx] as Chord).notes;
    let offset = 0;
    g.pad.forEach((v, i) => {
      const midi = target[i] ?? v.midi;
      const t0 = time + offset;
      v.gain.gain.cancelScheduledValues(time);
      for (const o of v.oscs) o.frequency.cancelScheduledValues(time);
      if (this.collapsed) {
        // Kein Atmen: alles gleitet gemeinsam und langsam in das eine Intervall.
        for (const o of v.oscs) o.frequency.setTargetAtTime(mtof(midi), time, 3);
        v.gain.gain.setTargetAtTime(PAD_VOICE_LEVEL, time, 2);
      } else if (midi !== v.midi) {
        v.gain.gain.setTargetAtTime(PAD_VOICE_LEVEL * 0.22, t0, 0.55);
        for (const o of v.oscs) o.frequency.setTargetAtTime(mtof(midi), t0 + 1.1, 0.22);
        v.gain.gain.setTargetAtTime(PAD_VOICE_LEVEL, t0 + 1.9, 1.1);
        offset += rnd(0.7, 1.9);
      } else {
        v.gain.gain.setTargetAtTime(PAD_VOICE_LEVEL, time, 1);
      }
      v.midi = midi;
    });
    this.rootMidi = (target[0] ?? 45) - 12;
    g.sub.frequency.cancelScheduledValues(time);
    g.sub.frequency.setTargetAtTime(mtof(this.rootMidi), time + (this.collapsed ? 0 : 1.2), this.collapsed ? 3 : 0.6);
  }

  /** Langsames Wandern der Verstimmung. Ohne Resonanz bleibt nur die feste Grundschwebung. */
  private applyDrift(g: Graph, now: number): void {
    const wrong = AudioEngine.wrongness(this.resS);
    const sync = AudioEngine.sync(this.resS);
    const spread = 55 * wrong * (1 - sync);
    for (const v of g.pad) {
      v.oscs.forEach((o, i) => {
        const base = (PAD_BASE_CENTS[i] ?? 0) * (1 - 0.7 * sync);
        o.detune.setTargetAtTime(base + rnd(-spread, spread), now, 2.5);
      });
    }
    g.sub.detune.setTargetAtTime(rnd(-spread, spread) * 0.5, now, 3);
    // Leichtes Leiern des Delays: die Echos des Motivs verziehen sich in der Tonhöhe.
    g.delay.delayTime.setTargetAtTime(0.47 + rnd(-0.035, 0.035) * wrong * (1 - sync), now, 2);
  }

  // --- Puls -----------------------------------------------------------------

  private scheduleStep(g: Graph, time: number, step: number, stepDur: number): void {
    const heat = this.heatS;
    const wrong = AudioEngine.wrongness(this.resS);
    const level = smoothstep(0.38, 0.72, heat) * (1 - AudioEngine.sync(this.resS));
    if (level < 0.02) return;
    const urgency = smoothstep(0.68, 0.98, heat);
    const now = g.ctx.currentTime;
    // Taktverlust: Schläge fallen aus und rutschen aus dem Raster.
    const lost = (): boolean => Math.random() < 0.06 + wrong * 0.5;
    const at = (): number => Math.max(now + 0.005, time + rnd(-0.5, 0.5) * stepDur * 1.3 * wrong);

    // Kick: 1 und 3, bei Dringlichkeit auf jedem Schlag, dazu gelegentliche Synkopen.
    const onBeat = step % 4 === 0;
    const kickMain = step % 8 === 0 || (onBeat && urgency > 0.45);
    const kickSync = (step === 10 || step === 7) && heat > 0.55 && Math.random() < 0.2 + urgency * 0.35;
    if ((kickMain || kickSync) && !(wrong > 0.05 && lost())) {
      this.kick(g, at(), level * (kickMain ? 0.5 : 0.3) * (step === 0 ? 1 : 0.85));
    }

    // Hi-Hat-Ticks: erst Offbeats, dann Achtel, nahe 1 Sechzehntel.
    const hatOn = step % 4 === 2 || (step % 2 === 0 && urgency > 0.25) || urgency > 0.7;
    if (hatOn && !lost()) {
      const accent = step % 4 === 2 ? 1 : step % 2 === 0 ? 0.7 : 0.45;
      const open = step % 8 === 6 && Math.random() < 0.25;
      this.hat(g, at(), level * 0.09 * accent * rnd(0.8, 1.1), open ? 0.07 : 0.022);
    }

    // Bass-Achtel treiben erst bei hoher Hitze.
    if (urgency > 0.15 && step % 2 === 0 && !lost()) {
      this.bassPluck(g, at(), level * urgency * 0.11 * (onBeat ? 1 : 0.7));
    }
  }

  private kick(g: Graph, t: number, vol: number): void {
    const ctx = g.ctx;
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(115, t);
    o.frequency.exponentialRampToValueAtTime(43, t + 0.09);
    const a = ctx.createGain();
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(vol, t + 0.004);
    a.gain.setTargetAtTime(0, t + 0.02, 0.07);
    o.connect(a).connect(g.kickBus);
    o.start(t);
    finish(o, t + 0.5, a);
  }

  private hat(g: Graph, t: number, vol: number, decay: number): void {
    const ctx = g.ctx;
    const s = ctx.createBufferSource();
    s.buffer = g.noise;
    const a = ctx.createGain();
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(vol, t + 0.002);
    a.gain.setTargetAtTime(0, t + 0.004, decay);
    s.connect(a).connect(g.hatBus);
    s.start(t, rnd(0, 1.5));
    finish(s, t + 0.01 + decay * 7, a);
  }

  private bassPluck(g: Graph, t: number, vol: number): void {
    const ctx = g.ctx;
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(mtof(this.rootMidi + 12), t);
    const a = ctx.createGain();
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(vol, t + 0.006);
    a.gain.setTargetAtTime(0, t + 0.02, 0.055);
    o.connect(a).connect(g.bassBus);
    o.start(t);
    finish(o, t + 0.42, a);
  }

  // --- Motiv ----------------------------------------------------------------

  /** Kurzes pentatonisches Fragment, weit weg: leise, mit langer Echofahne. */
  private playMotif(g: Graph, time: number): void {
    const ctx = g.ctx;
    const wrong = AudioEngine.wrongness(this.resS);
    // Eingerastet bleibt nur das eine Intervall übrig.
    const scale: readonly number[] = this.collapsed ? [69, 75, 81] : MOTIF_SCALE;
    let idx = Math.floor(rnd(1, scale.length - 1));
    const count = this.collapsed ? 2 : 3 + Math.floor(Math.random() * 3);
    let t = time;
    const pan = ctx.createStereoPanner();
    pan.pan.value = rnd(-0.6, 0.6);
    pan.connect(g.motifBus);
    let last: OscillatorNode | null = null;
    for (let n = 0; n < count; n++) {
      const midi = scale[idx] ?? 69;
      const cents = rnd(-45, 45) * wrong;
      const vol = 0.05 * rnd(0.7, 1) * (n === 0 ? 1 : 0.85);
      const a = ctx.createGain();
      a.gain.setValueAtTime(0, t);
      a.gain.linearRampToValueAtTime(vol, t + 0.03);
      a.gain.setTargetAtTime(0, t + 0.05, 0.55);
      a.connect(pan);
      const end = t + 4;
      // Grundton plus leise Oktave für einen glasigen Klang.
      const partials: readonly [number, number][] = [
        [1, 1],
        [2, 0.18],
      ];
      for (const [mult, lvl] of partials) {
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.setValueAtTime(mtof(midi) * mult, t);
        o.detune.setValueAtTime(cents, t);
        const pg = ctx.createGain();
        pg.gain.value = lvl;
        o.connect(pg).connect(a);
        o.start(t);
        finish(o, end, pg, ...(mult === 2 ? [a] : []));
        last = o;
      }
      // Zufallsweg durch die Skala; verstimmt wird der Rhythmus unregelmäßiger.
      idx = Math.max(0, Math.min(scale.length - 1, idx + pick([-2, -1, -1, 1, 1, 2])));
      t += pick([0.47, 0.705, 0.94, 1.41]) * (1 + rnd(-0.3, 0.3) * wrong);
    }
    // Der gemeinsame Panner wird mit der letzten Note freigegeben.
    if (last) last.addEventListener('ended', () => pan.disconnect());
    else pan.disconnect();
  }

  // =========================================================================
  // Effekte
  // =========================================================================

  /** Trockener, taktiler Tick. Feuert bei jedem Knopfdruck: leise und leicht variiert. */
  private sfxClick(g: Graph, t: number): void {
    if (t - this.lastClick < 0.03) return;
    this.lastClick = t;
    const ctx = g.ctx;
    const v = rnd(0.96, 1.04);
    // Körper: sehr kurzer, fallender Sinus.
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(1250 * v, t);
    o.frequency.exponentialRampToValueAtTime(620 * v, t + 0.03);
    const a = ctx.createGain();
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(0.045, t + 0.002);
    a.gain.setTargetAtTime(0, t + 0.004, 0.009);
    o.connect(a).connect(g.sfxBus);
    o.start(t);
    finish(o, t + 0.09, a);
    // Anschlag: ein Hauch bandbegrenztes Rauschen.
    const s = ctx.createBufferSource();
    s.buffer = g.noise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3200 * v;
    bp.Q.value = 1.2;
    const na = ctx.createGain();
    na.gain.setValueAtTime(0, t);
    na.gain.linearRampToValueAtTime(0.035, t + 0.001);
    na.gain.setTargetAtTime(0, t + 0.002, 0.004);
    s.connect(bp).connect(na).connect(g.sfxBus);
    s.start(t, rnd(0, 2));
    finish(s, t + 0.05, bp, na);
  }

  /** Zwei Töne aufwärts (Quarte E5 -> A5) mit etwas Schimmer und Hall. */
  private sfxOk(g: Graph, t: number): void {
    const ctx = g.ctx;
    const notes: readonly [number, number, number][] = [
      [76, 0, 0.16],
      [81, 0.1, 0.32],
    ];
    for (const [midi, at, decay] of notes) {
      const t0 = t + at;
      const f = mtof(midi);
      const a = ctx.createGain();
      a.gain.setValueAtTime(0, t0);
      a.gain.linearRampToValueAtTime(0.1, t0 + 0.008);
      a.gain.setTargetAtTime(0, t0 + 0.02, decay / 3);
      a.connect(g.sfxBus);
      a.connect(g.sfxWet);
      const end = t0 + decay * 2.6;
      // Dreieck als Körper, darüber leicht verstimmte Obertöne als Schimmer.
      const parts: readonly [OscillatorType, number, number][] = [
        ['triangle', 1, 1],
        ['sine', 2.005, 0.22],
        ['sine', 3.01, 0.1],
        ['sine', 4.02, 0.05],
      ];
      parts.forEach(([type, mult, lvl], i) => {
        const o = ctx.createOscillator();
        o.type = type;
        o.frequency.setValueAtTime(f * mult, t0);
        const pg = ctx.createGain();
        pg.gain.value = lvl;
        o.connect(pg).connect(a);
        o.start(t0);
        finish(o, end, pg, ...(i === 0 ? [a] : []));
      });
    }
  }

  /** Tiefer, fallender Schlag. */
  private sfxFail(g: Graph, t: number): void {
    const ctx = g.ctx;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(140, t + 0.3);
    const a = ctx.createGain();
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(0.2, t + 0.006);
    a.gain.setTargetAtTime(0, t + 0.04, 0.1);
    lp.connect(a).connect(g.sfxBus);
    const end = t + 0.8;
    const parts: readonly [OscillatorType, number, number, number][] = [
      ['sine', 150, 46, 1],
      ['sawtooth', 112, 52, 0.3],
    ];
    parts.forEach(([type, from, to, lvl], i) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(from, t);
      o.frequency.exponentialRampToValueAtTime(to, t + 0.32);
      const pg = ctx.createGain();
      pg.gain.value = lvl;
      o.connect(pg).connect(lp);
      o.start(t);
      finish(o, end, pg, ...(i === 0 ? [lp, a] : []));
    });
    // Dumpfer Aufprall.
    const s = ctx.createBufferSource();
    s.buffer = g.noise;
    const nlp = ctx.createBiquadFilter();
    nlp.type = 'lowpass';
    nlp.frequency.value = 420;
    const na = ctx.createGain();
    na.gain.setValueAtTime(0, t);
    na.gain.linearRampToValueAtTime(0.16, t + 0.003);
    na.gain.setTargetAtTime(0, t + 0.006, 0.03);
    s.connect(nlp).connect(na).connect(g.sfxBus);
    s.start(t, rnd(0, 1.5));
    finish(s, t + 0.3, nlp, na);
  }

  /** Dreifacher Klaxon-Stoß: dringend, aber kurz. */
  private sfxAlarm(g: Graph, t: number): void {
    const ctx = g.ctx;
    const tone = ctx.createBiquadFilter();
    tone.type = 'bandpass';
    tone.frequency.value = 1150;
    tone.Q.value = 0.9;
    const a = ctx.createGain();
    a.gain.setValueAtTime(0, t);
    const gap = 0.19;
    const len = 0.12;
    for (let i = 0; i < 3; i++) {
      const t0 = t + i * gap;
      a.gain.setValueAtTime(0, t0);
      a.gain.linearRampToValueAtTime(0.16, t0 + 0.008);
      a.gain.setValueAtTime(0.16, t0 + len);
      a.gain.linearRampToValueAtTime(0, t0 + len + 0.03);
    }
    tone.connect(a);
    a.connect(g.sfxBus);
    const wet = ctx.createGain();
    wet.gain.value = 0.25;
    a.connect(wet).connect(g.sfxWet);
    const end = t + gap * 2 + len + 0.08;
    // Zwei Sägezähne im Tritonus, je Stoß leicht absackend.
    [466.16, 659.26].forEach((f, i) => {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      for (let p = 0; p < 3; p++) {
        const t0 = t + p * gap;
        o.frequency.setValueAtTime(f, t0);
        o.frequency.linearRampToValueAtTime(f * 0.95, t0 + len);
      }
      o.connect(tone);
      o.start(t);
      finish(o, end, ...(i === 0 ? [tone, a, wet] : []));
    });
  }

  /** Unheimlicher Ton wie rückwärts abgespielt: schwillt ~1,7 s an und reißt ab. */
  private sfxWeird(g: Graph, t: number): void {
    const ctx = g.ctx;
    const swell = 1.7;
    const cut = t + swell;
    const end = cut + 0.3;
    const a = ctx.createGain();
    a.gain.setValueAtTime(0.0008, t);
    a.gain.exponentialRampToValueAtTime(0.11, cut);
    a.gain.setTargetAtTime(0, cut, 0.035);
    a.connect(g.sfxBus);
    const wet = ctx.createGain();
    wet.gain.value = 0.9;
    a.connect(wet).connect(g.sfxWet);

    // Vibrato, das mit dem Anschwellen schneller und tiefer wird.
    const vib = ctx.createOscillator();
    vib.frequency.setValueAtTime(2.5, t);
    vib.frequency.linearRampToValueAtTime(9, cut);
    const vibDepth = ctx.createGain();
    vibDepth.gain.setValueAtTime(2, t);
    vibDepth.gain.linearRampToValueAtTime(22, cut);
    vib.connect(vibDepth);
    vib.start(t);
    finish(vib, end, vibDepth);

    // E♭ gegen ein zu tiefes E (kleine Sekunde) über einem Tritonus zum Grundton.
    const parts: readonly [number, number, number][] = [
      [311.13, 1.035, 1],
      [325.2, 0.975, 0.8],
      [156.6, 1.0, 0.6],
    ];
    parts.forEach(([f, bend, lvl], i) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(f, t);
      o.frequency.exponentialRampToValueAtTime(f * bend, cut);
      vibDepth.connect(o.detune);
      const pg = ctx.createGain();
      pg.gain.value = lvl;
      o.connect(pg).connect(a);
      o.start(t);
      finish(o, end, pg, ...(i === 0 ? [a, wet] : []));
    });

    // Aufsteigender Atem aus Rauschen.
    const s = ctx.createBufferSource();
    s.buffer = g.noise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 5;
    bp.frequency.setValueAtTime(500, t);
    bp.frequency.exponentialRampToValueAtTime(3800, cut);
    const na = ctx.createGain();
    na.gain.value = 0.5;
    s.connect(bp).connect(na).connect(a);
    s.start(t, 0);
    finish(s, end, bp, na);
  }
}

// ---------------------------------------------------------------------------
// Freie Hilfsfunktionen
// ---------------------------------------------------------------------------

/**
 * Stoppt eine kurzlebige Quelle zum angegebenen Zeitpunkt und trennt sie samt
 * ihrer privaten Kette danach vom Graphen, damit nichts liegen bleibt.
 */
function finish(src: AudioScheduledSourceNode, stopAt: number, ...chain: AudioNode[]): void {
  src.addEventListener('ended', () => {
    src.disconnect();
    for (const n of chain) n.disconnect();
  });
  src.stop(stopAt);
}

/** Stereo-Impulsantwort: exponentiell abklingendes, zum Ende hin dunkleres Rauschen. */
function makeImpulse(ctx: AudioContext, seconds: number): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * seconds);
  const buf = ctx.createBuffer(2, len, sr);
  const predelay = Math.floor(sr * 0.012);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = predelay; i < len; i++) {
      const x = (i - predelay) / (len - predelay);
      // Einpoliger Tiefpass, dessen Koeffizient mit der Zeit zunimmt: die Fahne wird dumpfer.
      const coef = 0.35 + 0.6 * x;
      lp = lp * coef + (Math.random() * 2 - 1) * (1 - coef);
      // -60 dB am Ende, dazu ein weiches Ausblenden gegen Abrisskanten.
      d[i] = lp * Math.pow(10, -3 * x) * (1 - x * x * x);
    }
  }
  return buf;
}

/** Kennlinie: bis 0.6 linear, darüber weich gegen ~0.9 gesättigt. */
function makeSoftClipCurve(): Float32Array<ArrayBuffer> {
  const n = 2049;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const ax = Math.abs(x);
    const y = ax <= 0.6 ? ax : 0.6 + 0.4 * Math.tanh((ax - 0.6) / 0.4);
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}
