import './ui/style.css';
import './ui/coop.css';
import './ui/campaign.css';
import { AudioEngine } from './engine/audio';
import { Camera } from './engine/camera';
import { attachMapInput } from './engine/input';
import { setFrameLimit, startLoop } from './engine/loop';
import { isTyping, MapKeys } from './engine/mapKeys';
import { applyCommand } from './game/commands';
import { bus, hqOf, logText, logVisible, protagonist, sectorById } from './game/core';
import { DIFFICULTY_BY_ID, FACTION_IDS, FACTIONS, RESONANCE_COLOR } from './game/data';
import { DEFAULT_MAP, isMapId, mapOf } from './game/maps';
import { dailyRun, finishRun, isUnlocked, loadProfile, sanitizeSetup, saveProfile, setupOf, unlock } from './game/legacy';
import { doctrineById, mandateById, rollConditions } from './game/modifiers';
import { createGame, tickDay } from './game/sim';
import type { Command, DirectiveId, FactionId, GameSetup, GameState, OpId } from './game/types';
import { getLang, setLang, t, sectorName } from './i18n';
import { Multiplayer } from './multiplayer';
import { hashState, unlockSteamAchievement } from './net';
import { MapRenderer, nodeScale, sectorRadius, type ViewState } from './render/mapRenderer';
import { gameWindow } from './desktopWindow';
import { createSaves, loadBlock, newRunId, saveBlock, slotLoadBlock, type PlayContext, type SaveFile, type SlotId } from './saves';
import { SoloSession, type Session } from './session';
import { actionOf, SettingsStore, volumeGain, type Settings } from './settings';
import { storage, STORAGE_KEYS } from './storage';
import { keyOf, useKeys } from './ui/keyLabels';
import { SystemMenu } from './ui/settingsUi';
import { Hud, sectorTip, type NewGameChoice, type UiState } from './ui/hud';
import { alliesOf, inAlliance } from './game/coop';
import { finishCoopRun } from './game/coopLegacy';
import { clampDraft, transferMax } from './ui/coopHud';
import { campaignAction, newCampaignUi, soloChapterSetup } from './campaignFlow';
import { chapterCleared, finishCampaignRun, isCampaign } from './game/campaignLegacy';
import type { ChapterDef } from './game/scenarioKit';

/** Einstellungen (Ton, Anzeige, Steuerung, Spielablauf) und die Speicherplätze der Solopartien. */
const settings = new SettingsStore(storage);
const saves = createSaves(storage);
useKeys(() => settings.value.controls.keys);

/**
 * Der laufende Stand (Platz „auto“, src/saves.ts). Was lokal daneben liegt – schon gewertet (recorded),
 * Kennung der Partie (run) – gehört bewusst nicht in den Spielstand: Der ist im Mehrspieler für alle gleich.
 */
function loadSave(): SaveFile | null {
  const file = saves.load('auto');
  // Eine Partie, die schon im Profil steht, wird auch aus einem älteren Stand heraus nicht noch einmal gewertet.
  if (file && saves.wasRecorded(file.run)) file.recorded = true;
  return file;
}

/** Ein frischer Startwert. Der einzige Zufall von außen; alles Weitere kommt aus dem Spielstand. */
function newSeed(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return (buf[0] & 0x7fffffff) || 1;
}

document.documentElement.lang = getLang();

let profile = loadProfile();

/** Zuletzt gewählter Aufbau; was nicht (mehr) erworben ist, fällt auf die Vorgabe zurück. */
function loadChoice(): NewGameChoice {
  const choice: NewGameChoice = { corp: 'dyna', difficulty: 'normal', doctrine: 'board', mandates: [], map: DEFAULT_MAP, shuffleHq: false };
  // Ohne Speicher bleibt es bei der Vorgabe.
  const raw = storage.getObject(STORAGE_KEYS.setup) as Partial<NewGameChoice> | null;
  if (raw) {
    if (FACTION_IDS.includes(raw.corp as FactionId)) choice.corp = raw.corp as FactionId;
    if (typeof raw.difficulty === 'string' && Object.hasOwn(DIFFICULTY_BY_ID, raw.difficulty)) choice.difficulty = raw.difficulty;
    const clean = sanitizeSetup({ doctrine: raw.doctrine as never, mandates: raw.mandates as never }, profile);
    choice.doctrine = clean.doctrine;
    choice.mandates = clean.mandates;
    if (isMapId(raw.map)) choice.map = raw.map;
    choice.shuffleHq = raw.shuffleHq === true;
  }
  return choice;
}

function saveChoice(): void {
  // Ohne Speicher gilt die Wahl nur für dieses Spiel.
  storage.setJson(STORAGE_KEYS.setup, ui.setup);
}

const saved = loadSave();
const demo = new URLSearchParams(location.search).has('demo');
const firstChoice = loadChoice();

/** Die Solopartie, die hinter dem Titelbild liegt: der gespeicherte Stand oder eine frische Welt. */
function soloSession(file: SaveFile | null, difficulty: NewGameChoice['difficulty']): SoloSession {
  return file ? new SoloSession(file.state, protagonist(file.state)) : new SoloSession(createGame(newSeed(), difficulty), 'dyna');
}

/**
 * Die laufende Sitzung. Sie allein weiß, welcher Konzern lokal gespielt wird, wie Kommandos in den
 * Spielstand gelangen und wann Tage vergehen. Im Einzelspiel eine SoloSession, im Mehrspieler eine
 * NetSession (netSession.ts); beide werden über openSession() eingesetzt.
 */
