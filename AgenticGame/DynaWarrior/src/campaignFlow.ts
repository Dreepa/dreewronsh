/**
 * Ablauf der Kampagne in der Oberfläche: Kapitelübersicht öffnen, Kapitel wählen und beginnen, vom
 * Kapitelende weiter zum nächsten, Abspann. Hier steht nur, was die Anzeige umschaltet; die Partie selbst
 * beginnt main.ts (start), gewertet wird in campaignLegacy.ts.
 */
import { CHAPTERS, chapterById, chapterSetup } from './game/campaign';
import { endingOfRun } from './game/campaignLegacy';
import { carryFor, chapterUnlocked, nextChapter } from './game/campaignProgress';
import { isUnlocked, type Profile } from './game/legacy';
import { DEFAULT_DOCTRINE } from './game/modifiers';
import { chapterOf } from './game/scenario';
import type { ChapterDef } from './game/scenarioKit';
import type { Difficulty, FactionId, GameSetup, GameState } from './game/types';
import type { CampaignUi } from './ui/campaignHud';

/** Anfangszustand der Kampagnenanzeige: das nächste offene Kapitel ist vorgewählt. */
export function newCampaignUi(profile: Profile): CampaignUi {
  return { chapter: nextChapter(profile.campaign).id, finish: null, credits: null };
}

/** Der Aufbau einer Solopartie für ein Kapitel: Übernahmen aus dem Profil, gewählte Schwierigkeit und Doktrin. */
export function soloChapterSetup(profile: Profile, ch: ChapterDef, difficulty: Difficulty, doctrine: string): GameSetup {
  const corp = ch.corps[0];
  return {
    ...chapterSetup(ch, 1, carryFor(profile.campaign, ch, corp)),
    difficulty,
    doctrine: isUnlocked(profile, doctrine) ? doctrine : DEFAULT_DOCTRINE,
  };
}

export interface CampaignEnv {
  /** Anzeigezustand der Kampagne und der offene Dialog. */
  ui: { campaign: CampaignUi; modal: string | null };
  profile(): Profile;
  state(): GameState;
  localCorp(): FactionId;
  /** Läuft gerade eine Netzpartie? Dann beginnt hier kein Solokapitel. */
  net(): boolean;
  /** Beginnt das Kapitel als Solopartie. */
  start(ch: ChapterDef): void;
}

/** Führt eine Aktion der Kampagne aus. Liefert true, wenn act dazugehört. */
export function campaignAction(act: string, arg: string, env: CampaignEnv): boolean {
  if (!act.startsWith('camp-')) return false;
  const { ui } = env;
  const camp = ui.campaign;
  switch (act) {
    case 'camp-open': {
      if (env.net()) break;
      // Vom Kapitelende aus steht das eben gespielte Kapitel vorn, sonst das nächste offene.
      const played = chapterOf(env.state());
      camp.chapter = played && env.state().result ? played.id : nextChapter(env.profile().campaign).id;
      camp.credits = null;
      ui.modal = 'campaign';
      break;
    }
    case 'camp-pick': {
      const ch = chapterById(arg);
      if (ch && chapterUnlocked(env.profile().campaign, ch)) camp.chapter = ch.id;
      break;
    }
    case 'camp-back':
      ui.modal = 'intro';
      break;
    case 'camp-start': {
      const ch = chapterById(arg || camp.chapter);
      if (!ch || env.net() || !chapterUnlocked(env.profile().campaign, ch)) break;
      camp.chapter = ch.id;
      env.start(ch);
      break;
    }
    case 'camp-credits': {
      const s = env.state();
      const ending = endingOfRun(s);
      if (!ending) break;
      camp.credits = { ending, unsigned: s.result?.reason === 'convergence', corp: env.localCorp() };
      ui.modal = 'credits';
      break;
    }
    case 'camp-credits-close':
      camp.credits = null;
      // Im Netz liegt darunter wieder das Kapitelende mit dem Weg zurück in die Lobby.
      if (env.net()) ui.modal = null;
      else {
        camp.chapter = CHAPTERS[CHAPTERS.length - 1].id;
        ui.modal = 'campaign';
      }
      break;
  }
  return true;
}
