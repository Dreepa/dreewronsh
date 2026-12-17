# DynaWarrior – Steam-Integration (Technik)

Stand: November 2026. Dieses Dokument beschreibt, was an Steam-Anbindung im Projekt steckt, wie
die Oberfläche sie benutzt, was davon mit echtem Steam geprüft ist und was du vor einem Release
im Steamworks-Partnerbereich erledigen musst. Das Veröffentlichen selbst (Konto, Shopseite,
Upload) steht in `docs/STEAM.md`, der Netzcode in `docs/MULTIPLAYER.md`.

> **ACHTUNG – Platzhalter-App-ID 480.** Solange in `desktop/steam-config.cjs` die App-ID **480**
> steht, meldet sich das Spiel bei Steam als **"Spacewar"** an (Valves öffentliche Test-App).
> Freunde sehen "spielt Spacewar", Lobbys/Errungenschaften/Cloud gehören zu Spacewar. Das ist
> nur für die Entwicklung gedacht. **Vor dem Release die echte App-ID eintragen** – an genau
> dieser einen Stelle. Das Spiel schreibt bei jedem Start eine Warnung ins Log, und
> `steam.status()` meldet `devAppId: true`.

## 1. Überblick

| Was | Stand |
| --- | --- |
| Anmeldung bei Steam beim Programmstart, Spiel läuft auch ohne Steam | gebaut, mit echtem Steam geprüft |
| Steam-Lobby anlegen (Freunde / öffentlich / nur Einladung), Lobby-Daten für eine Spielliste | gebaut, mit echtem Steam geprüft |
| Freunde treten über Steam bei – ohne Portweiterleitung (Steam-P2P trägt das Relay-Protokoll) | gebaut; mit nachgebautem Steam vollständig getestet, mit echtem Steam nur im Selbstversuch (ein Konto) |
| Einladungsdialog (Overlay), "Spiel beitreten" in der Freundesliste, Start per `+connect_lobby` | gebaut; Aufrufe und Kommandozeile geprüft, die echte Einladung braucht ein zweites Konto |
| Rich Presence | gebaut, Aufruf mit echtem Steam geprüft |
| Errungenschaften und Statistiken | gebaut; Errungenschaften werden freigeschaltet, sobald eine Solopartie, eine Koop-Partie oder ein Kampagnenkapitel gewertet wird (`recordRun`/`recordCoopRun`/`recordCampaignRun` in `src/main.ts`); erst mit eigener App-ID sinnvoll prüfbar. Statistiken nutzt das Spiel nicht |
| Steam Cloud (Brücke lesen/schreiben/löschen) | gebaut; Lesen geprüft, Schreiben bewusst nicht gegen echtes Steam ausgeführt; **nicht** mit den Spielständen verdrahtet |
| Oberfläche ("Über Steam hosten", "Freunde einladen", Beitritt über Einladung/Freundesliste, "Zusätzlich per Adresse öffnen", Rich Presence) | verdrahtet in `src/multiplayer.ts` und `src/ui/netHud.ts`; mit echtem Steam ist der Weg des Hosts geprüft (Abschnitt 7) |

Bindung: **[steamworks.js](https://github.com/ceifa/steamworks.js) 0.4.0** (MIT, fertig gebautes
natives Modul, bringt `steam_api64.dll` mit). Es ist ein Community-Projekt, kein Valve-Produkt;
die letzte Veröffentlichung auf npm ist vom August 2024. Mit Electron 45 und Node 22 lädt und
läuft es (N-API, kein Neubau nötig).

### Dateien

| Datei | Inhalt |
| --- | --- |
| `desktop/steam-config.cjs` | **Die eine Stelle für die App-ID**, Schalter für Overlay und Neustart über Steam |
| `desktop/steam.cjs` | Steam-Dienst im Hauptprozess: Anmeldung, Lobby, Einladungen, P2P-Pakete, Rich Presence, Errungenschaften, Statistiken, Cloud. Kein Electron darin, damit Tests ihn direkt laden |
| `desktop/steam-framing.cjs` | Rahmung: Nachrichten in Pakete zerlegen, nummerieren, in Reihenfolge wieder zusammensetzen |
| `desktop/steam-link.cjs` | Verbindungen über Pakete: Zugang beim Host, Verbindung beim Gast |
| `desktop/host-session.cjs` | Die Hosting-Sitzung: ein Relay-Kern mit den Zugängen WebSocket und/oder Steam |
| `desktop/relay.cjs` | Relay, jetzt geteilt in `createRelayCore` (Lobby/Züge, kennt keine Sockets) und `createWebSocketListener`; `createRelay` ist weiterhin beides zusammen |
| `desktop/main.cjs`, `desktop/preload.cjs` | Start von Steam, geprüfte IPC-Brücke `window.dwDesktop.steam` |
| `src/net/steam.ts` | Typen der Brücke, `hostSteamLobby`, `joinSteamLobby`, `watchSteamJoinRequests`, Rich-Presence-Helfer |
| `src/net/steamTransport.ts` | `SteamTransport implements Transport` |
| `tests/net/steam.test.ts`, `tests/net/steamHarness.mjs` | 20 Tests mit nachgebautem Steam |
| `desktop/dev-achievements.mjs` | erzeugt die Errungenschaftsliste (`npm run steam:achievements`) |

## 2. Wie es funktioniert

### 2.1 Start und Rückfall

`desktop/main.cjs` ruft vor `app.whenReady()` `steam.init()` auf (synchron, rund 0,1 s). Das
ruft `steamworks.init(appId)`; die Bindung lässt danach selbst 30-mal pro Sekunde Steams
Rückrufe laufen (ein kurzer Aufruf, der den Hauptprozess nicht aufhält).

Scheitert die Anmeldung, **startet das Spiel ganz normal**. `steam.status()` nennt den Grund:

| `reason` | Bedeutung |
| --- | --- |
| `ok` | Steam steht zur Verfügung |
| `steam-not-running` | Steam-Client läuft nicht oder ist nicht installiert |
| `not-owned` | das angemeldete Konto besitzt das Spiel nicht |
| `module-missing` | die Bindung fehlt oder lässt sich nicht laden (z. B. anderes Betriebssystem) |
| `version-mismatch`, `init-failed` | sonstiger Fehler der Bindung; Text in `message` |
| `disabled` | abgeschaltet: `--dw-no-steam` oder Umgebungsvariable `DW_STEAM=0` |

Die Zuordnung zu `steam-not-running`/`not-owned` geschieht anhand des Fehlertexts der Bindung
und ist nur für `disabled` und "Steam läuft" mit echtem Steam geprüft (Steam auf diesem Rechner
zu beenden, kam nicht in Frage). Im Zweifel landet ein Fehler bei `init-failed` – das Verhalten
(Spiel läuft, alles Steam-Bezogene meldet `unavailable`) ist dasselbe.

Ohne Steam antwortet jede Funktion der Brücke mit
`{ ok: false, error: 'unavailable', reason, message }`. Hosten und Beitreten per Adresse
(`window.dwDesktop.host.*`, `Multiplayer.host()`/`join()` in `src/multiplayer.ts`) hängen nicht an Steam.

Nützlich in der Entwicklung: Wer **nicht** als "spielt Spacewar" erscheinen will, startet mit
`DW_STEAM=0` bzw. `npm run desktop:nosteam`.

### 2.2 Ein Relay, mehrere Zugänge

Der Lockstep verlangt, dass **alle** Nachrichten über **eine** Stelle laufen, die sie in **einer**
Reihenfolge verteilt. Diese Stelle ist weiterhin der Relay-Kern beim Host – neu ist nur, wie man
ihn erreicht:

```
                       ┌───────────────── Rechner des Hosts ─────────────────┐
 Gast (Steam)  ──P2P── │ Steam-Zugang ─┐                                      │
 Gast (Steam)  ──P2P── │ Steam-Zugang ─┼─►  Relay-Kern (Lobby, Plätze,        │
 Gast (Adresse) ──WS── │ WebSocket ────┤     Weiterreichen, EINE Reihenfolge) │
 Fenster des Hosts ─── │ lokal (IPC) ──┘                                      │
                       └──────────────────────────────────────────────────────┘
```