let session: Session = soloSession(saved, firstChoice.difficulty);
/** Wurde die laufende Partie schon ins Profil geschrieben? */
let recorded = saved?.recorded ?? false;
/** Kennung der laufenden Solopartie; sie wandert in jeden ihrer Stände. */
let runId = saved?.run ?? newRunId();
/** Ist seit dem letzten Speichern von Hand (oder Laden) etwas geschehen, das beim Laden verloren ginge? */
let unsaved = false;
/** Spieltag der letzten automatischen Sicherung. */
let lastAutosave = saved?.state.day ?? 0;

/**
 * Der einzige Zugang zum Spielstand. Nach einem Abgleich im Netz ist session.state ein neues Objekt:
 * Niemand hier hält den Spielstand, Agenten oder Sektoren über einen Aufruf hinaus fest.
 */
const S = (): GameState => session.state;
const me = (): FactionId => session.localCorp;

const ui: UiState = {
  localCorp: session.localCorp,
  selectedAgent: null,
  selectedSector: null,
  speed: session.speed,
  paused: session.paused,
  ownsClock: session.ownsClock,
  modal: demo ? null : 'intro',
  muted: settings.value.audio.muted,
  hasSave: !!saved && !saved.state.result,
  setup: firstChoice,
  profile,
  finish: null,
  mp: null,
  net: null,
  invite: null,
  transfer: null,
  campaign: newCampaignUi(profile),
};
const view: ViewState = { localCorp: session.localCorp, selectedSector: null, hoverSector: null, selectedAgent: null };

const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
const tip = document.querySelector<HTMLElement>('#tip')!;
const toasts = document.querySelector<HTMLElement>('#toasts')!;
const cam = new Camera();
const renderer = new MapRenderer(canvas, cam);
const audio = new AudioEngine();
const hud = new Hud(document.querySelector<HTMLElement>('#ui')!, onAction, (field, value) => mp.input(field, value));
/** Etwas außerhalb der Simulation hat sich geändert (Lobby, Chat, Verbindung): im nächsten Bild neu zeichnen. */
let stale = false;

/**
 * Mehrspieler: Lobby, Verbindung und Netzsitzung. Beginnt eine Partie, setzt die Steuerung die
 * NetSession hier ein; endet sie für diesen Rechner, liegt wieder die Solopartie hinter dem Titelbild.
 */
const mp = new Multiplayer({
  profile: () => profile,
  toast,
  changed: () => {
    stale = true;
  },
  modal: (modal) => {
    ui.modal = modal;
  },
  openNet: (net) => {
    openSession(net);
    // Wer zurückkehrt, steht mitten in der Partie; sonst beginnt sie mit der Lagebesprechung.
    ui.modal = net.resumed ? null : 'briefing';
    const home = hqOf(S(), net.localCorp);
    renderer.burst(home.x, home.y, FACTIONS[net.localCorp].color, true);
    stale = true;
  },
  closeNet: (next) => {
    const file = loadSave();
    openSession(soloSession(file, ui.setup.difficulty), file?.recorded ?? false);
    runId = file?.run ?? newRunId();
    unsaved = false;
    ui.hasSave = !!file && !file.state.result;
    ui.modal = next;
    stale = true;
  },
  // Am Titelbild und im Mehrspielerdialog gilt eine Einladung über Steam sofort; sonst wird gefragt.
  idle: () => ui.modal === 'intro' || ui.modal === 'mp',
  leaveSolo: () => {
    if (session.kind !== 'solo') return;
    saveGame();
    ui.hasSave = !S().result;
  },
});

function saveGame(): void {
  // Nur Solopartien liegen lokal; eine Netzpartie gehört der Sitzung.
  if (session.kind !== 'solo') return;
  // Speicher voll oder gesperrt: Das Spiel läuft trotzdem weiter.
  saves.write('auto', { state: S(), run: runId, recorded });
  lastAutosave = S().day;
}

// Das Desktop-Programm meldet, dass das Fenster schließt: den laufenden Stand noch ablegen.
window.addEventListener('dw-before-close', () => {
  // Nur eine begonnene, noch offene Partie; die Welt hinter dem Titelbild ist kein Spielstand.
  if (ui.hasSave) saveGame();
});

/**
 * Jede Handlung des Spielers geht hier durch, als Kommando. Die Sitzung entscheidet, was daraus wird:
 * Solo gilt es sofort, im Netz erst, wenn alle es im selben Zug haben.
 */
function issue(cmd: Command): boolean {
  const ok = session.issue(cmd);
  if (ok) unsaved = true;
  return ok;
}

/** Setzt eine Sitzung ein (neue Partie, geladener Stand, später: Netzpartie) und räumt die Oberfläche auf. */
function openSession(next: Session, wasRecorded = false): void {
  if (next !== session) session.dispose();
  session = next;
  recorded = wasRecorded;
  lastAutosave = next.state.day;
  ui.localCorp = next.localCorp;
  view.localCorp = next.localCorp;
  ui.selectedAgent = null;
  ui.selectedSector = null;
  ui.finish = null;
  ui.transfer = null;
  ui.campaign.finish = null;
  view.hoverSector = null;
  toasts.innerHTML = '';
  hud.resetPortraits();
  // Jede Karte hat ihren eigenen Ausschnitt.
  fitCamera();
}

