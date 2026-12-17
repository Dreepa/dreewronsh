export type FactionId = 'dyna' | 'helix' | 'ostrava' | 'meridian';
/** Die drei Konzerne, die in einer gewöhnlichen Solopartie Rivalen sind. Nur noch für Listen in data.ts. */
export type RivalId = 'helix' | 'ostrava' | 'meridian';
export type Stat = 'stealth' | 'force' | 'net' | 'sway';
export type ClassId = 'ghost' | 'razor' | 'wire' | 'suit';
export type OpId = 'infiltrate' | 'subvert' | 'sabotage' | 'fortify' | 'datamine' | 'purge' | 'attune' | 'dampen';
export type TraitId = 'finance' | 'archive' | 'slum' | 'source';
export type DirectiveId =
  | 'shellcos'
  | 'blackclinic'
  | 'ghostnet'
  | 'academy'
  | 'deeplisten'
  | 'dampers'
  | 'choir'
  | 'silence'
  | 'lobby'
  | 'bastion'
  | 'warchest';
export type Difficulty = 'leicht' | 'normal' | 'schwer';
/** Wer einen Konzern führt: ein Mensch (volle Regeln) oder die abstrakte Rivalen-KI. */
export type Control = 'human' | 'ai';
/** solo: Die Zeit steht, solange ein Ereignis offen ist. multi: Die Simulation blockiert nie. */
export type GameMode = 'solo' | 'multi';

/** Angekündigte Vorhaben der KI-Konzerne: Vorstoß, Anzeige bei der Aufsicht, Preiskampf. */
export type RivalPlanKind = 'offensive' | 'smear' | 'pricewar';
export interface RivalPlan {
  kind: RivalPlanKind;
  sectorId: string;
  /** Tage bis zur Ausführung. */
  daysLeft: number;
  /** Gegen wen sich das Vorhaben richtet. */
  victim: FactionId | null;
}

/**
 * Wie eine Partie für einen einzelnen Konzern ausging (siehe outcomeOf in sim.ts).
 * deadline: Die Frist der Auflage ist verstrichen.
 */
export type Outcome = 'dominion' | 'convergence' | 'bankrupt' | 'takeover' | 'deadline';
/**
 * Warum die Partie zu Ende ist.
 * dominion: Ein Konzern hat das Sektorziel erreicht. laststanding: Nur einer ist übrig.
 * convergence: Resonanz 100, für alle. deadline: Frist verstrichen, niemand gewinnt.
 * eliminated: Kein von Menschen geführter Konzern ist mehr im Spiel; winner ist der stärkste verbliebene.
 */
export type EndReason = 'dominion' | 'laststanding' | 'convergence' | 'deadline' | 'eliminated';
export interface GameResult {
  reason: EndReason;
  winner: FactionId | null;
  day: number;
  /** Alle vier Konzerne, bester zuerst. */
  placements: FactionId[];
  /** Nur im Koop: wie die Partie für das Bündnis ausging. winner ist dann der Konzern, der auf der Siegerseite vorn liegt. */
  alliance?: 'won' | 'lost';
  /** Nur in einem Szenario (Kampagnenkapitel): ob die Menschen das Kapitel bestanden haben. */
  scenario?: 'won' | 'lost';
}
/** Wie ein Konzern ausgeschieden ist. */
export interface CorpFate {
  kind: 'bankrupt' | 'takeover';
  day: number;
  /** Wer ihn geschluckt hat (nur bei takeover). */
  by: FactionId | null;
}

/** major = Meilenstein, wird zusätzlich groß eingeblendet. */
export type LogKind = 'info' | 'good' | 'bad' | 'weird' | 'major';

export interface Sector {
  id: string;
  name: string;
  x: number;
  y: number;
  links: string[];
  /** 1..10, bestimmt Einkommen. */
  wealth: number;
  /** 1..10, bestimmt die Schwierigkeit von Operationen. */
  security: number;
  /** Anteile 0..100 je Fraktion, Summe höchstens 100. */
  influence: Record<FactionId, number>;
  /** 0..100, senkt Einkommen. */
  unrest: number;
  /** 0..100, wie weit der Sektor dem Unterton verfallen ist. */
  stillness: number;
  /** Wer die Stille verursacht hat: Anteile an stillness je Konzern, Summe höchstens stillness. */
  stillBy: Record<FactionId, number>;
  /** Resttage der Absicherung. Sie bremst alle außer dem, der sie errichtet hat. */
  shield: number;
  shieldBy: FactionId | null;
  /** Resttage, in denen ein KI-Konzern den Sektor verstärkt bewacht (erschwert fremde Operationen). */
  bulwark: number;
  bulwarkBy: FactionId | null;
  hq: FactionId | null;
  trait: TraitId | null;
}