- `createRelayCore()` arbeitet auf "Links": `send(text)`, `close(code, reason)`, `address`. Der
  Kern weiß nicht, ob dahinter ein WebSocket, eine Steam-Sitzung oder das eigene Fenster steckt.
  Alle Prüfungen (Protokollversion, Build, Plätze, Ratenbegrenzung, Leerlauf-Timeout) gelten für
  jeden Zugang gleich.
- Das Fenster des Hosts spricht bei einer Steam-Lobby **direkt im Prozess** mit dem Kern (kein
  Port, keine Firewall-Frage).
- Öffnet der Host zusätzlich den Zugang per Adresse (`dwDesktop.host.start()`), landen beide
  Arten von Gästen in **derselben Lobby**. Das ist auch der Rückfall, wenn Steam bei einem
  Mitspieler streikt.
- `dwDesktop.host.stop()` und `steam.leave()` (als Host) beenden jeweils das **gesamte** Hosten –
  das Relay gehört zum Host, mit ihm endet die Partie für die Gäste (`host-left`), wie bisher.

### 2.3 Die Steam-Strecke

steamworks.js 0.4.0 bietet für Netzverkehr **nur das ältere Steam-P2P** an
(`sendP2PPacket`, `isP2PPacketAvailable`, `readP2PPacket`, `acceptP2PSession`, dazu die Rückrufe
`P2PSessionRequest` und `P2PSessionConnectFail`). Die neueren Schnittstellen
(Networking Sockets/Messages) gibt es in der Bindung nicht. Das ältere P2P reicht für unseren
Zweck: Steam baut die Verbindung selbst auf (NAT-Durchdringung) und leitet über eigene Server
um, wenn eine direkte Verbindung nicht klappt – **niemand muss einen Port weiterleiten**. Valve
führt diese Schnittstelle als veraltet; sie funktioniert, aber ein späterer Umstieg ist denkbar.
Er wäre auf `sendPacket()` und `pump()` in `desktop/steam.cjs` begrenzt.

Darauf setzt eine eigene, kleine Schicht auf (`steam-framing.cjs`, `steam-link.cjs`):

- **Zuverlässig:** Alle Pakete gehen mit `SendType.Reliable` hinaus.
- **Geordnet:** Jede Verbindung nummeriert ihre Pakete je Richtung fortlaufend. Der Empfänger
  liefert streng in dieser Reihenfolge aus, verwirft doppelte, hält vertauschte kurz zurück
  (bis 64 Pakete) und beendet die Verbindung, wenn sich eine Lücke nicht schließt. Steam ordnet
  zuverlässige Pakete zwar selbst – die Schicht verlässt sich aber nicht darauf.
- **Zerlegt:** Nachrichten über 60 000 Bytes werden in mehrere Pakete geteilt (größte
  Protokollnachricht: 262 144 Zeichen ≈ 786 kB = 14 Pakete). Steams Grenze liegt bei 1 MiB je
  zuverlässigem Paket; die kleineren Stücke sorgen dafür, dass ein großer Schnappschuss kleine
  Zugnachrichten nicht lange aufhält.
- **Verbindungen:** Der Gast schickt `OPEN` (gewürfelte Verbindungskennung + Lobby), der Host
  antwortet `ACCEPT`; am Ende steht ein `CLOSE` mit Code und Grund. Eine neue Verbindung
  desselben Spielers ersetzt die alte (Neustart, Wiederverbinden); Nachzügler einer alten
  Verbindung werden abgewiesen.
- **Nur Lobby-Mitglieder:** Der Host nimmt P2P-Sitzungen und Pakete ausschließlich von
  Mitgliedern seiner Steam-Lobby an, der Gast ausschließlich vom Besitzer der Lobby. Alles
  andere wird ungelesen verworfen – ohne Antwort.
- **Abholen der Pakete:** Die Bindung meldet eingehende Pakete nicht per Rückruf. Der Dienst
  fragt deshalb alle 10 ms nach – aber nur, solange eine Lobby besteht, und je Durchgang höchstens
  rund 6 ms lang.

Verlässt ein Gast die Steam-Lobby oder meldet Steam eine gescheiterte Sitzung, trennt der Host
ihn sofort (das Relay behandelt das wie einen Verbindungsabbruch: Platz bleibt 10 Minuten
reserviert). Verlässt der Host die Lobby, verabschiedet sein Relay alle (`host-left`); kommt
diese Nachricht nicht mehr an, beendet der Gast die Verbindung nach 1,5 s selbst.

### 2.4 Was steamworks.js 0.4.0 NICHT kann (und was daraus folgt)

| Fehlt in der Bindung | Folge |
| --- | --- |
| Networking Sockets / Networking Messages | älteres P2P, siehe oben |
| Freundesliste, Namen und Avatare anderer Spieler | Die Brücke kennt von Mitgliedern nur die SteamID. Namen kommen wie bisher aus der Lobby des Relays (jeder meldet sich mit einem Namen an – als Vorgabe bietet sich `status.name` an) |
| Lobby-Art nachträglich ändern, Besitz übertragen | Die Art (Freunde/öffentlich/privat) steht beim Anlegen fest |
| Filter für die Lobby-Suche | `listLobbies()` holt Steams Standardliste und filtert selbst nach dem Kennzeichen `dw=1` (mit der Test-App 480 stehen fremde Lobbys in der Liste, und Steam liefert höchstens 50) |
| Rückruf "Overlay geöffnet" | Das Spiel kann nicht automatisch pausieren, wenn Shift+Tab gedrückt wird |
| Rückruf für Beitritt per Rich-Presence-`connect` | Beitritt läuft über die Lobby (Einladung / "Spiel beitreten"), das ist der übliche Weg |
| P2P-Sitzung gezielt schließen, Sitzungszustand abfragen | Sitzungen laufen bei Steam von selbst aus; Verbindungsende erkennt unsere Schicht über `CLOSE`, Lobby-Austritt, Fehler-Rückruf und den Ping des Protokolls (12 s) |
| Gleitkomma-Statistiken, Bestenlisten | nur ganzzahlige Statistiken |
| Sauberes Abmelden (`SteamAPI_Shutdown`) | Steam merkt das Ende am Prozessende |

## 3. Die Brücke `window.dwDesktop.steam`

Typen und Kommentare: `src/net/steam.ts` (`SteamBridge`). Alle Funktionen liefern ein Promise
(außer `send` und `onEvent`); alle Argumente werden im Preload **und** im Hauptprozess geprüft.
SteamIDs und Lobby-Kennungen sind Dezimaltext. `contextIsolation` und `sandbox` bleiben an.

| Funktion | Ergebnis |
| --- | --- |
| `status()` | `{ available, reason, message, appId, devAppId, steamId, name, overlay, cloud: { account, app }, lobbyId, role }` |
| `createLobby({ build, type?, maxPlayers? })` | `{ ok, lobbyId, hostKey, type, maxPlayers, existing }` – `type`: `friends` (Vorgabe), `public`, `private`; `maxPlayers` 2–4 |
| `joinLobby(lobbyId)` | `{ ok, lobby: SteamLobbyInfo, existing }` |
| `leave()` | `{ ok: true }` – als Host endet das Hosten insgesamt |
| `lobby()` | `{ ok, lobby }` mit `role`, `type`, `ownerId`, `hostGone`, `memberLimit`, `members[{ steamId, isOwner, isSelf }]`, `meta` |
| `listLobbies()` | `{ ok, lobbies[{ lobbyId, members, memberLimit, meta }] }` |
| `invite()` | öffnet Steams Einladungsdialog; `{ ok, overlay }` |
| `takePendingJoin()` | Lobby-Kennung eines offenen Beitrittswunschs oder `null` (genau einmal) |
| `connect()` / `disconnect(channel)` / `send(channel, text)` | Verbindung zum Relay der Lobby – benutzt `SteamTransport`, nicht die Oberfläche |
| `onEvent(fn)` | Ereignisse: `message`, `closed` (für `SteamTransport`), `join-requested`, `lobby`, `steam-connection`; liefert die Abmeldefunktion |
| `setRichPresence(entries \| null)` | setzt Schlüssel (`null` als Wert löscht einen, `null` als Argument alle) |
| `unlockAchievement(apiName)` | `{ ok, unlocked, already }` – `unlocked: false`: Steam kennt den Namen nicht |
| `hasAchievement(apiName)` | `{ ok, unlocked }` |
| `setStat(apiName, value)` / `getStat(apiName)` | ganzzahlig; `{ ok, stored }` / `{ ok, value }` |
| `cloud.list()` / `cloud.read(name)` / `cloud.write(name, content)` / `cloud.remove(name)` | Dateinamen: Kleinbuchstaben, Ziffern, `_ . -`, höchstens 64 Zeichen; Inhalt höchstens 4 MiB Text |