function fitCamera(): void {
  renderer.resize();
  // Bewohnter Ausschnitt der Karte statt der ganzen Fläche (auf der Weltkarte bleibt der leere Pazifik am Rand).
  const [x0, y0, x1, y1] = mapOf(S().map).view;
  const fit = (top: number): void => {
    const area = { x: 318, y: top, w: renderer.w - 318 - 340, h: renderer.h - top - 70 };
    cam.zoom = Math.max(cam.minZoom, Math.min(area.w / (x1 - x0), area.h / (y1 - y0)));
    cam.x = (x0 + x1) / 2 - (area.x + area.w / 2 - renderer.w / 2) / cam.zoom;
    cam.y = (y0 + y1) / 2 - (area.y + area.h / 2 - renderer.h / 2) / cam.zoom;
  };
  fit(58);
  // Im Netz liegt oben links die Spielerleiste über der Karte. Gerät ein Sektor darunter, rückt die Karte
  // um das Nötige nach unten (zwei Durchgänge, weil sich mit dem Ausschnitt auch der Maßstab ändert).
  if (session.kind === 'net' || S().scenario) {
    // Im Solo-Kapitel liegt dort die Zielanzeige: Kopfzeile (in langen Sprachen zweizeilig), die Hauptziele mit
    // Balken, darunter die zwei Nebenziele (eines davon oft zweizeilig; auf niedrigen Fenstern nur als Kästchen).
    const strip = session.kind === 'net'
      ? { right: 318 + 270, bottom: 58 + 96 + 26 * S().humans.length + (S().scenario ? 30 * S().scenario!.goals.length : 0) }
      : { right: 318 + 290, bottom: 58 + 44 + 36 * Math.max(1, S().scenario!.goals.length - 2) + (renderer.h > 800 ? 72 : 24) };
    let top = 58;
    for (let pass = 0; pass < 2; pass++) {
      const k = nodeScale(cam.zoom) * cam.zoom;
      let need = 0;
      for (const sec of S().sectors) {
        const p = cam.toScreen(sec.x, sec.y);
        const r = (sectorRadius(sec) + (sec.hq ? 26 : 14)) * k;
        if (p.x - r < strip.right && p.y - r < strip.bottom) need = Math.max(need, strip.bottom - (p.y - r));
      }
      if (need <= 0) break;
      top = Math.min(top + need, renderer.h * 0.3);
      fit(top);
    }
  }
}
fitCamera();
window.addEventListener('resize', fitCamera);

function sectorAt(wx: number, wy: number): string | null {
  const scale = nodeScale(cam.zoom);
  let best: string | null = null;
  let bestDist = Infinity;
  for (const sec of S().sectors) {
    const d = Math.hypot(sec.x - wx, sec.y - wy);
    if (d < (sectorRadius(sec) + 12) * scale && d < bestDist) {
      bestDist = d;
      best = sec.id;
    }
  }
  return best;
}

let tipFor: string | null = null;
/** Der Sektor, über dem der Zeiger wartet, bis der Tooltip erscheinen darf (Einstellungen → Spiel). */
let tipWait: { id: string; at: number } | null = null;

/** Ist die eingestellte Verzögerung für diesen Sektor um? Stößt sonst das spätere Einblenden an. */
function tipDue(id: string): boolean {
  const delay = settings.value.game.tipDelay;
  if (delay <= 0 || tipFor === id) return true;
  const now = performance.now();
  if (tipWait?.id !== id) {
    tipWait = { id, at: now };
    setTimeout(() => {
      if (view.hoverSector === id) updateTip();
    }, delay + 10);
  }
  return now - tipWait.at >= delay;
}