export interface ActiveOp {
  op: OpId;
  sector: string;
  /** Startsektor, für die Reiseanimation. */
  from: string;
  /** Reisetage zu Beginn der Operation. */
  travel: number;
  daysLeft: number;
  total: number;
  chance: number;
  /** Nur im Koop: Schulterschluss – ein Verbündeter operiert zugleich im selben Sektor (Bonus ist in chance enthalten). */
  joint?: true;
}

export interface Agent {
  id: number;
  name: string;
  cls: ClassId;
  level: number;
  xp: number;
  stats: Record<Stat, number>;
  /** 0..100, bei 100 geht der Agent verloren. */
  strain: number;
  location: string;
  status: 'idle' | 'op' | 'recovering';
  op: ActiveOp | null;
  recover: number;
  /** Handgeld, solange der Agent noch Kandidat ist. */
  price?: number;
  /** Aktenvermerk (AgentTraitId aus modifiers.ts). */
  trait?: string;
}

/**
 * Protokollzeile. Gespeichert werden Schlüssel und Platzhalter, nicht der fertige Text:
 * So ist der Spielstand auf jedem Rechner derselbe, egal in welcher Sprache gespielt wird.
 * Den Text liefert logText() aus core.ts.
 */
export interface LogEntry {
  day: number;
  kind: LogKind;
  /** Für wen die Zeile bestimmt ist. null: für alle. */
  audience: FactionId | null;
  key: string;
  /** Werte, die mit "@" beginnen, sind Verweise (siehe ref in core.ts) und werden beim Anzeigen übersetzt. */
  params?: Record<string, string | number>;
}

export interface PendingEvent {
  id: string;
  sectorId: string | null;
  /** Nur im Modus multi: An diesem Tag entscheidet der Vorstand von selbst. */
  deadline: number | null;
}

export interface CorpStats {
  opsOk: number;
  opsFail: number;
  agentsLost: number;
  /** Gestartete Operationen je Art. */
  opsStarted: Partial<Record<OpId, number>>;
  /** Razzien der Aufsichtskammer. */
  raids: number;
  /** Konzerne, die dieser selbst geschluckt hat. */
  rivalsAbsorbed: number;
  /** Nur im Koop (fehlen sonst): an Verbündete überwiesene Credits und Daten, Operationen im Schulterschluss, zurückgeholte Verbündete. */
  given?: number;
  dataGiven?: number;
  joint?: number;
  revives?: number;
}

/** Koop: Signal eines Konzerns an seine Verbündeten. help: „hier brauche ich Hilfe“, target: „hier greifen wir an“. */
export type PingKind = 'help' | 'target';
export interface CoopPing {
  sector: string;
  kind: PingKind;
  /** Tag, an dem das Signal gesetzt wurde; es verfällt nach COOP_PING_DAYS (coop.ts). */
  day: number;
}

/**
 * Ein Konzern. Alle vier haben dieselbe Gestalt; welche Felder leben, hängt von control ab:
 * Menschen spielen nach den vollen Regeln (Kasse, Agenten, Direktiven, Aufsicht, Ereignisse),
 * die KI nutzt nur truce, grudge, plan, planCooldown und lastOffer.
 */