Fehler haben die Form `{ ok: false, error, message }` mit `error` aus: `unavailable`,
`bad-argument`, `busy`, `in-lobby`, `hosting`, `no-lobby`, `not-dynawarrior`, `no-host`,
`cancelled`, `connect-failed`, `cloud-disabled`, `steam-failed`.

**Lobby-Daten** (`meta`, vom Host veröffentlicht, Grundlage einer späteren Spielliste):
`isDynaWarrior`, `protocol`, `build`, `version`, `players` (belegte Plätze), `maxPlayers`,
`phase` (`lobby`/`game` – läuft die Partie schon?), `host` (Anzeigename). Bei Steam liegen sie
unter den Schlüsseln `dw`, `protocol`, `build`, `version`, `players`, `max_players`, `phase`,
`host` (Steam speichert Schlüssel in Kleinbuchstaben). Der Dienst hält `players` und `phase`
aktuell. **Diese Werte stammen von fremden Rechnern:** nur als Text anzeigen
(`textContent`/`escapeHtml`), nie als HTML einsetzen.

## 4. Wie die Oberfläche Steam benutzt

**Die Oberfläche ist verdrahtet.** Die Steuerung `Multiplayer` in `src/multiplayer.ts` fragt beim
Start einmal den Status ab (`initSteam`), hört auf Beitrittswünsche (`onJoinRequest`, mit
Rückfrage, wenn der Spieler gerade etwas anderes tut), hostet über Steam (`hostSteam`), tritt bei
(`joinSteam`), öffnet den Einladungsdialog (`inviteFriends`), macht die Steam-Lobby zusätzlich per
Adresse erreichbar (`openAddress`) und setzt die Rich Presence (`lobbyPresence`, `gamePresence`).
Die Dialoge stehen in `src/ui/netHud.ts`. Die Abschnitte unten zeigen die Bausteine aus `src/net`
(`import { … } from './net'`), die sie dafür benutzt – als Nachschlagewerk und für alles, was
später dazukommt (Spielliste). `Lobby` und `LockstepSession` verhalten sich über Steam genauso
wie über eine Adresse; der Lobby-Bildschirm ist derselbe.

### 4.1 Beim Programmstart

```ts
import { getSteamBridge, getSteamStatus, watchSteamJoinRequests } from './net';

const steam = getSteamBridge();               // null im Browser
const status = await getSteamStatus(steam);   // wirft nie
// status.available === false  ->  Steam-Knöpfe ausblenden oder mit Grund (status.reason) ausgrauen.
// status.name                 ->  Vorgabe für den Spielernamen.

if (steam && status.available) {
  // Einladung angenommen / "Spiel beitreten" in der Freundesliste – auch wenn Steam das Spiel
  // dafür gerade erst gestartet hat. Jeder Wunsch wird genau einmal gemeldet.
  watchSteamJoinRequests(steam, (lobbyId) => joinViaSteam(lobbyId));
}
```

Kommt ein Beitrittswunsch, während der Spieler schon in einer Partie ist: nachfragen, dann die
laufende Partie verlassen (`lobby.leave()`, bei Steam zusätzlich `steam.leave()`, als Host per
Adresse `dwDesktop.host.stop()`) und beitreten.

### 4.2 Über Steam hosten

```ts
import { hostSteamLobby, LobbyError, steamPresenceLobby, setSteamPresence } from './net';

try {
  const { lobby, lobbyId, hostKey, maxPlayers, existing } = await hostSteamLobby({
    steam, name: playerName, build: BUILD,
    type: friendsOnly ? 'friends' : 'public',   // 'private' = nur per Einladung
    maxPlayers: 4,
  });
  showLobbyScreen(lobby);                        // derselbe Bildschirm wie beim Hosten per Adresse
  lobby.on((e) => {
    if (e.type === 'change') {
      const players = e.view.slots.filter((s) => s !== null).length;
      void setSteamPresence(steamPresenceLobby(players, maxPlayers, lobbyId));
    }
  });
} catch (err) {
  // LobbyError('connection', 'steam <code>: …')  ->  Meldung zeigen, Hosten per Adresse anbieten.
}
```

- Knopf **"Freunde einladen"**: `await steam.invite()`. Ist `overlay` im Ergebnis `false`
  (Overlay abgeschaltet), erscheint nichts – dann den Hinweis zeigen: "In der Steam-Freundesliste
  Rechtsklick auf den Freund → Zum Spiel einladen". Bei den Lobby-Arten `friends` und `public`
  sehen Freunde außerdem von sich aus "Spiel beitreten".
- Optional **zusätzlich per Adresse erreichbar** machen (Mitspieler ohne Steam, LAN):
  `await window.dwDesktop.host.start()` – gleiche Lobby, die Adressen wie gehabt anzeigen.
- `hostKey` weist diesen Rechner beim Relay als Host aus; die Steuerung bewahrt ihn mit der
  Platzkarte auf. `existing: true` heißt: Die Steam-Lobby bestand schon (Fenster neu geladen,
  das Relay lief im Hauptprozess weiter) – `hostSteamLobby({ …, resume })` führt dann als Host
  zurück in die laufende Partie.
- Scheitert die Anmeldung beim Relay, räumt `hostSteamLobby` nur auf, was es selbst angelegt hat:
  Eine Lobby, die schon bestand, bleibt mit ihrem Relay und allen Mitspielern bestehen
  (`steam.leave()` würde als Host das Hosten für alle beenden).
- **Nach der Schlussbilanz zurück in die Lobby:** `lobby.reopen()` (nur Host). Alle bleiben
  verbunden und behalten ihre Plätze, die Steam-Lobby meldet wieder `phase: lobby`.
- **Beenden:** `lobby.leave()`, danach `await steam.leave()` (beendet das Hosten; Gäste erhalten
  `host-left`) und `setSteamPresence(null)`.

### 4.3 Über Steam beitreten

```ts
import { joinSteamLobby, LobbyError } from './net';

async function joinViaSteam(lobbyId: string) {
  try {
    const { lobby, info } = await joinSteamLobby({ steam, lobbyId, name: playerName, build: BUILD });
    showLobbyScreen(lobby);
  } catch (err) {
    // err instanceof LobbyError – err.reason:
    //   'build' / 'protocol'  andere Spielversion (schon anhand der Lobby-Daten erkannt)
    //   'full', 'in-progress', 'no-host', …  Absage des Relays, wie beim Beitritt per Adresse
    //   'connection'          Steam-Fehler; err.message enthält z. B. 'steam connect-failed',
    //                         'steam no-host' (Host ist weg), 'steam not-dynawarrior'
    //   'timeout'
    // Meldung zeigen und den Beitritt per Adresse anbieten (4.4).
  }
}
```

`joinSteamLobby` verlässt die Steam-Lobby bei einem Fehlschlag selbst wieder. Nach dem Ende
einer Partie (`closed`-Ereignis der Lobby mit `host-left`, `kicked`, `left` …) ruft die
Oberfläche `steam.leave()` auf.

