/**
 * Kampagne in der Lobby: Kapitelwahl des Hosts und die Beschreibung des eingestellten Kapitels.
 * Eigene Datei, damit netHud.ts und campaignHud.ts einander nicht im Kreis einbinden.
 */
import { CHAPTERS, chapterById, chapterHumans } from '../game/campaign';
import { FACTIONS } from '../game/data';
import { mapOf } from '../game/maps';
import { goalTarget } from '../game/scenario';
import type { FactionId } from '../game/types';
import { fmtNum, listJoin, sectorName, t } from '../i18n';
import { mapPreview } from './mapPreview';
import { ABSORB_SHARE } from '../game/sim';
import type { GoalDef } from '../game/scenarioKit';

/** Was die Lobby-Ansicht (LobbyView in netHud.ts) für die Kampagne mitbringt. */
interface LobbyCampaign {
  isHost: boolean;
  campaign: string | null;
  chapters: string[];
  players: { corp: FactionId | null }[];
}

const attr = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Der Gegenspieler des eingestellten Kapitels. */
export const lobbyChapterFoe = (l: { campaign: string | null }): FactionId | null => chapterById(l.campaign)?.foe ?? null;

const corpName = (f: FactionId): string => `<b style="color:${FACTIONS[f].color}">${FACTIONS[f].name}</b>`;

/** Abschnitt der Lobby: Kapitel wählen (Host), Ziele und Regeln des Kapitels für die aktuelle Spielerzahl. */
export function lobbyChapter(l: LobbyCampaign): string {
  const ch = chapterById(l.campaign);
  if (!ch) return '';
  const humans = Math.max(2, Math.min(3, l.players.length));
  const map = mapOf(ch.map);
  const picks = CHAPTERS.map((c) => {
    const open = l.chapters.includes(c.id);
    return `
      <div class="pick mandate chap${c.id === ch.id ? ' sel' : ''}${l.isHost ? '' : ' fixed'}${open ? '' : ' locked'}" data-act="mp-chapter" data-arg="${c.id}"${l.isHost && open ? '' : ' disabled'}
        title="${attr(open ? t(`campaign.ch.${c.id}.focus`) : t('campaign.ui.lockedHint', { n: c.index }))}">
        <b>${c.index + 1} · ${open ? t(`campaign.ch.${c.id}.title`) : t('campaign.ui.locked')}</b>
      </div>`;
  }).join('');
  const label = (g: GoalDef): string => {
    const key = g.kind === 'resMax' || g.kind === 'quiet' ? `campaign.goal.${g.kind}.${g.side ? 'side' : 'main'}` : `campaign.goal.${g.kind}`;
    const sector = g.sector === 'bore' ? map.borehole : g.sector === 'foeHq' || g.kind === 'absorb' ? map.seats[ch.foe].sector : (g.sector ?? '');
    return t(key, {
      n: fmtNum(goalTarget(g, humans)), sector: sector ? sectorName({ id: sector }) : '', foe: FACTIONS[g.corp && g.corp !== 'foe' ? g.corp : ch.foe].name,
      lo: g.lo ?? 0, hi: g.hi ?? 100, share: ABSORB_SHARE,
    });
  };
  const goals = ch.goals.map((g) => `<div class="goal open${g.side ? ' side' : ''}"><i class="box"></i><span class="what">${label(g)}</span></div>`).join('');
  return `
    <h2><span>${t('campaign.lobby.chapter')}</span><small>${t('campaign.lobby.chapterHint')}</small></h2>
    <div class="picks c4 tight">${picks}</div>
    <div class="lobby-chapter" title="${attr(`${t('campaign.ui.rules.coop', { n: humans })} ${t('campaign.lobby.fixed')}
${t('campaign.lobby.credit')}`)}">
      <div class="lobby-map">
        ${mapPreview(map.id, false)}
        <div>
          <p><b>${t('campaign.ui.kicker', { n: ch.index + 1, map: map.name })} · ${t(`campaign.ch.${ch.id}.title`)}</b> ${t(`campaign.ch.${ch.id}.focus`)}</p>
          <div class="goals">${goals}</div>
        </div>
      </div>
      <p class="seats">${t('campaign.lobby.seats', { corps: listJoin(chapterHumans(ch, 3).map(corpName)), two: listJoin(chapterHumans(ch, 2).map(corpName)) })} ${t('campaign.ui.versus', { foe: corpName(ch.foe) })}</p>
      <p class="keys">${t('campaign.lobby.credit')}</p>
    </div>`;
}