export interface Corp {
  id: FactionId;
  control: Control;
  alive: boolean;
  fate: CorpFate | null;
  /** DoctrineId aus modifiers.ts; unbekannte Kennungen sind neutral. */
  doctrine: string;
  credits: number;
  data: number;
  /** 0..100, Aufmerksamkeit der Aufsichtsbehörden. */
  heat: number;
  agents: Agent[];
  recruits: Agent[];
  directives: DirectiveId[];
  pendingEvent: PendingEvent | null;
  lastEventDay: number;
  seenEvents: string[];
  debtDays: number;
  /**
   * Beitrag dieses Konzerns zur gemeinsamen Resonanz, in Punkten der Resonanzskala: Einstimmungen,
   * Unterton-Direktiven, Ereignisse und der tägliche Sog seiner verstummten Sektoren zählen hinzu,
   * Dämpfung zieht ab (kann negativ werden). Siehe resonanceShare() und isListener() in sim.ts.
   */
  fed: number;
  stats: CorpStats;
  /** KI: Resttage, in denen dieser Konzern nichts gegen den genannten Menschen unternimmt. */
  truce: Record<FactionId, number>;
  /** KI: Groll gegen den genannten Menschen nach Sabotage und Korruption. Klingt langsam ab. */
  grudge: Record<FactionId, number>;
  plan: RivalPlan | null;
  /** Tage bis zum nächsten Vorhaben. */
  planCooldown: number;
  /** Tag des letzten Stillhalteangebots. */
  lastOffer: number;
  /** Nur im Koop: das aktuelle Signal an die Verbündeten. */
  ping?: CoopPing | null;
  /** Nur im Koop: wie oft dieser Konzern nach seinem Fall zurückgeholt wurde (verteuert die nächste Rettung). */
  revived?: number;
}

/**
 * Der gemeinsame Spielstand: reines JSON, auf jedem Rechner einer Partie Bit für Bit gleich.
 * Hier steht nichts, was nur einen Betrachter angeht (Auswahl, Sprache, „schon gewertet“) und
 * kein übersetzter Text.
 */
export interface GameState {
  version: 6;
  /** Startwert der Partie (rng läuft von hier aus weiter). Mit Tag und Aufbau die Kennung eines Laufs. */
  seed: number;
  /** Kennung der Karte (maps.ts). Stammdaten der Karte stehen nicht im Spielstand, nur was sich ändert (sectors). */
  map: string;
  /** Wurden die Konzerne per Startwert auf die Hauptquartier-Plätze der Karte verteilt? */
  shuffleHq: boolean;
  /** Hauptquartier (Sektorkennung) je Konzern in dieser Partie. Steht auch als Sector.hq am Sektor. */
  hq: Record<FactionId, string>;
  mode: GameMode;
  /**
   * Koop: Die Menschen (humans) bilden ein Bündnis gegen das Kartell der KI-Konzerne. Nur im Modus multi
   * mit mindestens zwei Menschen und mindestens einem KI-Konzern. Regeln und Hilfsfunktionen: coop.ts.
   */
  coop: boolean;
  difficulty: Difficulty;
  rng: number;
  day: number;
  /** 0..100, für alle gemeinsam. Bei 100 endet das Spiel in der Konvergenz. */
  resonance: number;
  sectors: Sector[];
  corps: Record<FactionId, Corp>;
  /** Die Konzerne, die bei Spielbeginn von Menschen geführt wurden, in fester Reihenfolge. */
  humans: FactionId[];
  nextAgentId: number;
  /** Auflagen und Weltlagen gelten für die ganze Partie (Kennungen aus modifiers.ts). */
  mandates: string[];
  conditions: string[];
  /** Schlüssel der Tagesdirektive (JJJJ-MM-TT), falls diese Partie eine ist. */
  daily: string | null;
  log: LogEntry[];
  result: GameResult | null;
  /** Nur in einem Kampagnenkapitel: Ziele, Zähler und Merker des Szenarios (scenario.ts). Fehlt in freien Partien ganz. */
  scenario?: ScenarioState;
}

/** Ein Agent, der aus einem früheren Kapitel mitkommt. Reine Daten; scenario.ts prüft und begrenzt sie. */
export interface VeteranDef {
  name: string;
  cls: ClassId;
  level: number;
  stats: Record<Stat, number>;
  trait?: string;
}

/** Aufbau eines Szenarios: Kennung des Kapitels und was aus früheren Kapiteln mitkommt. */
export interface ScenarioSetup {
  /** Kennung des Kapitels (campaign.ts). Unbekannte Kennungen ergeben eine gewöhnliche Partie. */
  id: string;
  /** Die dauerhafte Entscheidung aus Kapitel 5: Der Vorstand hat den Pakt mit dem Unterton geschlossen. */
  pact?: boolean;
  /** Offene Posten aus den früheren Kapiteln (wie oft der Vorstand dem Unterton nachgegeben hat). */
  debt?: number;
  /** Veteran je von einem Menschen geführtem Konzern. */
  veterans?: Partial<Record<FactionId, VeteranDef>>;
}