**Verbindungsabbruch während der Partie:** wie in `docs/MULTIPLAYER.md` 2.6 – auf `closed` mit
`connection-lost` hin `lobby.reconnect()` (ein paar Versuche). Der Gast ist dabei noch in der
Steam-Lobby; der `SteamTransport` baut einfach eine neue P2P-Verbindung auf.
**Nach einem Neustart des Spiels:** `lobby.resumeInfo` und die `lobbyId` aufbewahren, dann
`joinSteamLobby({ …, resume })`.

**Spielliste (später):** `steam.listLobbies()` liefert offene öffentliche DynaWarrior-Lobbys mit
`meta` (Build, Spielerzahl, läuft schon?). Einträge mit anderem `build` oder `phase: 'game'`
ausgrauen. Verlässlich wird die Liste erst mit eigener App-ID.

### 4.4 Rückfall: Beitritt per Adresse

Unverändert und ohne Steam: `window.dwDesktop.host.start(port)` startet das Relay, eine `Lobby`
mit `WebSocketTransport` meldet sich an (`Multiplayer.host()` und `join()`, siehe
`docs/MULTIPLAYER.md`). So ist das Menü aufgebaut:

1. Steam verfügbar → "Über Steam hosten" / "Freunde einladen" / Beitritt über die Freundesliste.
2. Immer vorhanden → "Per Adresse hosten" / "Adresse eingeben" (LAN, VPN, Portweiterleitung).
3. Klappt die Steam-Verbindung bei einem einzelnen Mitspieler nicht (`steam connect-failed`),
   kann der Host zusätzlich `dwDesktop.host.start()` aufrufen und diesem Mitspieler die Adresse
   geben – er landet in derselben Lobby.

### 4.5 Rich Presence, Errungenschaften

```ts
import { setSteamPresence, steamPresenceGame, unlockSteamAchievement } from './net';

// Bei Tageswechsel (nur wenn sich der Text ändert):
void setSteamPresence(steamPresenceGame(state.day, corpName));   // "Day 143 — Executive Board"
// Beim Verlassen ins Hauptmenü:
void setSteamPresence(null);
// Wenn das Spiel einen Vermerk vergibt (Kennung aus src/game/legacy.ts):
void unlockSteamAchievement(def.id);
```

Alle drei Helfer werfen nie und tun ohne Steam nichts. So ist es verdrahtet: `main.ts` ruft bei
jedem Tageswechsel `mp.gamePresence(...)` (die Steuerung drosselt auf höchstens alle 15 s) und am
Titelbild `mp.clearPresence()`; `recordRun()` in `main.ts` gibt jeden neu verdienten Vermerk einer
gewerteten Solopartie an `unlockSteamAchievement`. Mehrspielerpartien werden nicht gewertet und
schalten daher nichts frei.

Noch offen: Vermerke, die ohne Steam (oder vor dem Anlegen in Steamworks) verdient wurden, werden
nicht nachgeholt. Dafür müsste das Spiel beim Start einmal alle Vermerke aus dem Profil an
`unlockSteamAchievement` geben – ein paar Zeilen, aber erst mit eigener App-ID prüfbar.

## 5. App-ID, `steam_appid.txt`, Start über Steam

- **App-ID:** nur in `desktop/steam-config.cjs` (`appId`). Sie wird beim Start an
  `steamworks.init(appId)` übergeben.
- **`steam_appid.txt`:** wird **nicht** gebraucht und vom Projekt nirgends angelegt. Die Datei
  ist ein Entwicklungsbehelf des Steamworks SDK und **darf nicht im Steam-Depot liegen**. Als
  Sicherung schließt die Paketierung sie aus (`"!**/steam_appid.txt"` in `package.json`); in
  `release/` liegt keine.
- **Start außerhalb von Steam:** Mit der echten App-ID kannst du in `steam-config.cjs`
  `restartThroughSteam: true` setzen. Dann beendet sich ein direkt gestartetes Spiel und Steam
  startet es neu (`SteamAPI_RestartAppIfNecessary`) – das ist zugleich der einfache Schutz davor,
  dass jemand die .exe ohne Steam weitergibt. Mit 480 ist der Schalter wirkungslos und
  **ungeprüft**; vor dem Einschalten mit der echten ID testen.
- **Overlay:** `overlay: true` in `steam-config.cjs` ruft `electronEnableSteamOverlay()` auf.
  Das setzt die Chromium-Schalter `in-process-gpu` und `disable-direct-composition` und lässt
  das Fenster laufend neu zeichnen. Auf diesem Rechner startet und zeichnet das Spiel damit
  normal (Entwicklungs- und gepackter Build). **Ob das Overlay selbst sichtbar erscheint und
  bedienbar ist, wurde nicht geprüft** – das muss ein Mensch am Bildschirm tun (Shift+Tab, siehe
  Abschnitt 8). Macht das Overlay auf einem Rechner Ärger: `--dw-no-overlay` bzw.
  `DW_STEAM_OVERLAY=0` schaltet es ab, ohne Steam sonst zu berühren.

## 6. Paketierung

`npm run dist:win` läuft unverändert durch. In `package.json` (`build`):

- `asarUnpack: ["node_modules/steamworks.js/dist/**"]` – das native Modul und
  `steam_api64.dll` liegen entpackt unter
  `release/win-unpacked/resources/app.asar.unpacked/node_modules/steamworks.js/dist/win64/`.
  Windows kann DLLs nicht aus dem asar-Archiv laden; Electron leitet `require` selbst dorthin um.
- Die Linux- und macOS-Dateien der Bindung, die `.lib` und Typdateien werden nicht mit
  eingepackt.
- `steam_api64.dll` ist die weiterverteilbare Bibliothek aus dem Steamworks SDK. Sie gehört ins
  Depot (der Ordner `resources/app.asar.unpacked` muss vollständig mit hochgeladen werden).

Geprüft: Die gepackte `DynaWarrior.exe` meldet sich bei Steam an, legt eine Lobby an und
bedient die Brücke (siehe Abschnitt 7).

## 7. Was geprüft ist – und womit

### 7.1 Mit echtem Steam auf diesem Rechner (App 480, **ein** Konto)

| Geprüft | Ergebnis |
| --- | --- |
| Anmeldung, angemeldeter Benutzer (SteamID, Name), Dauer | ja – Entwicklungs- und gepackter Build, rund 0,1 s |
| Lobby anlegen (`friends`, `public`, `private`), Mitgliederliste, Besitzer | ja |
| Lobby-Daten schreiben und lesen (eigene Lobby und über die Lobby-Liste) | ja – dabei fiel auf, dass Steam Schlüssel klein schreibt (daher `max_players`) |
| Host-Fenster ↔ Relay-Kern über die Brücke (`hello` → `welcome`, `ping` → `pong`) | ja, auch im gepackten Build |
| Rich Presence setzen und löschen | Aufruf gelingt (wie Freunde es sehen: nicht prüfbar mit einem Konto) |
| Einladungsdialog | Aufruf stürzt nicht ab, Spiel läuft weiter; **ob der Dialog sichtbar war, ist nicht geprüft** |
| Errungenschaft/Statistik mit unbekanntem Namen | sauberes `unlocked: false` / `value: null` (bewusst nichts an Spacewars echten Errungenschaften verändert) |
| Cloud: Status, Liste, Lesen einer fehlenden Datei | ja. **Schreiben/Löschen bewusst nicht ausgeführt** (hätte Daten im Konto verändert) |
| `+connect_lobby <id>` beim Start und bei einer zweiten Instanz | ja (Argument von Hand übergeben) → `takePendingJoin()` bzw. Ereignis `join-requested` |
| Spiel ohne Steam (`--dw-no-steam`) | startet, alles Steam-Bezogene `unavailable`, Hosten per Adresse geht |
| **Relay über echtes Steam-P2P im Selbstversuch:** Steam stellt Pakete an die eigene SteamID zu. Host-Zugang, Gast-Verbindung und Relay-Kern liefen in einem Prozess, jedes Paket ging durch `sendP2PPacket`/`readP2PPacket` | Anmeldung am Relay, 200 Pings mit Antworten in richtiger Reihenfolge, Chat, 32-kB-Nachricht, Abschied `host-left`; dazu Nachrichten bis 786 kB (14 Pakete zu 60 kB) unverändert hin und zurück |