function updateTip(force = false): void {
  const id = view.hoverSector;
  // Der gewählte Sektor steht ohnehin rechts im Detail.
  if (!id || id === ui.selectedSector) {
    tip.style.display = 'none';
    tipFor = null;
    tipWait = null;
    return;
  }
  if (!tipDue(id)) {
    tip.style.display = 'none';
    tipFor = null;
    return;
  }
  const sec = sectorById(S(), id);
  if (force || tipFor !== id) {
    tip.innerHTML = sectorTip(S(), me(), sec);
    tipFor = id;
  }
  const p = cam.toScreen(sec.x, sec.y);
  const r = (sectorRadius(sec) + 22) * nodeScale(cam.zoom) * cam.zoom;
  tip.style.display = 'block';
  const left = p.x + r + 230 > renderer.w - 340 ? p.x - r - 216 : p.x + r;
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(66, Math.min(renderer.h - 190, p.y - 60))}px`;
}

attachMapInput(canvas, cam, {
  click(wx, wy) {
    audio.start();
    ui.selectedSector = sectorAt(wx, wy);
    if (ui.selectedSector) audio.blip('click');
    refresh();
  },
  hover(wx, wy) {
    view.hoverSector = sectorAt(wx, wy);
    canvas.classList.toggle('point', view.hoverSector !== null);
    updateTip();
  },
}, () => settings.value.controls);

/** Karte mit gehaltenen Tasten oder am Fensterrand schieben; Tasten und Tempo kommen aus den Einstellungen. */
const mapKeys = new MapKeys(cam, {
  actionOf(code) {
    const a = actionOf(settings.value.controls.keys, code);
    return a === 'panUp' || a === 'panDown' || a === 'panLeft' || a === 'panRight' || a === 'zoomIn' || a === 'zoomOut' ? a : null;
  },
  active: () => ui.modal === null && !sysMenu.open && !ui.invite,
  keyScroll: () => settings.value.controls.keyScroll,
  edgeScroll: () => settings.value.controls.edgeScroll,
  speed: () => settings.value.controls.panSpeed,
  moved() {
    // Die Karte bleibt in Reichweite: Ihr Mittelpunkt verlässt die Kartenfläche nicht.
    const map = mapOf(S().map);
    cam.x = Math.max(0, Math.min(map.w, cam.x));
    cam.y = Math.max(0, Math.min(map.h, cam.y));
    updateTip();
  },
});
canvas.addEventListener('pointerleave', () => {
  view.hoverSector = null;
  updateTip();
});

function toast(text: string, kind: string): void {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  toasts.appendChild(el);
  while (toasts.children.length > 3) toasts.firstElementChild!.remove();
  setTimeout(() => el.remove(), 5200);
}

/** Beginnt eine Solopartie: mit der Auswahl aus dem Dialog oder als Tagesdirektive. */
function newGame(daily = false): void {
  let seed: number;
  let setup: GameSetup;
  if (daily) {
    // Für alle Vorstände der Welt derselbe Auftrag; Freischaltungen spielen keine Rolle.
    const run = dailyRun();
    seed = run.seed;
    setup = { mode: 'solo', humans: ['dyna'], ...run.setup, daily: run.key, map: run.map };
  } else {
    seed = newSeed();
    // Die Weltlagen kommen aus einem eigenen Strom, damit sie den Verlauf der Partie nicht verschieben.
    const conditions = rollConditions({ rng: (seed ^ 0x51ed270b) | 0 });
    const clean = sanitizeSetup(
      { doctrine: ui.setup.doctrine as never, mandates: ui.setup.mandates as never, conditions, difficulty: ui.setup.difficulty },
      ui.profile,
    );
    setup = { mode: 'solo', humans: [ui.setup.corp], ...clean, map: ui.setup.map, shuffleHq: ui.setup.shuffleHq };
    saveChoice();
  }
  const corp = setup.humans![0];
  openSession(new SoloSession(createGame(seed, setup.difficulty, setup), corp));
  runId = newRunId();
  unsaved = false;
  mp.gamePresence(0, DIFFICULTY_BY_ID[S().difficulty]?.name ?? '');
  ui.modal = 'briefing';
  ui.hasSave = true;
  saveGame();
  const home = hqOf(S(), corp);
  renderer.burst(home.x, home.y, FACTIONS[corp].color, true);
}

/**
 * Schreibt eine beendete Solopartie genau einmal ins Profil. Mehrspielerpartien werden vorerst nicht
 * gewertet. Der Merker liegt lokal neben dem Spielstand, nicht darin.
 */
function recordRun(): void {
  const s = S();
  // Kampagnenkapitel (solo wie im Koop) haben ihre eigene Wertung; sie zählen nicht zur Solo- oder Koop-Laufbahn.
  if (s.result && !recorded && isCampaign(s)) return recordCampaignRun();
  if (s.result && !recorded && session.kind === 'net' && s.coop) return recordCoopRun();
  // Schon gewertet (älterer Stand, noch einmal zu Ende gespielt): Die Partie ist trotzdem vorbei – der laufende
  // Stand hält das Ende fest, und das Titelbild bietet kein „Fortsetzen“ mehr an.
  if (s.result && recorded && session.kind === 'solo' && ui.hasSave) {
    saveGame();
    ui.hasSave = false;
  }
  if (!s.result || recorded || session.kind !== 'solo' || s.mode !== 'solo') return;
  const r = finishRun(loadProfile(), s, setupOf(s), new Date(), s.daily ?? undefined);
  // Neue Vermerke auch bei Steam freischalten. Ohne Steam (oder solange es sie dort nicht gibt) geschieht nichts.
  for (const id of r.newAchievements) void unlockSteamAchievement(id);
  profile = r.profile;
  ui.profile = profile;
  ui.finish = r;
  recorded = true;
  // Ab jetzt gilt die Partie als gewertet, auch für ältere Stände in anderen Plätzen.
  saves.markRecorded(runId);
  saveProfile(profile);
  saveGame();
  ui.hasSave = false;
}

/**
 * Koop-Partien werden gewertet: das gemeinsame Ergebnis und der eigene Beitrag, je Rechner ins eigene Profil.
 * Das Profil merkt sich die Partie, damit eine Rückkehr in dieselbe Sitzung nicht doppelt zählt.
 */
function recordCoopRun(): void {
  recorded = true;
  const r = finishCoopRun(loadProfile(), S(), me(), new Date());
  if (!r) return;
  for (const id of r.newAchievements) void unlockSteamAchievement(id);
  profile = r.profile;
  ui.profile = profile;
  ui.finish = r;
  saveProfile(profile);
}

/**
 * Kampagne: schreibt ein beendetes Kapitel ins Profil – Sterne, offene Posten, Veteran, Ende. Im Koop tut das
 * jeder Rechner für sein eigenes Profil; der Abschluss wird allen Teilnehmern gutgeschrieben.
 */
function recordCampaignRun(): void {
  recorded = true;
  const r = finishCampaignRun(loadProfile(), S(), me(), new Date());
  if (r) {
    for (const id of r.newAchievements) void unlockSteamAchievement(id);
    profile = r.profile;
    ui.profile = profile;
    ui.campaign.finish = r;
    saveProfile(profile);
  }
  if (session.kind !== 'solo') return;
  // Nur ein bestandenes Kapitel verbraucht die Partie: Es wird genau einmal gutgeschrieben, auch wenn ein älterer
  // Stand geladen und noch einmal zu Ende gespielt wird. Ein verlorenes hinterlässt im Profil nichts – wer danach
  // einen älteren Stand lädt und es doch besteht, bekommt den Abschluss.
  if (chapterCleared(S())) saves.markRecorded(runId);
  saveGame();
  ui.hasSave = false;
}

/** Beginnt ein Kapitel der Kampagne als Solopartie. */
function startChapter(ch: ChapterDef): void {
  const setup = soloChapterSetup(profile, ch, ui.setup.difficulty, ui.setup.doctrine);
  const corp = setup.humans![0];
  saveChoice();
  openSession(new SoloSession(createGame(newSeed(), setup.difficulty, setup), corp));
  runId = newRunId();
  unsaved = false;
  mp.gamePresence(0, DIFFICULTY_BY_ID[S().difficulty]?.name ?? '');
  ui.modal = 'briefing';
  ui.hasSave = true;
  saveGame();
  const home = hqOf(S(), corp);
  renderer.burst(home.x, home.y, FACTIONS[corp].color, true);
}

/** Koop: Aktionen der Verbündeten-Leiste, des Überweisen-Dialogs und der Signale. Liefert true, wenn act dazugehört. */
function coopAction(act: string, arg: string): boolean {
  if (!act.startsWith('coop-')) return false;
  const s = S();
  const corp = me();
  if (!s.coop || s.result || !inAlliance(s, corp)) return true;
  const allies = alliesOf(s, corp);
  const isAlly = (v: string): v is FactionId => allies.includes(v as FactionId);
  switch (act) {
    case 'coop-give':
      if (isAlly(arg) && s.corps[corp].alive) {
        ui.transfer = { to: arg, credits: 0, data: 0 };
        ui.modal = 'transfer';
      }
      break;
    case 'coop-give-to':
      if (ui.transfer && isAlly(arg)) ui.transfer = { ...ui.transfer, to: arg };
      break;
    case 'coop-amt': {
      // arg: "credits:+100", "data:-10", "credits:all", "credits:0".
      const [kind, step] = arg.split(':');
      if (!ui.transfer || (kind !== 'credits' && kind !== 'data')) break;
      const max = transferMax(s, corp)[kind];
      const now = ui.transfer[kind];
      const next = step === 'all' ? max : step === '0' ? 0 : now + Number(step);
      if (Number.isFinite(next)) ui.transfer = clampDraft(s, corp, { ...ui.transfer, [kind]: next });
      break;
    }
    case 'coop-send': {
      const d = ui.transfer ? clampDraft(s, corp, ui.transfer) : null;
      if (d && d.credits + d.data > 0 && issue({ type: 'transfer', corp, to: d.to, credits: d.credits, data: d.data })) {
        toast(t('coop.give.sent'), 'info');
        ui.transfer = null;
        ui.modal = null;
      }
      break;
    }
    case 'coop-ping':
      if (ui.selectedSector && (arg === 'help' || arg === 'target' || arg === 'clear')) {
        issue({ type: 'ping', corp, sector: ui.selectedSector, kind: arg });
      }
      break;
    case 'coop-revive':
      if (arg === corp || isAlly(arg)) issue({ type: 'revive', corp, ally: arg as FactionId });
      break;
  }
  return true;
}

function onAction(act: string, arg: string): void {
  audio.start();
  audio.blip('click');
  // Alles rund um Lobby, Chat und Verbindung gehört der Mehrspieler-Steuerung.
  if (act === 'mp') mp.open();
  if (act === 'mp' || mp.action(act, arg)) {
    refresh();
    return;
  }
  if (coopAction(act, arg)) {
    refresh();
    return;
  }
  if (campaignAction(act, arg, { ui, profile: () => profile, state: S, localCorp: me, net: () => session.kind === 'net', start: startChapter })) {
    refresh();
    return;
  }
  const net = session.kind === 'net';
  const s = S();
  const corp = me();
  switch (act) {
    case 'agent': {
      ui.selectedAgent = ui.selectedAgent === +arg ? null : +arg;
      break;
    }
    case 'deselect':
      ui.selectedSector = null;
      break;
    case 'op':
      if (ui.selectedAgent !== null && ui.selectedSector) {
        if (issue({ type: 'op', corp, agent: ui.selectedAgent, op: arg as OpId, sector: ui.selectedSector })) {
          const sec = sectorById(S(), ui.selectedSector);
          renderer.burst(sec.x, sec.y, '#e9fbff');
          // Nächsten freien Agenten anbieten, damit der Spielfluss nicht abreißt.
          const busy = ui.selectedAgent;
          ui.selectedAgent = S().corps[corp].agents.find((a) => a.status === 'idle' && a.id !== busy)?.id ?? null;
        }
      }
      break;
    case 'recruit':
      issue({ type: 'recruit', corp, agent: +arg });
      break;
    case 'speed':
      // Im Netz sind das Bitten an den Host: Pause darf jeder erbitten, das Tempo ändert nur er.
      if (arg === '0') session.setPaused(!session.paused);
      else if (session.ownsClock || mp.session?.canSetSpeed) {
        session.setSpeed(+arg);
        session.setPaused(false);
      }
      break;
    case 'directives':
      ui.modal = ui.modal === 'directives' ? null : 'directives';
      break;
    case 'help':
      helpReturn = ui.modal === 'intro';
      ui.modal = 'help';
      break;
    case 'profile':
      profileReturn = ui.modal === 'intro';
      ui.modal = 'profile';
      break;
    case 'buy':
      issue({ type: 'directive', corp, id: arg as DirectiveId });
      break;
    case 'close':
      if (ui.modal === 'help') ui.modal = helpReturn ? 'intro' : null;
      else if (ui.modal === 'profile') ui.modal = profileReturn ? 'intro' : null;
      else ui.modal = null;
      break;
    case 'choice': {
      const p = s.corps[corp].pendingEvent;
      if (p) issue({ type: 'event', corp, event: p.id, choice: +arg });
      break;
    }
    case 'menu':
      // Eine Netzpartie läuft weiter; ihr Menü führt nicht zum Titelbild, sondern bietet das Verlassen an.
      if (net) {
        ui.modal = ui.modal === 'netmenu' ? null : 'netmenu';
        break;
      }
      // Eine entschiedene Partie führt gleich zum Titelbild; sonst öffnet sich das Spielmenü.
      if (s.result) toTitle();
      else sysMenu.show('pause');
      break;
    case 'settings':
      sysMenu.show('settings');
      break;
    case 'saves':
      sysMenu.show('saves', 'load');
      break;
    case 'quit':
      sysMenu.askQuit();
      break;
    case 'continue':
      ui.modal = null;
      break;
    case 'new':
      if (net) break;
      // Merken, wohin „Zurück“ führt: zum Titelbild oder zur Schlussbilanz.
      newReturn = ui.modal === 'intro';
      ui.modal = 'newgame';
      break;
    case 'pick-corp':
      if (FACTION_IDS.includes(arg as FactionId)) ui.setup.corp = arg as FactionId;
      break;
    case 'pick-diff':
      if (arg in DIFFICULTY_BY_ID) ui.setup.difficulty = arg as NewGameChoice['difficulty'];
      break;
    case 'pick-map':
      if (isMapId(arg)) ui.setup.map = arg;
      break;
    case 'pick-shuffle':
      ui.setup.shuffleHq = !ui.setup.shuffleHq;
      break;
    case 'pick-doctrine':
      if (doctrineById(arg) && isUnlocked(ui.profile, arg)) ui.setup.doctrine = arg;
      break;
    case 'pick-mandate':
      if (mandateById(arg) && isUnlocked(ui.profile, arg)) {
        ui.setup.mandates = ui.setup.mandates.includes(arg) ? ui.setup.mandates.filter((m) => m !== arg) : [...ui.setup.mandates, arg];
      }
      break;
    case 'unlock': {
      const next = unlock(ui.profile, arg);
      if (next) {
        profile = next;
        ui.profile = next;
        saveProfile(next);
      }
      break;
    }
    case 'start':
      if (!net) newGame();
      break;
    case 'daily':
      if (!net) newGame(true);
      break;
    case 'back':
      ui.modal = newReturn ? 'intro' : null;
      break;
    case 'lang':
      setLang(arg);
      break;
    case 'mute':
      // Gilt über die Einstellungen: Dort wird es abgelegt und von dort angewandt.
      settings.update((d) => {
        d.audio.muted = !d.audio.muted;
      });
      break;
  }
  refresh();
}

// ------------------------------------------------------------------ Einstellungen, Spielmenü, Speichern und Laden

/** Wendet die Einstellungen an: beim Start und bei jeder Änderung. */
function applySettings(s: Settings): void {
  audio.setVolume(volumeGain(s.audio.music), volumeGain(s.audio.sfx), volumeGain(s.audio.master));
  if (ui.muted !== s.audio.muted) {
    ui.muted = s.audio.muted;
    audio.setMuted(s.audio.muted);
  }
  audio.setBackgroundMuted(s.audio.muteInBackground && !document.hasFocus());
  renderer.fx = { bloom: s.display.effects === 'high' ? 2 : s.display.effects === 'low' ? 1 : 0, calm: s.display.reduceMotion };
  setFrameLimit(s.display.fpsLimit);
  document.documentElement.classList.toggle('calm', s.display.reduceMotion);
  document.documentElement.classList.toggle('no-hints', !s.game.hints);
  gameWindow.applyScale(s.display.uiScale);
  stale = true;
}
audio.setMuted(ui.muted);
applySettings(settings.value);
settings.subscribe(applySettings);
// Die Größe der Oberfläche hängt am Fenster: Wird es kleiner, darf sie die Mindestfläche nicht unterschreiten.
window.addEventListener('resize', () => gameWindow.applyScale(settings.value.display.uiScale));
window.addEventListener('blur', () => {
  const s = settings.value;
  if (s.audio.muteInBackground) audio.setBackgroundMuted(true);
  if (s.game.pauseOnBlur && session.ownsClock && !session.paused && ui.modal === null && !S().result) {
    session.setPaused(true);
    stale = true;
  }
});
window.addEventListener('focus', () => audio.setBackgroundMuted(false));

/** Die Lage, nach der sich Speichern und Laden richten (Regeln: src/saves.ts). */
function playContext(): PlayContext {
  // Wer im Mehrspielerdialog oder in einer Lobby steht, lädt nicht nebenbei eine Solopartie.
  const net = session.kind === 'net' || ui.modal === 'mp' || ui.modal === 'lobby';
  return { net, running: !net && ui.hasSave, state: net ? null : S() };
}

/** Legt die laufende Solopartie in einem Platz ab (Schnellspeicher oder benannter Platz). */
function saveTo(id: SlotId, name = ''): boolean {
  if (id === 'auto' || saveBlock(playContext())) return false;
  const ok = saves.write(id, { state: S(), run: runId, recorded, name });
  if (ok) unsaved = false;
  return ok;
}

/** Lädt einen Platz als laufende Solopartie. Die Uhr steht danach; der geladene Stand ist der laufende. */
function loadFrom(id: SlotId): boolean {
  const ctx = playContext();
  if (loadBlock(ctx) || slotLoadBlock(saves.info(id), ctx, runId)) return false;
  const file = saves.load(id);
  if (!file) return false;
  openSession(new SoloSession(file.state, protagonist(file.state)), file.recorded || saves.wasRecorded(file.run));
  runId = file.run;
  unsaved = false;
  ui.modal = null;
  ui.hasSave = !file.state.result;
  saveGame();
  const s = S();
  audio.setTension(s.corps[me()].heat / 100, s.resonance / 100);
  mp.gamePresence(s.day, DIFFICULTY_BY_ID[s.difficulty]?.name ?? '');
  refresh();
  return true;
}

/** Zurück zum Titelbild; die Partie bleibt als laufender Stand liegen. */
function toTitle(): void {
  if (session.kind !== 'solo') return;
  saveGame();
  ui.hasSave = !S().result;
  ui.modal = 'intro';
  mp.clearPresence();
  refresh();
}

const sysMenu = new SystemMenu({
  settings,
  saves,
  context: playContext,
  currentRun: () => (session.kind === 'solo' ? runId : null),
  unsaved: () => session.kind === 'solo' && ui.hasSave && unsaved,
  defaultName: () => `${FACTIONS[me()].short} · ${t('ui.top.day', { n: S().day })}`,
  save: saveTo,
  load: (id) => {
    const ok = loadFrom(id);
    if (ok) toast(t('ui.saves.loaded', { day: S().day }), 'info');
    return ok;
  },
  toTitle,
  help: () => onAction('help', ''),
  gesture: () => audio.start(),
  preview: () => audio.blip('click'),
  changed: () => {
    stale = true;
  },
});

/** Schnellspeichern: ein Tastendruck, eine kurze Bestätigung. */
function quickSave(): void {
  const why = saveBlock(playContext());
  if (why) return toast(t(`ui.saves.block.${why}`), 'bad');
  if (saveTo('quick')) toast(t('ui.saves.quickSaved', { day: S().day, key: keyOf('quickload') }), 'info');
  else toast(t('ui.saves.failed'), 'bad');
}

/** Schnellladen; fragt nach, wenn dabei Fortschritt verloren ginge. key: die Taste, die noch einmal gedrückt als „Ja“ gilt. */
function quickLoad(key: string): void {
  const ctx = playContext();
  if (loadBlock(ctx)) return toast(t('ui.saves.block.net'), 'bad');
  const slot = saves.info('quick');
  if (slot.status === 'empty') return toast(t('ui.saves.quickNone', { key: keyOf('quicksave') }), 'bad');
  if (slot.status !== 'ok') return toast(t('ui.saves.quickBroken'), 'bad');
  const go = (): void => {
    if (loadFrom('quick')) toast(t('ui.saves.loaded', { day: S().day }), 'info');
    else toast(t('ui.saves.loadFailed'), 'bad');
  };
  if (!(ctx.running && unsaved)) return go();
  sysMenu.ask({
    title: t('ui.saves.loadTitle'),
    text: t('ui.saves.quickLoadText', { day: slot.meta?.day ?? 0, now: S().day }),
    yes: t('ui.saves.load'),
    danger: true,
    key,
    run: go,
  });
}

let helpReturn = false;
let profileReturn = true;
let newReturn = true;

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // Wer in ein Feld tippt (Name, Adresse, Chat), steuert nicht das Spiel.
  if (isTyping(e.target)) return;
  const k = e.key.toLowerCase();
  // Die Tastenbelegung der Einstellungen (Tastencode, also unabhängig von der Tastaturbelegung).
  const act = actionOf(settings.value.controls.keys, e.code);
  // Belegte Funktionstasten sollen im Browser nichts anderes auslösen (F5 lädt die Seite sonst neu).
  if (act && /^F\d+$/.test(e.code)) e.preventDefault();
  if (e.repeat) return;
  if (ui.invite) {
    if (k === 'escape') onAction('mp-invite-no', '');
    return;
  }
  if (ui.modal === 'mp' || ui.modal === 'lobby') {
    if (k === 'escape' && ui.modal === 'mp' && ui.mp?.screen === 'menu') onAction('mp-close', '');
    return;
  }
  const menu = ui.modal === 'intro' || ui.modal === 'newgame' || ui.modal === 'profile' || ui.modal === 'briefing' || ui.modal === 'netmenu' || ui.modal === 'campaign' || ui.modal === 'credits' || ui.modal === 'transfer';
  if (k === 'enter' && ui.modal === null && session.kind === 'net' && !S().result) {
    // Enter öffnet den Chat; das Feld bekommt den Fokus, die Tasten gehören dann ihm.
    e.preventDefault();
    onAction('chat-open', '');
  } else if (k === 'enter' && ui.modal === 'briefing') onAction('close', '');
  else if (k === 'escape') {
    // Esc ist fest: erst Dialoge schließen, dann die Auswahl aufheben, zuletzt das Spielmenü öffnen.
    if (ui.modal === 'newgame') onAction('back', '');
    else if (ui.modal === 'campaign') onAction('camp-back', '');
    else if (ui.modal === 'credits') onAction('camp-credits-close', '');
    else if (ui.modal === 'directives' || ui.modal === 'help' || ui.modal === 'profile' || ui.modal === 'briefing' || ui.modal === 'netmenu' || ui.modal === 'transfer') onAction('close', '');
    else if (ui.modal !== null) return;
    else if (ui.selectedSector) ui.selectedSector = null;
    else if (ui.selectedAgent !== null) ui.selectedAgent = null;
    else if (S().result) return;
    else onAction('menu', '');
    refresh();
  } else if (act === 'pause') {
    e.preventDefault();
    onAction('speed', '0');
  } else if (act === 'speed1') onAction('speed', '1');
  else if (act === 'speed2') onAction('speed', '2');
  else if (act === 'speed3') onAction('speed', '4');
  else if (act === 'mute') onAction('mute', '');
  else if (act === 'directives' && !menu) onAction('directives', '');
  else if (act === 'help' && !menu) onAction('help', '');
  else if (act === 'menu' && (ui.modal === null || ui.modal === 'netmenu')) onAction('menu', '');
  else if (act === 'quicksave' && (ui.modal === null || ui.modal === 'intro')) quickSave();
  else if (act === 'quickload' && (ui.modal === null || ui.modal === 'intro')) quickLoad(e.code);
  else if (act === 'centerMap' && ui.modal === null) {
    fitCamera();
    updateTip();
  }
});

// Signale der Simulation in Bild und Ton übersetzen. Gezeigt wird, was den eigenen Konzern angeht.
bus.on((e) => {
  const s = S();
  const corp = me();
  if (e.type === 'op') {
    if (e.corp !== corp) return;
    const sec = sectorById(s, e.sectorId);
    const color = e.ok ? '#b6f6ff' : '#ff4d5e';
    renderer.burst(sec.x, sec.y, e.ok ? FACTIONS[corp].color : '#ff4d5e');
    renderer.popup(sec.x, sec.y, e.text, color);
    audio.blip(e.ok ? 'ok' : 'fail');
  } else if (e.type === 'flip') {
    const sec = sectorById(s, e.sectorId);
    renderer.burst(sec.x, sec.y, e.to ? FACTIONS[e.to].color : '#8899aa', true);
  } else if (e.type === 'rival') {
    if (e.corp !== corp) return;
    const sec = sectorById(s, e.sectorId);
    renderer.burst(sec.x, sec.y, FACTIONS[e.rival].color);
    renderer.popup(sec.x, sec.y, t('ui.popup.rivalPush', { name: FACTIONS[e.rival].short }), FACTIONS[e.rival].color);
  } else if (e.type === 'log') {
    if (!logVisible(e.entry, corp)) return;
    if (e.entry.kind === 'bad' || e.entry.kind === 'weird' || e.entry.kind === 'major') toast(logText(e.entry), e.entry.kind);
  } else if (e.type === 'alarm') {
    if (e.corp !== null && e.corp !== corp) return;
    audio.blip('alarm');
    renderer.quake(14);
  } else if (e.type === 'ping') {
    // Koop: Signal eines Verbündeten – Ring auf der Karte, Ton und eine Zeile; das eigene nur als Ring.
    if (!inAlliance(s, corp) || !inAlliance(s, e.corp)) return;
    const sec = sectorById(s, e.sectorId);
    renderer.burst(sec.x, sec.y, FACTIONS[e.corp].color, true);
    if (e.corp === corp) return;
    audio.blip('alarm');
    toast(t(`coop.ping.${e.kind}Toast`, { name: mp.playerName(e.corp) ?? FACTIONS[e.corp].name, sector: sectorName(sec) }), e.kind === 'help' ? 'bad' : 'major');
  } else if (e.type === 'story') {
    if (e.corp !== corp) return;
    audio.blip(e.weird ? 'weird' : 'alarm');
    // Einstellungen → Spiel: Nach der Entscheidung bleibt die Uhr stehen, bis der Spieler sie weiterlaufen lässt.
    if (settings.value.game.autoPauseEvents && session.ownsClock) session.setPaused(true);
    const p = s.corps[corp].pendingEvent;
    if (e.weird && p?.sectorId) {
      const sec = sectorById(s, p.sectorId);
      renderer.burst(sec.x, sec.y, RESONANCE_COLOR, true);
    }
  }
});

function refresh(): void {
  recordRun();
  const s = S();
  const corp = me();
  ui.localCorp = corp;
  view.localCorp = corp;
  ui.speed = session.speed;
  ui.paused = session.paused;
  ui.ownsClock = session.ownsClock;
  ui.mp = ui.modal === 'mp' || ui.modal === 'lobby' ? mp.view() : null;
  ui.net = mp.hud();
  ui.invite = mp.invitation();
  // Eine Einladung oder das Ende der Netzsitzung geht dem Spielmenü vor.
  if (sysMenu.open && (ui.invite || ui.net?.ended)) sysMenu.close();
  // Ein verlorener Agent darf nicht ausgewählt bleiben, ein unbekannter Sektor auch nicht.
  if (ui.selectedAgent !== null && !s.corps[corp].agents.some((a) => a.id === ui.selectedAgent)) ui.selectedAgent = null;
  if (ui.selectedSector !== null && !s.sectors.some((x) => x.id === ui.selectedSector)) ui.selectedSector = null;
  view.selectedAgent = ui.selectedAgent;
  view.selectedSector = ui.selectedSector;
  hud.render(s, ui);
  // Sektornamen weichen dem aus, was im Netz über der Karte liegt (Spielerleiste, Ereigniskarte).
  renderer.blocked = [...document.querySelectorAll<HTMLElement>('#netstrip.open .netstrip, #eventcard.open .evcard, #goalbox.open .goalbox')].map((el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left) - 4, y: Math.round(r.top) - 4, w: Math.round(r.width) + 8, h: Math.round(r.height) + 8 };
  });
  updateTip(true);
}

startLoop(
  (dt) => {
    // Ein offener Dialog hält die eigene Uhr an; eine Netzsitzung läuft weiter.
    const days = session.update(dt, ui.modal !== null || sysMenu.open);
    mapKeys.update(dt);
    // Im Netz ändert sich der Stand auch zwischen zwei Tagen (Kommandos, Abgleich, Verbindungen).
    const dirty = session.takeDirty?.() ?? false;
    const pulse = mp.pulse(performance.now());
    if (days) {
      const s = S();
      unsaved = true;
      // Die Tagesdirektive wird jeden Tag gesichert: Sie lässt sich unterbrechen, aber nicht zurückdrehen.
      const every = s.daily ? 1 : settings.value.game.autosaveDays;
      if (s.result || (every > 0 && s.day - lastAutosave >= every)) saveGame();
      audio.setTension(s.corps[me()].heat / 100, s.resonance / 100);
      // Freunde sehen bei Steam, wie weit die Partie ist (die Steuerung drosselt selbst).
      mp.gamePresence(s.day, DIFFICULTY_BY_ID[s.difficulty]?.name ?? '');
    }
    if (!days && !dirty && !pulse && !stale) return;
    stale = false;
    refresh();
  },
  (time) => {
    renderer.render(S(), view, time, session.dayFraction());
  },
);

refresh();

// Zugriff für Entwicklung und automatisierte Prüfungen.
if (import.meta.env.DEV) {
  Object.assign(window, {
    __dw: {
      get state() { return S(); },
      get session() { return session; },
      get profile() { return profile; },
      get net() { return mp.session; },
      get runId() { return runId; },
      cam, ui, mp, refresh, tickDay, nodeScale, issue, applyCommand, openSession, createGame, SoloSession, hashState,
      settings, saves, sysMenu, audio, renderer,
    },
  });
}