/** Stand eines Ziels. Was das Ziel verlangt, steht im Kapitel (campaign.ts) unter derselben Kennung. */
export interface GoalState {
  id: string;
  /** Erfüllt (bei Zielen, die einen Zustand verlangen: im Augenblick erfüllt). */
  done: boolean;
  /** Endgültig verfehlt. */
  failed: boolean;
  /** Fortschritt in der Einheit des Ziels (Tage, Sektoren, Credits …). */
  n: number;
}

/**
 * Szenario im Spielstand: reine Zähler und Kennungen, kein Text. Regeln, Ziele und Ereignisse des Kapitels
 * sind Stammdaten (campaign.ts) und werden über id nachgeschlagen.
 */
export interface ScenarioState {
  id: string;
  /** Haupt- und Nebenziele in der Reihenfolge des Kapitels. */
  goals: GoalState[];
  /** Merker und Zähler des Kapitels (Entscheidungen, offene Posten …). */
  flags: Record<string, number>;
  /** Ausgelöste Einschnitte: Kennung → Tag des letzten Auslösens. */
  beats: Record<string, number>;
  /** Ereignisse, die noch zugestellt werden müssen (der Empfänger hatte gerade ein anderes offen). */
  queue: { corp: FactionId; event: string }[];
  pact: boolean;
  /** Offene Posten aus früheren Kapiteln. */
  debt: number;
  /** Warum das Kapitel verloren ging (Schlüsselteil für den Text), sonst null. */
  cause: string | null;
}

/** Aufbau einer Partie, drittes Argument von createGame. Alles ist optional. */
export interface GameSetup {
  /** Vorgabe: solo bei einem Menschen, sonst multi. */
  mode?: GameMode;
  /** Von Menschen geführte Konzerne. Vorgabe: nur dyna. Im Modus solo zählt der erste. */
  humans?: FactionId[];
  /** Doktrin je Konzern. */
  doctrines?: Partial<Record<FactionId, string>>;
  /** Doktrin für alle Menschen ohne eigenen Eintrag in doctrines. */
  doctrine?: string;
  mandates?: string[];
  conditions?: string[];
  /** Gilt, wenn createGame kein Schwierigkeitsgrad als zweites Argument übergeben wird. */
  difficulty?: Difficulty;
  /** Schlüssel der Tagesdirektive. */
  daily?: string | null;
  /** Kennung der Karte (maps.ts). Vorgabe und Rückfall für Unbekanntes: die Weltkarte (world). */
  map?: string;
  /** Zufällige Hauptquartiere: verteilt die vier Konzerne per Startwert auf die vier Plätze der Karte. */
  shuffleHq?: boolean;
  /** Koop: Bündnis der Menschen gegen die KI. Fehlt das Feld, gilt false. Wirkt nur mit 2–3 Menschen im Modus multi. */
  coop?: boolean;
  /** Kampagnenkapitel: eigene Startlage, Ziele und Ereignisse (scenario.ts). Fehlt das Feld, ist es eine freie Partie. */
  scenario?: ScenarioSetup;
}

/**
 * Alles, was ein Spieler tun kann. Reines JSON; corp ist der handelnde Konzern.
 * Einziger Eingang ist applyCommand() in commands.ts.
 */
export type Command =
  | { type: 'op'; corp: FactionId; agent: number; op: OpId; sector: string }
  /** agent ist die Kennung des Kandidaten, nicht sein Platz in der Liste: Die Liste kann sich bis zur Ausführung ändern. */
  | { type: 'recruit'; corp: FactionId; agent: number }
  | { type: 'directive'; corp: FactionId; id: DirectiveId }
  /** event ist die Kennung des offenen Ereignisses, damit eine verspätete Antwort kein anderes trifft. */
  | { type: 'event'; corp: FactionId; event: string; choice: number }
  /** Übergibt einen Konzern an die KI (Spieler fällt aus) oder zurück an einen Menschen. */
  | { type: 'control'; corp: FactionId; control: Control }
  /** Koop: überweist einem Verbündeten Credits und/oder Daten (ganze, nicht negative Beträge). */
  | { type: 'transfer'; corp: FactionId; to: FactionId; credits: number; data: number }
  /** Koop: setzt (oder löscht mit kind 'clear') das Signal an die Verbündeten. */
  | { type: 'ping'; corp: FactionId; sector: string; kind: PingKind | 'clear' }
  /** Koop: holt einen gefallenen Verbündeten zurück; corp zahlt. corp === ally: der Gefallene zahlt selbst. */
  | { type: 'revive'; corp: FactionId; ally: FactionId };