### 7.2 Nur mit nachgebautem Steam (`tests/net/steam.test.ts`, 20 Tests)

Dazu gehört seit dem Aufräumen: erneuter Einstieg des Hosts in seine bestehende Lobby (ein
Fehlschlag beendet das Hosten nicht), `reopen` (zurück in die Lobby für Steam-Gast und Gast per
Adresse, zweite Partie) und Beenden mit sofortigem Neustart des WebSocket-Zugangs auf demselben Port.

Das nachgebaute Steam bildet mehrere Konten in einem Prozess nach (Lobbys mit Beitritt/Austritt
und Besitzerwechsel, zuverlässige geordnete P2P-Pakete mit Sitzungsanfrage, Rückrufe). Darüber
laufen die **echten** Module (Dienst, Verbindungsschicht, Rahmung, Hosting-Sitzung, Relay-Kern,
`SteamTransport`, `Lobby`, `LockstepSession`):

- Rahmung: große Nachrichten, vertauschte und doppelte Pakete, Lücken, verstümmelte Pakete.
- Verbindungsschicht: Aufbau, Nicht-Mitglieder, falsche Lobby, Ersatz einer alten Verbindung,
  Absagen, Abbruch.
- Der große Ablauf des Relay-Tests über Steam: hosten, beitreten, Absagen (`build`, `full`,
  `in-progress`), Einstellungen, Chat, Start, **100 Züge im Gleichlauf zu viert – drei über
  Steam, einer gleichzeitig per WebSocket am selben Relay** –, Pause, gescheiterte P2P-Sitzung
  mit Austragen und Rückkehr (Schnappschuss in mehreren Paketen), Neustart eines Gastes,
  Austritt aus der Steam-Lobby, Ende durch den Host.
- Beitrittswünsche (Kaltstart und laufendes Spiel) genau einmal, Lobby-Liste, Rich Presence,
  Errungenschaften, Statistiken, Cloud, Prüfung aller Argumente, Verhalten ohne Steam.

Die bestehenden 41 Tests in `tests/net.test.ts` (WebSocket-Weg) laufen unverändert durch.

### 7.3 NICHT geprüft – dafür braucht es ein zweites Konto oder die echte App-ID

- Ein zweiter echter Spieler tritt bei; **Aufbau einer P2P-Sitzung zwischen zwei Konten** und
  zwei Netzen (NAT, Umweg über Steams Server), Laufzeiten in der Praxis.
- Einladung verschicken und annehmen, "Spiel beitreten" in der Freundesliste, der Rückruf
  `GameLobbyJoinRequested` aus echtem Steam.
- Kaltstart per Einladung: Mit 480 startet Steam dafür **Spacewar**, nicht DynaWarrior – das
  geht erst mit eigener App-ID und über Steam installiertem Spiel.
- Sichtbarkeit und Bedienung des Overlays; Rich Presence aus Sicht eines Freundes;
  `steam_display`-Texte (brauchen die Übersetzungstabelle, Abschnitt 9.4).
- Errungenschaften/Statistiken wirklich freischalten, Cloud schreiben.
- Die Fehlergründe `steam-not-running` und `not-owned` mit echtem Steam; `restartThroughSteam`.
- Zwei Fenster auf einem PC mit demselben Konto können sich **nicht** über Steam verbinden
  (beide wären dieselbe SteamID). Für den Test auf einem PC weiter die Adresse `127.0.0.1` nehmen.

## 8. Testanleitung für zwei Personen (du und ein Freund)

Voraussetzungen: zwei PCs, zwei Steam-Konten, die miteinander befreundet sind; auf beiden läuft
der Steam-Client. Spacewar (480) besitzt jedes Konto automatisch. Beide brauchen **denselben
Stand** des Spiels.

**Mit der Oberfläche (der normale Weg):** beide starten denselben Stand des Spiels – das
gepackte `release/DynaWarrior-…-win-x64.zip` oder `npm run desktop:dev`. Du: Mehrspieler → "Über
Steam hosten" → in der Lobby "Freunde einladen". Freund: Einladung in Steam annehmen oder in der
Freundesliste "Spiel beitreten". Dann Konzern wählen, bereit melden, starten; eine Partie spielen,
beim Freund kurz das Netz trennen (nach 20 s übernimmt die KI, nach dem Wiederverbinden ist er
zurück), nach der Schlussbilanz "Zurück zur Lobby", am Ende "Lobby verlassen". Gegenprobe: in der
Lobby "Zusätzlich per Adresse öffnen" und den Freund im selben Netz/VPN per Adresse beitreten
lassen. **Bitte notieren:** Erschien das Overlay beim Einladen? Kam die Verbindung zustande, und
wie lange dauerte es? Welche Laufzeit zeigt die Spielerleiste? Der Kaltstart per Einladung (Spiel
läuft beim Freund noch nicht) lässt sich erst mit eigener App-ID und über Steam installiertem
Spiel prüfen.

**Zur Fehlersuche ohne Oberfläche (Entwicklermodus, Konsole):** beide brauchen das Projekt und
Node. Jeweils `npm install`, dann `npm run desktop:dev`; **F12** öffnet die Konsole.

1. Beide, Konsole:

   ```js
   const net = await import('/src/net/index.ts');
   const steam = net.getSteamBridge();
   await steam.status()      // erwartet: available: true, name: euer Steam-Name, devAppId: true
   steam.onEvent((e) => e.type !== 'message' && console.log('Steam', e));
   ```
   In der Freundesliste des jeweils anderen steht jetzt "spielt Spacewar".
2. Freund (Gast), Konsole – wartet auf die Einladung:

   ```js
   net.watchSteamJoinRequests(steam, async (lobbyId) => {
     window.joined = await net.joinSteamLobby({ steam, lobbyId, name: 'Gast', build: 'dev' });
     joined.lobby.on((e) => console.log('Lobby', e));
     joined.lobby.setReady(true);
     console.log('BEIGETRETEN', joined.info);
   });
   ```
3. Du (Host), Konsole:

   ```js
   window.h = await net.hostSteamLobby({ steam, name: 'Host', build: 'dev', type: 'friends' });
   h.lobby.on((e) => console.log('Lobby', e));
   await steam.invite()      // Einladungsdialog im Overlay; Freund auswählen
   ```
   Erscheint kein Dialog: in der Steam-Freundesliste Rechtsklick auf den Freund →
   "Zum Spiel einladen". **Notieren: Erschien das Overlay? Ließ es sich bedienen (Shift+Tab)?**
4. Freund: Einladung in Steam annehmen (oder in der Freundesliste beim Host "Spiel beitreten").
   Erwartet: beim Freund `BEIGETRETEN`, bei beiden `Lobby`-Ereignisse mit zwei Plätzen.
   Scheitert es, steht der Grund in der Konsole (`steam connect-failed` = die P2P-Sitzung kam
   nicht zustande) – bitte samt Uhrzeit notieren.
5. Du: `h.lobby.start()`. Danach **beide** dieselbe Mini-Simulation wie in
   `docs/MULTIPLAYER.md` Abschnitt 5, Schritt 4 (beim Host `h.lobby.createSession(…)`, beim
   Freund `joined.lobby.createSession(…)`), dann Schritt 5 (`s.issue(5)`, Pause, absichtliche
   Abweichung). Erwartet: gleicher Zustand auf beiden Seiten; `s.transport`-Laufzeit mit
   `h.lobby.transport.stats()` ansehen (`rttMs`).
6. Abbruch testen: Freund zieht kurz das Netzwerkkabel bzw. schaltet WLAN aus → beim Host
   `peer … connected: false`, nach 20 s `dropped`. Netz wieder an, Freund:
   `await joined.lobby.reconnect()` → `rejoined`, `resync`.
7. Ende: Du `h.lobby.leave(); await steam.leave()` → beim Freund `closed` mit `host-left`.
   Freund: `await steam.leave()`.
8. Gegenprobe Rückfall: Du hostest erneut über Steam und rufst zusätzlich
   `await net.getDesktopBridge().host.start()` auf; der Freund tritt im selben Netz/VPN über
   Mehrspieler → Adresse bei – gleiche Lobby.

Hinweis: Speichert jemand währenddessen eine Quelldatei, lädt Vite das Fenster neu; die
Verbindung des Fensters wird dann geschlossen und die Konsolenvariablen sind weg.

## 9. Was du in Steamworks erledigen musst

Menünamen im Partnerbereich ändern sich gelegentlich; verbindlich ist die aktuelle
Steamworks-Dokumentation.

### 9.1 App-ID und Depot

1. App-ID in `desktop/steam-config.cjs` eintragen (`appId`), neu bauen (`npm run dist:win`).
2. Depot wie in `docs/STEAM.md` 2.4: Inhalt ist `release/win-unpacked/` **vollständig**,
   einschließlich `resources/app.asar.unpacked/`. Keine `steam_appid.txt` im Depot.
3. Startoption: `DynaWarrior.exe` (Windows, 64 Bit), keine Argumente. Steam hängt
   `+connect_lobby <id>` bei Einladungen selbst an.
4. Solange die App nicht veröffentlicht ist, können sich nur Konten anmelden, die sie besitzen
   (dein Entwicklerkonto, Tester mit Schlüssel). Bei allen anderen meldet das Spiel
   "Steam nicht verfügbar" und läuft ohne Steam.
5. Optional `restartThroughSteam: true` – erst nach einem Test über Steam.

### 9.2 Mehrspieler

- Für Lobbys und P2P ist nach heutigem Kenntnisstand keine besondere Einstellung nötig; beides
  steht jeder App zur Verfügung. Bitte in der Steamworks-Dokumentation zu "Matchmaking & Lobbies"
  und "Steam Networking" gegenprüfen.
- Auf der Shopseite die passenden Merkmale ankreuzen (Online-Mehrspieler, ggf. LAN), sonst
  lehnt die Prüfung den Build oder die Seite ab.
- Vor dem Release die Anleitung aus Abschnitt 8 **mit der echten App-ID** und zwei Konten
  durchspielen, einschließlich Kaltstart per Einladung.

### 9.3 Errungenschaften

Errungenschaften existieren bei Steam erst, wenn sie im Partnerbereich **angelegt und
veröffentlicht** sind. Vorher antwortet `unlockAchievement` mit `unlocked: false`.

- **API-Name = Kennung im Spiel** (linke Spalte unten), unverändert.
- Je Errungenschaft: Anzeigename, Beschreibung, "verborgen" ja/nein und **zwei Symbole**
  (erreicht / nicht erreicht; Format siehe Steamworks-Dokumentation). Die Symbole fehlen noch.
- Übersetzungen (Englisch, Deutsch) lassen sich im Partnerbereich je Sprache eintragen oder als
  Datei einspielen.
- Danach "Veröffentlichen" nicht vergessen – Änderungen an Errungenschaften wirken erst dann.
- Das Spiel ruft `unlockSteamAchievement(id)` für jeden neu verdienten Vermerk auf, sobald eine
  Solopartie gewertet wird (`recordRun` in `src/main.ts`, Abschnitt 4.5). Früher verdiente
  Vermerke werden nicht nachgeholt.
- Statistiken verwendet das Spiel derzeit nicht. Wer welche will (z. B. gewonnene Partien),
  legt sie in Steamworks als ganzzahlig an und ruft `steam.setStat(name, wert)`.

Die Liste stammt aus `src/game/legacy.ts`, `coopLegacy.ts`, `campaignLegacy.ts` und den Sprachdateien und lässt sich jederzeit neu
erzeugen: `npm run steam:achievements` (bzw. `-- --json`). Zahlen in den Beschreibungen kommen
aus den Schwellen im Code – **nach Änderungen an der Balance neu erzeugen und in Steamworks
nachziehen.**

**72 Errungenschaften** (Stand der Erzeugung: November 2026; vier gehören zum Koop-Modus und stehen in `src/game/coopLegacy.ts`, die letzten zehn zur Kampagne in `src/game/campaignLegacy.ts`):

| API-Name | Verborgen | Name (en) | Beschreibung (en) | Name (de) | Beschreibung (de) |
| --- | --- | --- | --- | --- | --- |
| `first_dominion` | nein | Controlling Interest | Achieve dominion. | Beherrschende Stellung | Erreiche das Dominion. |
| `first_convergence` | nein | Settled in Full | End a run in convergence. The books balance. | Vollständig beglichen | Beende eine Partie in der Konvergenz. Die Bücher gehen auf. |
| `end_bankrupt` | nein | Orderly Liquidation | Go bankrupt. The office chairs have to be stored somewhere. | Geordnete Abwicklung | Geh bankrott. Irgendwo müssen die Bürostühle ja gelagert werden. |
| `end_takeover` | nein | Integrated into the Acquirer's Structure | Lose your headquarters to a rival. | In die Struktur des Erwerbers integriert | Verliere dein Hauptquartier an einen Rivalen. |
| `end_all` | nein | Full Disclosure | See every way a board meeting can end: dominion, convergence, liquidation and takeover. | Vollständige Offenlegung | Erlebe jedes Ende einer Vorstandssitzung: Dominion, Konvergenz, Liquidation und Übernahme. |
| `win_board` | nein | Minutes Approved | Achieve dominion under the doctrine “Board Consensus”. | Protokoll genehmigt | Erreiche das Dominion mit der Doktrin „Vorstandskonsens“. |
| `win_ledger` | nein | Paper Profit | Achieve dominion under the doctrine “The Long Ledger”. | Buchgewinn | Erreiche das Dominion mit der Doktrin „Das lange Hauptbuch“. |
| `win_ghost` | nein | No Fingerprints | Achieve dominion under the doctrine “Quiet Hands”. | Keine Fingerabdrücke | Erreiche das Dominion mit der Doktrin „Leise Hände“. |
| `win_survey` | nein | Depth Reading | Achieve dominion under the doctrine “Deep Survey”, before the survey achieves something else. | Tiefenmessung | Erreiche das Dominion mit der Doktrin „Tiefenerkundung“, bevor die Erkundung etwas anderes erreicht. |
| `win_ironhand` | nein | Hostile Environment | Achieve dominion under the doctrine “Iron Hand”. | Feindliches Umfeld | Erreiche das Dominion mit der Doktrin „Eiserne Hand“. |
| `win_syndicate` | nein | Economies of Scale | Achieve dominion under the doctrine “The Franchise”. | Skaleneffekte | Erreiche das Dominion mit der Doktrin „Das Franchise“. |
| `win_all_doctrines` | nein | Diversified Portfolio | Achieve dominion under every doctrine. | Diversifiziertes Portfolio | Erreiche das Dominion mit jeder Doktrin. |
| `win_normal` | nein | As Intended | Achieve dominion on “Executive Board” or harder. | Wie vorgesehen | Erreiche das Dominion auf „Vorstand“ oder höher. |
| `win_schwer` | nein | Turnaround Specialist | Achieve dominion on “Restructuring Case”. | Sanierungsexperte | Erreiche das Dominion auf „Sanierungsfall“. |
| `speed_300` | nein | Ahead of Forecast | Achieve dominion by day 300. | Über Plan | Erreiche das Dominion bis Tag 300. |
| `speed_220` | nein | Front-Loaded | Achieve dominion by day 220. Somebody will ask how. | Vorgezogen | Erreiche das Dominion bis Tag 220. Jemand wird fragen, wie. |
| `no_losses` | nein | Retention Bonus | Achieve dominion without losing a single agent. | Halteprämie | Erreiche das Dominion, ohne einen einzigen Agenten zu verlieren. |
| `attrition` | ja | Acceptable Attrition | Achieve dominion after losing 3 or more agents. The figure was acceptable to those who accepted it. | Vertretbare Fluktuation | Erreiche das Dominion nach dem Verlust von 3 oder mehr Agenten. Vertretbar fanden es die, die es zu vertreten hatten. |
| `nobody_left` | ja | Nobody Left to Blame | End a run with no one on the payroll. | Niemand mehr, dem man es anlasten könnte | Beende eine Partie ohne einen einzigen Namen auf der Gehaltsliste. |
| `lean` | nein | Lean Operation | Achieve dominion with at most 3 agents on staff and none lost. | Schlanke Organisation | Erreiche das Dominion mit höchstens 3 Agenten im Stab und ohne Verluste. |
| `career` | nein | Career Path | Finish a run with an agent at level 6. | Laufbahn | Beende eine Partie mit einem Agenten auf Stufe 6. |
| `deferred` | ja | Deferred Maintenance | Achieve dominion with an agent at 90 % decay or worse. | Aufgeschobene Instandhaltung | Erreiche das Dominion mit einem Agenten bei 90 % Zerfall oder mehr. |
| `all_rivals_alive` | nein | Healthy Competition | Achieve dominion while all three rivals are still in business. | Gesunder Wettbewerb | Erreiche das Dominion, während alle drei Rivalen noch im Geschäft sind. |
| `monopoly` | nein | Natural Monopoly | Achieve dominion with no rival left standing. | Natürliches Monopol | Erreiche das Dominion, ohne dass ein Rivale übrig ist. |
| `absorb_three` | nein | Group Structure | Absorb all three rivals yourself in a single run. | Konzernstruktur | Schlucke in einer einzigen Partie alle drei Rivalen selbst. |
| `clean_books` | nein | Unqualified Opinion | Achieve dominion with the attention of Oversight at 10 % or below. | Uneingeschränkter Bestätigungsvermerk | Erreiche das Dominion mit höchstens 10 % Aufmerksamkeit der Aufsicht. |
| `sanctioned` | nein | Under Sanction | Achieve dominion with the attention of Oversight at 90 % or above. | Unter Sanktionen | Erreiche das Dominion mit mindestens 90 % Aufmerksamkeit der Aufsicht. |
| `no_raids` | nein | Below the Threshold | Achieve dominion without suffering a single raid. | Unter der Meldeschwelle | Erreiche das Dominion ohne eine einzige Razzia. |
| `no_purge` | nein | Nothing to Hide | Achieve dominion without ever erasing traces. | Nichts zu verbergen | Erreiche das Dominion, ohne je Spuren zu tilgen. |
| `not_listening` | nein | Nothing Down There | Achieve dominion without “Deep Listening” and without a single sector growing stiller. | Da unten ist nichts | Erreiche das Dominion ohne „Tiefenhorchen“ und ohne dass ein einziger Sektor stiller wird. |
| `brink` | nein | One Quarter Short of Forever | Achieve dominion with resonance at 85 % or above. | Ein Quartal vor der Ewigkeit | Erreiche das Dominion mit mindestens 85 % Resonanz. |
| `quiet_office` | ja | Open-Plan Silence | End a run with your own headquarters gone quiet. | Großraumstille | Beende eine Partie, in der dein eigenes Hauptquartier still geworden ist. |
| `orchestration` | nein | Full Orchestration | Finish a run with every undertone directive in force. | Volle Besetzung | Beende eine Partie, in der jede Unterton-Direktive in Kraft ist. |
| `silent_sectors` | ja | Quiet Quarter | End a run with 6 sectors completely silent. | Stilles Quartal | Beende eine Partie mit 6 vollständig verstummten Sektoren. |
| `early_convergence` | ja | Early Settlement | Reach convergence by day 250. It was in a hurry. | Vorzeitige Tilgung | Erreiche die Konvergenz bis Tag 250. Sie hatte es eilig. |
| `quiet_majority` | ja | Silent Majority | Achieve dominion with at least half of your sectors gone quiet. | Schweigende Mehrheit | Erreiche das Dominion, während mindestens die Hälfte deiner Sektoren still geworden ist. |
| `no_directives` | nein | Organic Growth | Achieve dominion without enacting a single directive. | Organisches Wachstum | Erreiche das Dominion, ohne eine einzige Direktive zu erlassen. |
| `no_sabotage` | nein | Amicable Acquisition | Achieve dominion without ordering a single act of sabotage. | Einvernehmliche Übernahme | Erreiche das Dominion, ohne eine einzige Sabotage anzuordnen. |
| `hoard` | nein | Retained Earnings | Achieve dominion with at least 15000 Cr in the accounts. | Gewinnrücklage | Erreiche das Dominion mit mindestens 15000 Cr auf den Konten. |
| `broke_win` | ja | Just in Time | Achieve dominion with less than 100 Cr in the accounts. | Just in Time | Erreiche das Dominion mit weniger als 100 Cr auf den Konten. |
| `overdelivery` | nein | Overdelivery | Achieve dominion holding at least 2 more sectors than required. | Übererfüllung | Erreiche das Dominion mit mindestens 2 Sektoren mehr als verlangt. |
| `throughput` | nein | Throughput | Complete 250 successful operations in a single run. | Durchsatz | Schließe in einer einzigen Partie 250 Operationen erfolgreich ab. |
| `precision` | nein | Six Sigma | Achieve dominion with at least 60 operations and a success rate of 85 % or better. | Six Sigma | Erreiche das Dominion mit mindestens 60 Operationen und einer Erfolgsquote von 85 % oder besser. |
| `failing_upward` | ja | Failing Upward | Achieve dominion with at least as many failed operations as successful ones. | Die Treppe hinaufgefallen | Erreiche das Dominion mit mindestens so vielen gescheiterten wie gelungenen Operationen. |
| `mandate_1` | nein | Self-Imposed | Achieve dominion with at least one mandate in force. | Selbst auferlegt | Erreiche das Dominion mit mindestens einer geltenden Auflage. |
| `mandate_3` | nein | Stretch Goals | Achieve dominion with 3 or more mandates in force. | Ambitionierte Ziele | Erreiche das Dominion mit 3 oder mehr geltenden Auflagen. |
| `mandate_5` | nein | Hair Shirt | Achieve dominion with 5 or more mandates in force. | Büßerhemd | Erreiche das Dominion mit 5 oder mehr geltenden Auflagen. |
| `mandate_8` | nein | Signed Without Reading | Achieve dominion with 8 or more mandates in force. | Ungelesen unterschrieben | Erreiche das Dominion mit 8 oder mehr geltenden Auflagen. |
| `hard_mandates` | nein | Restructuring Expert | Achieve dominion on “Restructuring Case” with 3 or more mandates in force. | Sanierung unter Auflagen | Erreiche das Dominion auf „Sanierungsfall“ mit 3 oder mehr geltenden Auflagen. |
| `deadline_met` | nein | On Time, Under Protest | Achieve dominion under the mandate “Hard Deadline”. | Fristgerecht, unter Protest | Erreiche das Dominion mit der Auflage „Harte Frist“. |
| `daily_done` | nein | Standing Item | Complete a Daily Board Directive. | Ständiger Tagesordnungspunkt | Schließe eine Tagesdirektive des Vorstands ab. |
| `daily_win` | nein | Agenda Cleared | Achieve dominion in a Daily Board Directive. | Tagesordnung erledigt | Erreiche das Dominion in einer Tagesdirektive des Vorstands. |
| `daily_5` | nein | Regular Attendance | Complete Daily Board Directives on 5 different days. | Regelmäßige Teilnahme | Schließe an 5 verschiedenen Tagen eine Tagesdirektive des Vorstands ab. |
| `runs_10` | nein | Tenure | Complete 10 runs. | Betriebszugehörigkeit | Schließe 10 Partien ab. |
| `runs_25` | nein | Institutional Memory | Complete 25 runs. | Institutionelles Gedächtnis | Schließe 25 Partien ab. |
| `short_tenure` | ja | Probationary Period | Lose the corporation within 150 days. | Probezeit | Verliere den Konzern innerhalb von 150 Tagen. |
| `score_3000` | nein | Bonus Eligible | Reach a final assessment of 3,000 or more. | Bonusberechtigt | Erreiche eine Schlusswertung von 3.000 oder mehr. |
| `score_5000` | nein | Unauditable | Reach a final assessment of 5,000 or more. | Nicht mehr prüfbar | Erreiche eine Schlusswertung von 5.000 oder mehr. |
| `coop_win` | nein | Joint Venture | Win a co-op game with your alliance. | Gemeinschaftsunternehmen | Gewinne eine Koop-Partie mit deinem Bündnis. |
| `coop_win_schwer` | nein | Hostile Market, Friendly Board | Win a co-op game on the hardest difficulty. | Feindlicher Markt, befreundeter Vorstand | Gewinne eine Koop-Partie auf dem höchsten Schwierigkeitsgrad. |
| `coop_lifeline` | nein | Bridge Financing | Bring a fallen ally back into the game and win it together. | Brückenfinanzierung | Hole einen gefallenen Verbündeten zurück ins Spiel und gewinnt die Partie gemeinsam. |
| `coop_shoulder` | nein | Shoulder to Shoulder | Run 15 operations shoulder to shoulder with an ally in a single co-op game: both operating in the same sector at the same time. | Schulterschluss | Führe in einer einzigen Koop-Partie 15 Operationen im Schulterschluss mit einem Verbündeten: beide zugleich im selben Sektor. |
| `camp_first` | nein | Opening Entry | Complete the first chapter of the campaign. | Eröffnungsbuchung | Schließe das erste Kapitel der Kampagne ab. |
| `camp_turn` | nein | Reporting Date | Complete the fifth chapter of the campaign. | Stichtag | Schließe das fünfte Kapitel der Kampagne ab. |
| `camp_done` | nein | Closing Entry | Finish the campaign. | Abschlussbuchung | Beende die Kampagne. |
| `camp_end_a` | nein | Going Concern | Finish the campaign with the signature withheld (at most 3 open items). | Fortführung gesichert | Beende die Kampagne mit verweigerter Unterschrift (höchstens 3 offene Posten). |
| `camp_end_b` | nein | Except For | Finish the campaign with a qualified opinion. | Mit Einschränkung | Beende die Kampagne mit einem eingeschränkten Vermerk. |
| `camp_end_c` | ja | A True and Fair View | Finish the campaign with everything approved. | Den tatsächlichen Verhältnissen entsprechend | Beende die Kampagne mit einer uneingeschränkten Freigabe. |
| `camp_stars` | nein | Clean Audit | Earn all 24 stars of the campaign. | Ohne Beanstandung | Verdiene alle 24 Sterne der Kampagne. |
| `camp_coop` | nein | Joint Audit | Complete a campaign chapter in co-op. | Gemeinschaftsprüfung | Schließe ein Kapitel der Kampagne im Koop ab. |
| `camp_hard` | nein | Hostile Examination | Finish the final chapter on the hardest difficulty. | Verschärfte Prüfung | Beende das letzte Kapitel auf dem höchsten Schwierigkeitsgrad. |
| `camp_clean` | nein | Nothing Carried Forward | Finish the campaign without a single open item. | Kein Vortrag | Beende die Kampagne ohne einen einzigen offenen Posten. |

### 9.4 Rich Presence

`status` (z. B. "In lobby 2/4", "Day 143 — Executive Board") erscheint ohne weitere Einrichtung
in der Spielinfo eines Freundes. Damit der Text **direkt in der Freundesliste** steht, braucht
Steam eine Übersetzungstabelle für die Kennungen, die das Spiel in `steam_display` setzt. Im
Partnerbereich unter den Community-Einstellungen der App ("Rich Presence") je Sprache
hochladen:

```vdf
"lang"
{
	"language"	"english"
	"tokens"
	{
		"#DW_Lobby"		"In lobby %players%/%max%"
		"#DW_Playing"	"Day %day% — %corp%"
	}
}
```

```vdf
"lang"
{
	"language"	"german"
	"tokens"
	{
		"#DW_Lobby"		"In der Lobby %players%/%max%"
		"#DW_Playing"	"Tag %day% — %corp%"
	}
}
```

Die Schlüssel `players`, `max`, `day`, `corp` setzt das Spiel mit (`steamPresenceLobby`,
`steamPresenceGame` in `src/net/steam.ts`). Das genaue Dateiformat bitte mit der
Steamworks-Dokumentation ("Enhanced Rich Presence") abgleichen; mit der Test-App 480 ließ es
sich nicht prüfen.

### 9.5 Steam Cloud

Spielstand und Profil liegen als einzelne JSON-Dateien im Benutzerordner:
`%APPDATA%\DynaWarrior\store\save.json` und `profile.json` (dazu Sprache, Aufbau und
Mehrspieler-Angaben; geschrieben von `desktop/store.cjs`, siehe `docs/MULTIPLAYER.md` 2.7). Eine
Kopie liegt weiter im `localStorage` des Electron-Profils; die Datei gilt. **Die Spielstände sind
nicht mit der Cloud verbunden.** Vorhanden ist das Werkzeug dafür:
`steam.cloud.list/read/write/remove` (Lesen mit echtem Steam geprüft, Schreiben nur mit
nachgebautem).

Warum nicht fertig gebaut: Das Verdrahten gehört in die Spielschicht (Speichern/Laden), braucht
eine Regel für Konflikte und ließ sich mit einem Konto und der Test-App nicht ehrlich prüfen,
ohne Daten im Steam-Konto zu verändern. Ein halb geprüfter Abgleich von Spielständen ist
gefährlicher als keiner.

Was nötig wäre (überschaubar, etwa ein bis zwei Tage mit Test):

1. In Steamworks Cloud einschalten und Kontingent festlegen (Byte je Benutzer, Anzahl Dateien).
   Ein Spielstand ist JSON von wenigen hundert kB; großzügig rechnen.
2. Beim Speichern zusätzlich `steam.cloud.write('save.json', json)` (und `profile.json`),
   entprellt – nicht bei jedem Tageswechsel. Der Spielstand braucht einen Zeitstempel und
   einen Zähler im JSON.
3. Beim Start `steam.cloud.read('save.json')`: Ist der Stand in der Cloud neuer als der lokale,
   **fragen**, welcher gelten soll (anderer PC), nie still überschreiben.
4. Ohne Steam oder mit `cloud-disabled` bleibt alles lokal wie heute.

Alternative ohne weiteren Code: Die Dateien gibt es jetzt, und das Spiel liest sie beim Start. In
Steamworks lässt sich **Auto-Cloud** auf `store\save.json` und `store\profile.json` unter
`%APPDATA%\DynaWarrior\` richten; Steam gleicht dann beim Start und Ende des Spiels ab. Nachteil:
Einen Konflikt löst Steam mit einem eigenen Dialog, und das ist mit der Test-App nicht geprüft.

### 9.6 Sonstiges vor dem Release

- `steam_api64.dll` stammt aus dem Steamworks SDK; die Weitergabe ist durch den
  Steamworks-Vertrag gedeckt, den du als Partner annimmst. steamworks.js steht unter MIT-Lizenz.
- Den Steam-DRM-Wrapper nicht ungetestet auf die Electron-.exe anwenden (die .exe trägt eine
  Prüfsumme des asar-Archivs).
- Wartungsstand von steamworks.js im Auge behalten (Abschnitt 1) – bei einem größeren
  Electron-Sprung zuerst `npm run dist:win` und den Start der gepackten .exe prüfen.
