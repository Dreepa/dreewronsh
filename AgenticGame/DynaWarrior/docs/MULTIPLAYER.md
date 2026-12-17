# DynaWarrior – Mehrspieler (2–4 Spieler)

Stand: November 2026. Beschreibt den Netzcode in `src/net/` und `desktop/`, wie das Spiel ihn
benutzt (`src/netSession.ts`, `src/multiplayer.ts`, `src/ui/netHud.ts`), wie Spieler hosten und
beitreten – und was es noch nicht gibt. Die Steam-Anbindung im Einzelnen steht in
`docs/STEAM-INTEGRATION.md`.

## 1. Architektur in Kürze

**Deterministischer Lockstep.** Jeder Teilnehmer rechnet dieselbe Simulation aus demselben
Seed. Über das Netz gehen nur Kommandos ("Agent 3 startet Operation X in Sektor Y"), nie
Spielzustand. Die Zeit ist in **Züge** geteilt. Für jeden Zug schickt jeder Spieler genau eine
Zugnachricht mit seinen Kommandos (auch eine leere). Ein Zug wird erst gerechnet, wenn die
Nachrichten aller aktiven Spieler da sind – fehlt eine, wartet das Spiel ("Warten auf …"),
statt auseinanderzulaufen.

**Kein Server, keine laufenden Kosten.** Ein Spieler hostet aus dem Spiel heraus: Das
Desktop-Programm startet ein kleines Relay (`desktop/relay.cjs`). Erreichbar ist es über Steam
(Freunde, ohne Portweiterleitung) und/oder per Adresse (WebSocket, Port 47800) – beides führt in
dieselbe Lobby. Alle, auch der Host selbst, verbinden sich damit. Das Relay vergibt die Plätze,
führt die Lobby und reicht Nachrichten weiter; Spielinhalte versteht es nicht.

**Sicherheitsnetz.** Alle Teilnehmer tauschen nach jedem Zug einen Hash des Spielzustands.
Weicht einer vom Host ab, wird das gemeldet (mit Zugnummer) und der Abgewichene übernimmt
automatisch einen vollständigen Schnappschuss des Hosts. Dasselbe Verfahren holt Spieler nach
einem Verbindungsabbruch zurück.

| Datei | Inhalt |
| --- | --- |
| `src/net/protocol.ts` | Nachrichtentypen, Grenzwerte, Prüfung jeder eingehenden Nachricht |
| `src/net/transport.ts` | `Transport`-Schnittstelle, `WebSocketTransport`, `LoopbackHub`/`LoopbackTransport` |
| `src/net/steamTransport.ts`, `src/net/steam.ts` | `SteamTransport`, Brücke `window.dwDesktop.steam`, `hostSteamLobby()`, `joinSteamLobby()` |
| `src/net/lockstep.ts` | `LockstepSession` – Zugtakt, Hashvergleich, Schnappschüsse, Ausfälle, Pause/Tempo |
| `src/net/hash.ts` | `hashState` (unabhängig von der Schlüsselreihenfolge), `diffStates` zur Fehlersuche |
| `src/net/lobby.ts` | `Lobby`-Modell ohne DOM: beitreten, Plätze, Bereitschaft, Start, `reopen()` (zurück in die Lobby) |
| `src/net/scheduler.ts` | Zeitquelle (echt oder virtuell für Tests) |
| `src/net/desktop.ts` | Typen für `window.dwDesktop` |
| `src/netSession.ts` | `NetSession implements Session`: verbindet `LockstepSession` mit der Simulation; `planGame`, `createNetGame`, `BUILD_ID` |
| `src/multiplayer.ts` | Steuerung: Hosten, Beitreten, Lobby, Start, Chat, Abbruch und Rückkehr, Ende, Einladungen |
| `src/ui/netHud.ts` | Darstellung: Verbindungsdialog, Lobby, Statuszeile, Chat, Spielerliste, Menü |
| `desktop/relay.cjs`, `desktop/host-session.cjs` | Relay-Kern und Zugänge (im Spiel oder eigenständig: `npm run relay`) |
| `desktop/preload.cjs` | Brücken `window.dwDesktop.host.*`, `window.dwDesktop.steam.*` und `window.dwDesktop.store` |
| `src/storage.ts`, `desktop/store.cjs` | Dauerhafte Ablage (Name, letzte Adresse, Platzkarte, Sprache, Solo-Spielstand): im Desktop-Programm als Dateien, siehe 2.7 |
| `tests/net.test.ts`, `tests/net/steam.test.ts`, `tests/netSession.test.ts` | Netzcode mit echtem Relay und echter Simulation; Steam mit nachgebautem Steam; Aufbau der Partie |

Der Netzcode kennt weder `GameState` noch `Command`; er ist über beide Typen generisch.

## 2. Wie das Spiel den Netzcode benutzt

### 2.1 Die Sitzung

Die Oberfläche (`main.ts`, `hud.ts`) kennt nur die Schnittstelle `Session` aus `src/session.ts`.
Im Einzelspiel steckt dahinter die `SoloSession`, im Mehrspieler die `NetSession`:

```ts
// src/netSession.ts, gekürzt
this.plan = planGame(start);                       // Platz -> Konzern, Doktrinen, Schwierigkeit, Weltlagen
this.lockstep = lobby.createSession<GameState, Command>({
  state: start.resumed ? null : createNetGame(this.plan),   // Rückkehrer bekommen den Zustand vom Host
  turnMs: NET_TURN_MS,               // 250 ms
  turnsPerTick: NET_TURNS_PER_DAY,   // 8 Züge = 1 Spieltag = 2 s bei Tempo 1
  dropTimeoutMs: NET_DROP_TIMEOUT_MS,// 20 s, dann übernimmt die KI
  initialPaused: true,               // wie im Einzelspiel: erst die Lagebesprechung
  callbacks: {
    parseCommand: (raw, playerId) => parseCommand(raw, corpOf(playerId)),   // nur der eigene Konzern, nie 'control'
    applyTurn(s, _turn, byPlayer, info) {
      applyCommands(s, byCorp(byPlayer));          // feste Konzernreihenfolge
      if (info.tick) tickDay(s);                   // in der Pause nie
    },
    hash: hashState,
    serialize: JSON.stringify, deserialize: readState,
    onPlayerDropped: (s, id) => applyCommand(s, { type: 'control', corp: corpOf(id), control: 'ai' }),
    onPlayerRejoined: (s, id) => applyCommand(s, { type: 'control', corp: corpOf(id), control: 'human' }),
    approveControl,                                // siehe 2.4
  },
});
```

- **Gleicher Anfang auf allen Rechnern:** `planGame(start)` liest die Startdaten der Lobby
  (Seed, Spieler mit Konzern und Doktrin; aus den Einstellungen des Hosts Schwierigkeit, Karte `map` und
  „zufällige Hauptquartiere“ `shuffleHq`); `createNetGame(plan)` ruft
  `createGame(seed, difficulty, { mode: 'multi', humans, doctrines, mandates: [], conditions })`.
  Die Weltlagen kommen wie im Einzelspiel aus `rollConditions({ rng: seed ^ 0x51ed270b })`.
  Die Karte ist eine Kennung aus `src/game/maps.ts` (unbekannte fallen auf `world` zurück); wer bei
  `shuffleHq` auf welchem Platz sitzt, folgt allein aus dem Seed (`assignHq`) und steht als `hq` im Spielstand.
  Einstellungen der Lobby ersetzt das Protokoll immer als Ganzes: Wer eine ändert, schickt die übrigen mit
  (`patchSetup` in `multiplayer.ts`).
  Leere Plätze führt die KI. Wer ohne gültigen Konzern ankommt, erhält den ersten freien – auf
  jedem Rechner denselben.
- **Kommandos:** `session.issue(cmd)` reicht an `lockstep.issue`. `true` heißt nur
  "abgeschickt"; es wirkt einen bis zwei Züge (0,25–0,5 s) später auf allen Rechnern.
- **Neu zeichnen:** `NetSession.takeDirty()` meldet, wenn ein Zug etwas geändert hat oder ein
  Sitzungsereignis kam; `main.ts` zeichnet dann im nächsten Bild. Niemand hält Verweise auf den
  Zustand über einen Aufruf hinaus (`S()` in `main.ts`).
- **Build-Kennung:** `BUILD_ID` = Programmversion + `SAVE_VERSION` + `RULES_VERSION`, z. B.
  `0.1.0+s6.r5`. Sie steht im Mehrspielerdialog und in der Lobby („Version …“). Nur gleiche Kennungen spielen zusammen. **`RULES_VERSION` in
  `src/netSession.ts` von Hand hochzählen, sobald sich Regeln, Stammdaten oder die
  Sitzungskonstanten ändern**, ohne dass sich die Programmversion ändert.
- **Prüfzugang (nur Entwicklungsmodus):** `window.__dw.net` ist die `NetSession`,
  `window.__dw.hashState(window.__dw.state)` der Hash, `window.__dw.mp` die Steuerung.

### 2.2 Regeln, die nicht verhandelbar sind

1. **Jede Änderung am Spielzustand läuft über ein Kommando** (oder über `tickDay`). Ein
   einziger direkter Schreibzugriff aus der Oberfläche führt zur Abweichung.
2. **Ein Kommando enthält nur die Absicht und Kennungen** – nie Ergebnisse, Preise,
   Würfelwürfe, Uhrzeiten, Listenpositionen oder sonst etwas, das der Empfänger selbst
   ausrechnen kann oder das sich bis zur Ausführung ändert. Es wird ein bis zwei Züge später
   ausgeführt; bis dahin kann es unzulässig geworden sein. `applyCommand` lehnt das still ab
   und **wirft nie**.
3. **Kommandos sind reines JSON**, höchstens 64 pro Zug und 32 KB pro Zug.
4. **Dem Absender wird nicht getraut:** `parseCommand(raw, corp)` aus `src/game/commands.ts`
   prüft, dass ein Spieler nur seinen eigenen Konzern steuert. `control`-Kommandos kommen nie
   vom Draht, sondern nur aus `onPlayerDropped`/`onPlayerRejoined` (die laufen auf allen im
   selben Zug).
5. **Kein Zufall und keine Uhr außerhalb des Zustands:** nur `rand(state)`; kein `Math.random`,
   kein `Date.now` in allem, was `applyCommand`/`tickDay` erreicht.
6. **Der Zustand ist reines JSON:** kein `Map`/`Set`/`Date`/`undefined` als Bedeutungsträger,
   kein `NaN`/`Infinity`. Er muss `JSON.stringify` → `JSON.parse` unverändert überstehen (sonst
   meldet die Sitzung `snapshot-hash`).
7. **Nur für die Anzeige gedachter Zustand gehört nicht in `GameState`:** Auswahl, Kamera,
   offene Fenster, Sprache, "schon gewertet". Das Protokoll speichert Schlüssel und Platzhalter,
   keinen übersetzten Text – zwei Rechner mit verschiedenen Sprachen bleiben im Gleichschritt
   (geprüft: Englisch gegen Deutsch über 110 Tage ohne Abweichung).
8. **Ereignisse halten den Takt nicht an.** Im Modus `multi` steht ein Story-Ereignis als Karte
   neben der Karte (`eventCard` in `hud.ts`); die Antwort ist ein Kommando (`type: 'event'`), und
   wer nicht antwortet, bekommt nach `EVENT_DEADLINE_DAYS` die markierte Vorgabe (`defaultChoice`).
9. **`applyTurn` kann schnell hintereinander laufen** (Aufholen nach Stocken oder
   Schnappschuss, bis zu 12 Züge am Stück). Toasts, Töne und Animationen über den `bus`
   halten das aus und filtern nach dem eigenen Konzern.
10. **Nach `resync` ist `session.state` ein neues Objekt.**

### 2.3 Was bewusst so ist

- **`hashState(state)` hasht den ganzen Zustand**, auch das Protokoll (`log`).
- **Mehrspielerpartien werden nicht gespeichert; gewertet werden nur Koop-Partien und Kampagnenkapitel** (siehe 2.10; `saveGame` in
  `main.ts` gilt nur für `SoloSession`; `recordCoopRun` schreibt eine beendete Koop-Partie ins
  Profil jedes Rechners, siehe 2.9). Die Schlussbilanz sagt, was gilt.
- **Rechengleichheit:** Alle Spieler nutzen dasselbe Desktop-Programm und damit dieselbe
  JavaScript-Maschine; `Math.sin`, `Math.pow` usw. liefern dort gleiche Ergebnisse. Ein
  Mischbetrieb mit Browsern anderer Hersteller ist nicht abgesichert.
- **Doktrinen:** Jeder wählt in der Lobby aus dem, was er lokal erworben hat. Die anderen
  Rechner prüfen das nicht nach (sie kennen das fremde Profil nicht); unbekannte Kennungen
  werden zu „Vorstandskonsens“.

### 2.4 Takt, Pause, Tempo

- Ein Zug dauert 250 ms, ein Tag 8 Züge. Bei Tempo 2 und 4 werden die Züge kürzer (125 ms,
  62,5 ms); das Netz muss mithalten, sonst stockt das Spiel kurz, statt abzuweichen.
- **Pause:** Jeder darf sie erbitten (Leertaste oder Knopf); der Host genehmigt automatisch,
  für Gäste höchstens eine Änderung pro Sekunde (`approveControl` in `netSession.ts`). Alle
  wechseln im selben Zug; die Statuszeile nennt, wer pausiert hat. In der Pause laufen Züge
  weiter – Kommandos wirken also auch in der Pause, wie im Einzelspiel.
- **Tempo:** bestimmt nur der Host. Bei den anderen sind die Tempo-Knöpfe gesperrt.
- Die Partie beginnt pausiert (`initialPaused`), damit alle die Lagebesprechung lesen können.

### 2.5 Was die Oberfläche aus den Sitzungsereignissen macht

| Ereignis | Bedeutung | Anzeige |
| --- | --- | --- |
| `turn` | Zug gerechnet | neu zeichnen, falls sich etwas geändert hat |
| `stall` | `waitingFor: [ids]`; leere Liste = es geht weiter | Statuszeile "Warte auf …", bei getrennten Spielern mit Countdown bis zur KI |
| `desync` / `resync` | Abweichung / Zustand vom Host übernommen | kurze Einblendung, Statuszeile "Abgleich mit dem Host…" |
| `control` | Pause/Tempo geändert | Statuszeile, Zeile im Chat |
| `dropped` / `rejoined` | Spieler ausgetragen (KI übernimmt) / wieder da | Einblendung, Spielerliste |
| `peer` | Verbindung eines Spielers weg/da (`gone` = kommt nicht wieder) | Spielerliste |
| `host` | Hostwechsel (nur beim eigenständigen Relay) | Einblendung |
| `status` | `running`, `resync`, `offline`, `ended` | Statuszeile |
| `ended` | Sitzung vorbei (`host-left`, `kicked` …) | Dialog "Verbindung beendet" bzw. Hinweis auf der Schlussbilanz |

### 2.6 Ausfälle

- **Verbindung eines Spielers reißt ab:** Die anderen warten ("Warte auf … In 14 s übernimmt
  die KI"). Nach 20 s trägt der Host ihn aus; die KI übernimmt den Konzern, das Spiel geht
  weiter. Wer das Spiel über das Menü verlässt oder entfernt wird, wird sofort ausgetragen.
- **Eigene Verbindung weg:** Die Steuerung versucht es von selbst wieder (`lobby.reconnect()`,
  20 Versuche im Abstand von 3 s), mit Statuszeile und "Partie verlassen" zum Aufgeben. Danach
  holt die Sitzung selbst den Schnappschuss; der Konzern geht zurück an den Spieler.
- **Programm neu gestartet oder abgestürzt:** Der Platz bleibt beim Relay 10 Minuten
  reserviert. Die Steuerung merkt sich Weg und Platzkarte (`src/storage.ts`; im Desktop-Programm
  eine Datei, die auch einen harten Abbruch übersteht); der Mehrspielerdialog bietet dann
  "Zurückkehren" an.
- **Der Host verlässt die Partie oder beendet das Programm:** Das Relay endet mit ihm; alle
  sehen "Der Host hat die Partie beendet". Eine Übergabe der Hostrolle gibt es nur beim
  eigenständigen Relay.
- **Die Seite des Hosts wird neu geladen** (im Entwicklermodus bei jeder Quelltextänderung):
  Das Relay läuft im Hauptprozess weiter, die Sitzung im Fenster ist weg – über "Zurückkehren"
  wieder einsteigen. Schließt das Fenster, endet das Relay von selbst.
- **Zurück zur Lobby nach der Schlussbilanz:** Der Host klickt "Zurück zur Lobby"; das schickt dem
  Relay die Nachricht `reopen` (nur vom Host, nur während einer Partie). Das Relay geht zurück in
  die Lobby-Phase und bestätigt es allen zugleich: Wer verbunden ist, behält Platz, Namen, Konzern,
  Doktrin und Platzkarte; niemand ist mehr "bereit"; Plätze von Spielern, die gegangen oder gerade
  getrennt sind, werden frei. Jeder – auch wer noch auf der Schlussbilanz steht – landet ohne
  neue Verbindung in derselben Lobby (`Lobby`-Ereignis `reopen`, die `LockstepSession` endet mit
  `reopened`). Gäste haben auf der Schlussbilanz nur "Verlassen" und den Hinweis, dass der Host
  alle zurückholen kann. Wer währenddessen getrennt war und danach zurückkommt, findet eine Lobby
  vor und sitzt dort als gewöhnlicher Teilnehmer (Sitzungsende `relay-reset`).

### 2.7 Was auf der Platte liegt

Alles, was das Spiel behält, geht durch `src/storage.ts` – kein anderes Modul fasst
`localStorage` an. Im Browser ist das `localStorage`. Im Desktop-Programm schreibt Chromium
`localStorage` verzögert; ein Wert kann fehlen, wenn das Programm kurz nach dem Schreiben hart
beendet wird. Dort geht deshalb jeder Wert zusätzlich über `window.dwDesktop.store` an den
Hauptprozess (`desktop/store.cjs`), der ihn als kleine JSON-Datei unter
`%APPDATA%\DynaWarrior\store\` (im Entwicklermodus `store-dev`) ablegt: erst in eine Hilfsdatei, dann umbenennen, sodass eine
Datei immer ganz alt oder ganz neu ist. Beim Start liest der Hauptprozess die Dateien, bevor das
Fenster öffnet; die Datei gilt vor `localStorage`. Der Hauptprozess nimmt nur die bekannten
Schlüssel an:

| Schlüssel | Datei | Inhalt |
| --- | --- | --- |
| `dynawarrior.save` | `save.json` | Solo-Spielstand samt Merker "schon gewertet" |
| `dynawarrior.profile` | `profile.json` | Firmenarchiv (Firmenwert, Vermerke, Freischaltungen) |
| `dynawarrior.setup` | `setup.json` | zuletzt gewählter Aufbau (Konzern, Schwierigkeit, Doktrin, Auflagen) |
| `dynawarrior.lang` | `language.json` | Sprache |
| `dynawarrior.mp` | `multiplayer.json` | Name, letzte Adresse, Port, Wunschkonzern |
| `dynawarrior.mp.resume` | `multiplayer-seat.json` | Platzkarte für die Rückkehr in eine laufende Partie |

Geprüft mit dem echten Programm: Sprache umstellen, Solopartie beginnen, fünf Sekunden später den
Prozessbaum hart beenden – nach dem Neustart sind Sprache und Spielstand da.

### 2.8 Was die Oberfläche von den Mehrspielerregeln zeigt

Die Regeln selbst stehen in `src/game/sim.ts`; die Oberfläche liest sie nur.

- **Spielerleiste** oben links über der Karte, immer sichtbar (`playersStrip` in `netHud.ts`): wer
  welchen Konzern führt, Host, Verbindung, Lauscher-Marke; darunter das Sektorziel mit Countdown
  bis zum nächsten Sinken und, in den ersten 60 Tagen, die Schonfrist der Hauptquartiere.
- **Sektorziel:** `winTargetOf(state, corp)` hängt im Mehrspieler vom Tag ab (ab Tag 420 eins
  weniger, danach alle 60 Tage); `nextTargetDrop` liefert den Countdown. Kopfleiste, Lagebild,
  Hilfe, Lagebesprechung und Schlusstexte lesen alle von dort – nirgends steht eine feste Zahl.
- **Schonfrist** (`charterDaysLeft`, `charterShields`): Zeile in der Spielerleiste und im
  Lagebild, Hinweis am geschützten Hauptquartier, Grund und Resttage im Tooltip der gesperrten
  Operation.
- **Unterton:** Im Lagebild steht je Konzern der Anteil an allem, was die Resonanz genährt hat
  (`resonanceShare`), und die Marke "Lauscher" (`isListener`); dieselbe Marke am Sektor eines
  Lauschers. Die Operation "Dämpfung" erklärt sich im Tooltip (mit den Zahlen aus `sim.ts`).

### 2.9 Koop: Bündnis gegen das Kartell

Der Host wählt in der Lobby den Modus (**Versus** oder **Koop**); die Wahl steht als `coop: true` in
den Einstellungen der Lobby (`setup`, wie Schwierigkeit und Karte) und kommt über `planGame` als
`GameSetup.coop` in `createGame`. Im Spielstand ist es `GameState.coop`. Koop gibt es nur mit zwei
oder drei Menschen: Zu viert bliebe kein Gegner, die Lobby lässt den Start dann nicht zu (und
`createGame` würde eine gewöhnliche Partie anlegen). Ohne das Feld gilt Versus, unverändert.

Die Regeln stehen in `src/game/coop.ts` (reine Auskünfte und Stellschrauben), `src/game/coopRules.ts`
(Überweisung, Signal, Rettung) und an wenigen Stellen in `sim.ts`/`core.ts`, jeweils hinter `s.coop`:

- **Zwei Seiten.** Bündnis = die Konzerne der Menschen (`state.humans`), Kartell = alle anderen.
  `allied(s, a, b)`, `sameSide`, `allianceOf(s)`, `cartelOf(s)`, `alliesOf`, `foesOf`.
- **Niemand verdrängt die eigene Seite.** Zuwachs geht nur zulasten der Gegenseite und endet dort,
  wo die eigene Seite den Rest des Sektors hält (`addInfluence`). Dasselbe gilt im Kartell.
- **Ein Sektor gehört einer Seite**, sobald ihre Mitglieder zusammen 50 % halten (`sideHolds`,
  `sideSectors`, `holderOf`). Ein so gehaltener Sektor zahlt jedem auf der Seite den Kontrollbonus.
- **Operationen:** Sabotage und Korruption treffen nur das Kartell (`topFoe`); Befestigen geht überall,
  wo das Bündnis ein Viertel hält; die Absicherung eines Verbündeten behindert nicht. Die Schonfrist
  der Hauptquartiere entfällt (es gibt niemanden, vor dem sie schützen müsste).
- **Schulterschluss:** Läuft schon eine Operation eines Verbündeten im selben Sektor, bekommen beide
  +8 % Erfolgschance (`COOP_JOINT_BONUS`, `ActiveOp.joint`).
- **Kommandos** (alle über `parseCommand` geprüft, nur für den eigenen Konzern):
  `transfer` (Credits/Daten an einen Verbündeten, ganze Beträge, höchstens was da ist),
  `ping` (Signal „Brauche Hilfe“/„Hier angreifen“ auf einen Sektor; steht als `Corp.ping` im
  Spielstand, eines je Konzern, verfällt nach 8 Tagen) und `revive` (gefallenen Verbündeten
  zurückholen: 2.500 Cr, jede weitere Rettung desselben Konzerns 1.500 Cr mehr; er kehrt mit 50 %
  seines Hauptquartiers, 30 Tagen Absicherung und mindestens zwei Agenten zurück). Ein Gefallener
  darf selbst nur noch `ping` und `revive` (aus eigener Kasse) schicken.
- **Hauptquartiere** fallen, wenn die Gegenseite dort zusammen 60 % hält.
- **Sieg und Niederlage gehören der Seite** (`coopOutcome` in `sim.ts`, `GameResult.alliance`):
  Das Bündnis gewinnt mit seinem gemeinsamen Sektorziel oder wenn das ganze Kartell geschluckt ist.
  Es verliert, wenn das Kartell sein Ziel hält, bei Konvergenz, oder wenn kein Mensch mehr einen
  Konzern führt. Die Ziele stehen relativ zum Ziel der Karte (`COOP_RULES`): Bündnis **+1 zu zweit,
  +3 zu dritt**, Kartell **−1** – auf der Weltkarte 12 bzw. 14 gegen 10 von 18, auf Mare Nostrum 12
  bzw. 14 gegen 10 von 19, auf Tidewater 13 bzw. 15 gegen 11 von 19. Beide Ziele zusammen übersteigen
  die Karte (es gewinnt nie beides zugleich), und beide sind aus eigener Kraft erreichbar. Vorher
  galten +3 und +1 (14 gegen 12): Das Bündnis hätte dem Kartell fast alles abnehmen müssen, die
  Gegenwehr ließ das nie zu, und 85–100 % aller Partien entschied erst die Marktbereinigung.
  **Marktbereinigung im Koop:** Ab Tag 360 sinken beide Ziele alle 45 Tage um eins – die
  Rückfallebene für festgefahrene Partien; die längste gemessene endete an Tag 533.
  `outcomeOf` liefert für jedes Bündnismitglied denselben Ausgang, auch für Gefallene.
- **Das Kartell** handelt geschlossen: keine Vorhaben gegeneinander, überall dasselbe Temperament
  (`personaOf`), früherer Kartelltag, keine Stillhalteabkommen. Seine Stärke setzt sich zusammen aus
  der Zahl der Menschen (`COOP_AI`), einem Faktor je Karte und Besetzung (`coop` in `maps.ts`, siehe
  2.11) und der **Gegenwehr** (`cartelResolve`): Je weiter das Bündnis nach Sektoren vorn liegt, desto
  mehr Züge macht das Kartell pro Tag, im Rückstand weniger. Neutral ist ein Vorsprung von 3
  Sektoren zu zweit und 4,5 zu dritt (`bandLead`); die Steigung ist steil (`bandGain`), die Wirkung
  begrenzt (zwischen dem 0,2- und dem 1,8-Fachen, weich gesättigt) – wer besser spielt, als das
  Kartell nachlegen kann, bricht durch.
- **Schwierigkeit im Koop** verschiebt den neutralen Vorsprung (`bandShift`: leicht +0,6, schwer
  −0,5 Sektoren) statt Handlungsfreude und Wucht des Kartells zu skalieren; Startkapital, Schonzeit
  und Kartelltag der Stufe gelten weiter. Faktoren auf die Züge kippen die Siegquote (zehn Prozent
  mehr Züge kosten das Bündnis 13 bis 23 Punkte), der verschobene Vorsprung wirkt auf jeder Karte
  und in jeder Besetzung etwa gleich.
- **Ausgefallene Spieler:** Die KI führt den Konzern treuhänderisch – er bleibt im Bündnis, macht
  keine Vorhaben und verdrängt keinen Verbündeten. Das gilt auch für einen **gefallenen** Konzern
  (`setControl` nimmt die Übergabe im Koop auch dann an): Holt ihn ein Verbündeter zurück, führt ihn
  die KI, bis sein Spieler wiederkommt; kehrt der Spieler vor der Rettung zurück, gehört ihm der
  Konzern schon wieder.
- **Wertung:** `src/game/coopLegacy.ts`. Jeder Rechner schreibt die Partie ins eigene Profil
  (`coopRuns`, `coopWins`, Firmenwert, vier Koop-Vermerke); die Solo-Laufbahn bleibt unberührt.
  `Profile.lastCoop` verhindert, dass eine Rückkehr in dieselbe Partie doppelt zählt.

In der Oberfläche (`src/ui/coopHud.ts`, `src/ui/coop.css`, `src/render/coopOverlay.ts`): Modus-Wahl
in der Lobby; Lagebesprechung mit den Koop-Regeln; in der Spielerleiste je Verbündetem Kasse, Hitze,
Agenten im Einsatz, „Überweisen“ und – wenn er gefallen ist – „Zurückholen“; darunter der Stand beider
Seiten mit Countdown; im Sektorfenster der Abschnitt „Bündnis“ (Signale setzen, Agenten der
Verbündeten vor Ort, Hinweis auf den Schulterschluss); auf der Karte Signalringe und die Agenten der
Verbündeten in deren Farbe; Schlussbilanz mit gemeinsamem Ergebnis, Beitrag je Spieler und eigener
Wertung.

Gemessen mit Testspielern als Mannschaft (`tests/coopBot.ts`; 300 Startwerte je Besetzung, also 1800
Partien je Zelle zu zweit und 1200 zu dritt; in Klammern die schwächste und die stärkste Besetzung).
Ziel: normal 40–60 %, leicht 70–90 %, schwer 15–30 %, Besetzungen höchstens grob 20 Punkte auseinander.

| Karte | Menschen | leicht | normal | schwer | Median Tag (normal, je Besetzung) | endet nach Tag 360 (normal) |
| --- | --- | --- | --- | --- | --- | --- |
| Welt | 2 | 85 % (83–89) | 48 % (45–52) | 18 % (13–23) | 330–389 | 53 % |
| Welt | 3 | 79 % (77–82) | 48 % (45–50) | 16 % (7–23) | 364–382 | 57 % |
| Mare Nostrum | 2 | 81 % (79–85) | 50 % (49–51) | 24 % (23–25) | 223–342 | 36 % |
| Mare Nostrum | 3 | 81 % (78–84) | 53 % (50–56) | 17 % (14–21) | 281–313 | 40 % |
| Tidewater | 2 | 85 % (81–88) | 52 % (49–55) | 21 % (18–23) | 382–407 | 65 % |
| Tidewater | 3 | 78 % (74–81) | 45 % (41–47) | 14 % (14–16) | 405–409 | 62 % |

Vor dem Umbau (100 Startwerte je Besetzung): Welt 81/38/10 % zu zweit (Besetzungen auf normal 19–66 %) und
91/52/11 % zu dritt, Mare Nostrum 82/41/11 % und 93/60/12 %, Tidewater 68/23/4 % und 92/44/6 %; 78–100 %
aller Partien endeten erst in der Marktbereinigung.

Was offen bleibt: Auf „schwer“ zu dritt liegen auf der Weltkarte zwei Besetzungen unter dem Ziel (Dyna+Helix+
Meridian 7 %, Helix+Ostrava+Meridian 10 % – der einzelne Gegner sitzt dann in der Kartenmitte). Zu zweit auf
Mare Nostrum enden die schnellsten Besetzungen im Median vor Tag 250. Auf Tidewater entscheidet weiterhin
in gut 60 % der Partien die Marktbereinigung. Und die Siegquote reagiert unverändert steil auf die rohe
Handlungsfreude des Kartells (zehn Prozent mehr: 13 Punkte weniger auf der Weltkarte, bis 23 auf Tidewater);
deshalb stehen die Faktoren je Besetzung auf zwei Nachkommastellen, und deshalb stellt die Schwierigkeit
nicht mehr an ihnen. Die Testspieler helfen einander außerdem nicht immer klug: Zu zweit auf Mare Nostrum und
Tidewater gewinnen sie öfter, wenn jeder für sich spielt (68 und 70 % statt 53 und 57 %); eingespielte Menschen
werden „normal“ dort leichter finden als die Tabelle sagt.

### 2.10 Kampagne „Fortführungsprognose“ – solo und im Koop

Acht Kapitel mit durchgehender Handlung, jedes ein **Szenario**: feste Karte, Konzerne der Menschen, ein
Gegenspieler, eigene Startlage, eigene Ziele, eigene Ereignisse. Solo führt man den ersten Konzern des Kapitels
(durchgehend Dyna), im Koop kommen die Partner des Kapitels hinzu.

**Wo es steht.**

| Datei | Inhalt |
| --- | --- |
| `src/game/scenarioKit.ts` | Formen (`ChapterDef`, `GoalDef`, `BeatDef`) und Werkzeuge für Startlage und Eingriffe; Prüfung des Veteranen |
| `src/game/campaign.ts` | die acht Kapitel als Stammdaten: Ziele, Regeln (`ai`, `coopAi`, `rivalWin` …), Startlage, Einschnitte; `chapterSetup` |
| `src/game/scenario.ts` | Auswertung: `initScenario`, `scenarioDay`, `scenarioVerdict`, Stellschrauben (`scenarioAi`, `scenarioTarget`, `SCENARIO_COOP`) |
| `src/game/campaignStory.ts` | die zwölf Ereignisse der Kampagne im Ereignissystem (`STORY_BY_ID`), nie im Zufallstopf |
| `src/game/campaignProgress.ts`, `campaignLegacy.ts` | Kampagnenstand im Profil (`Profile.campaign`), Wertung, Übernahmen, Enden, zehn Vermerke |
| `src/campaignFlow.ts`, `src/ui/campaignHud.ts`, `campaignLobby.ts`, `campaign.css` | Ablauf und Oberfläche: Kapitelübersicht, Besprechung, Zielanzeige, Kapitelende, Abspann, Kapitelwahl in der Lobby |
| `src/i18n/locales/<sprache>/campaign.json` | alle Texte (sechs Sprachen) |
| `tests/campaign.test.ts`, `tests/campaignBot.ts` | Ziel-Logik, Gleichschritt, Persistenz, Aufbau im Netz, Balance mit Testspielern |

**Im Spielstand** liegt nur `GameState.scenario` (`ScenarioState`): Kennung des Kapitels, Stand der Ziele
(`goals`), Merker und Zähler (`flags`), ausgelöste Einschnitte (`beats`), wartende Ereignisse (`queue`),
Pakt, mitgebrachte offene Posten, Grund einer Niederlage. Kein Text, keine Funktionen – was ein Ziel
verlangt, steht im Kapitel und wird über die Kennung nachgeschlagen. Freie Partien haben das Feld nicht;
alle Haken in `sim.ts` stehen hinter `s.scenario` (`createGame`, `winTargetOf`, `rivalActivity`/`rivalStrength`,
`cartelDay`, `opAvailable`, `checkAbsorb`, `checkOutcome`, `tickDay`). Das Ergebnis trägt `GameResult.scenario` (`won`/`lost`).

**Eigene Zahlen.** Ein Kapitel rechnet die KI aus dem Grundniveau der Schwierigkeit mal seinen eigenen Faktoren
(`rules.ai`, im Koop zusätzlich `SCENARIO_COOP.ai` und `rules.coopAi`); Platzdruck, Kartenabgleich, `COOP_AI`,
die Gegenwehr und die Sektorziele des freien Koop gehen bewusst nicht ein. Wer am freien Spiel dreht, verstellt
die Kampagne damit nicht – und umgekehrt.

**Ziele** (`GoalKind`): Sektoren halten, einen Sektor n Tage halten, einen Konzern schlucken, bis Tag n
durchhalten, Rücklage, Daten, Resonanz unter einer Schwelle, Resonanz n Tage in einem Band, höchstens n stille
Sektoren, dazu Auflagen als Nebenziele (Aufmerksamkeit, kein Verlust, keine Razzia, keine Einstimmung, Tempo).
Gewonnen ist ein Kapitel, wenn alle Hauptziele zugleich erfüllt sind; verloren, wenn eines endgültig verfehlt
ist, die Frist verstreicht, ein Rivale (im Koop: das Kartell) sein Sektorziel hält oder kein Mensch mehr einen
Konzern führt. Im Koop zählt, was das Bündnis gemeinsam hält; Zielwerte skalieren mit der Zahl der Menschen
(`per`, `coop`).

**Wertung und Übernahmen.** Ein Stern für den Abschluss, je einer für die beiden Nebenziele (auf „leicht“
höchstens zwei). Ins nächste Kapitel kommen mit: der ranghöchste überlebende Agent als **Veteran** (höchstens
Stufe 4, ab Kapitel 2), die **offenen Posten** (jede Entscheidung zugunsten des Untertons, plus einer, wenn ein
Kapitel zu laut endet) und der **Pakt** aus Kapitel 5 (Stimmgabel-Implantate und lauterer Beginn in den Kapiteln
6–8). Offene Posten gehören zum jüngsten Abschluss eines Kapitels – wer es neu spielt, kann sie tilgen. Das
Finale kennt drei Enden: Unterschrift verweigert (nur mit höchstens drei offenen Posten), eingeschränkt,
freigegeben (auch durch Konvergenz im Finale). Sterne und Vermerke bringen Firmenwert, also Doktrinen und
Auflagen für freie Partien.

**Koop-Kampagne.** Der Host wählt in der Lobby den Modus „Kampagne“ und ein Kapitel; beides steht wie
Schwierigkeit und Karte in den Einstellungen der Lobby (`campaign`, dazu `pact` und `debt`; `setChapter` in
`multiplayer.ts`) und kommt über `planGame` als `GameSetup.scenario` in `createGame`.

- **Was der Host anbieten darf:** die Kapitel, die er selbst freigeschaltet hat (sein Fortschritt).
- **Wer spielt:** zwei oder drei Menschen. Das Kapitel legt die Konzerne fest (zu zweit die ersten zwei aus
  `ChapterDef.corps`, zu dritt alle drei); der Gegenspieler und alle übrigen bilden das Kartell. Die Lobby sperrt
  die anderen Plätze; `planGame` setzt, wer trotzdem falsch sitzt, auf jedem Rechner auf denselben freien Platz.
- **Übernahmen, deterministisch:** Pakt und offene Posten kommen aus dem Profil des Hosts und stehen in den
  Einstellungen der Lobby. Den Veteranen bringt jeder Spieler selbst mit (in seinen Spielerangaben, neben der
  Doktrin); `sanitizeVeteran` prüft und deckelt ihn auf jedem Rechner gleich. Alles steht damit in den
  Startdaten, die alle Rechner teilen.
- **Wem der Abschluss gutgeschrieben wird:** allen Teilnehmern. Jeder Rechner schreibt das Kapitel ins eigene
  Profil (`recordCampaignRun` in `main.ts`) – auch ein Gast, der es selbst noch nicht freigeschaltet hatte; für
  ihn ist danach das folgende Kapitel offen. `Profile.campaign.last` verhindert doppelte Wertung. Eine
  Kampagnenpartie zählt nicht als gewöhnliche Koop-Partie (`coopRuns`).
- **Zurück in der Lobby** stellt der Host von selbst das nächste Kapitel ein, wenn das gespielte abgeschlossen
  ist, und frischt die Übernahmen auf (`refreshCampaign`).
- **Regeln des Koop** (Überweisung, Signal, Rettung, Schulterschluss, gemeinsame Sektoren) gelten unverändert;
  die Marktbereinigung entfällt, an ihre Stelle treten Ziele und Frist des Kapitels. Ereignisse der Kampagne
  bekommt jeder Mensch; im Finale gilt die weitestgehende Unterschrift am Tisch.

**Die Kapitel** und was Testspieler daraus machen (`tests/campaignBot.ts`, „normal“, **300 Startwerte je Feld**,
also 7200 Partien; Siegquote und Median des Siegtags; Standardfehler knapp 3 Punkte. Gemessen mit Startwerten,
die beim Einstellen nicht benutzt wurden. `CAMPAIGN_SEEDS=40 npx vitest run tests/campaign.test.ts` druckt die
Tabelle für solo und zu zweit mit weniger Startwerten neu – einzelne Felder weichen dann um bis zu 10 Punkte ab).
Ziel: jedes Kapitel solo und zu zweit bei 40–75 %, zu dritt im selben Rahmen; Kapitel 1 als Einstieg solo bis 90 %.

| Kapitel | Karte | Hauptziel | Kernmechanik | solo | Koop zu zweit | Koop zu dritt |
| --- | --- | --- | --- | --- | --- | --- |
| 1 Eröffnungsbilanz | Welt | 8 Sektoren (12/13) | wachsen, ohne aufzufallen | 89 % · 175 | 69 % · 132 | 76 % · 149 |
| 2 Wesentliche Feststellung | Welt | Bohrfeld 110 Tage halten (125/140) | nehmen, halten, angekündigte Vorstöße abfangen | 75 % · 144 | 58 % · 166 | 64 % · 194 |
| 3 Stille Reserven | Mare Nostrum | 4.500 Cr Rücklage, 5 Sektoren | Wirtschaft und Aufsicht | 65 % · 191 | 73 % · 200 | 65 % · 211 |
| 4 Übernahmeangebot | Mare Nostrum | Ostrava schlucken | Angriff auf ein Hauptquartier, erst die Zugänge | 62 % · 174 | 56 % · 96 | 54 % · 151 |
| 5 Stichtag | Tidewater | bis Tag 200, Resonanz nie 70 | Belagerung, Dämpfung | 64 % · 200 | 56 % · 200 | 69 % · 200 |
| 6 Stichprobe | Tidewater | Resonanz 110 Tage im Band 40–60 am Schacht | einstimmen und dämpfen | 44 % · 141 | 54 % · 136 | 66 % · 139 |
| 7 Entkonsolidierung | Welt | höchstens 1 stiller Sektor, 8 Sektoren | stille Sektoren wieder öffnen | 52 % · 271 | 49 % · 174 | 50 % · 174 |
| 8 Schlussbilanz | Welt | Bohrfeld 140 Tage halten, entscheiden | alles zusammen, drei Enden | 56 % · 172 | 67 % · 169 | 69 % · 197 |

**Nachgestellt nach dem Umbau der Grundbalance (Regelstand 5).** Die Kapitel rechnen mit eigenen Zahlen, hängen aber
an Regeln des Grundspiels (Koop ohne Stillhalteabkommen, treuhänderische Führung). Neu gemessen lagen mit den
alten Kapitelzahlen außerhalb des Rahmens (dieselben 300 Startwerte): Kapitel 1 mit 98 % solo und 85 % im Koop,
Kapitel 2 mit 77 % zu zweit und 92 % zu dritt; Kapitel 7 lag zu dritt mit 42 % am unteren Rand. Geändert wurden nur
Kapitelzahlen: Kapitel 1 `ai` 0,9/0,95 → 1,03/1,0 und dazu `coopAi` 0,93 (zu zweit) und 0,9 (zu dritt), damit der
Einstieg im Koop nicht härter wird als solo; Kapitel 2 `coopAi` 1,8/1,3 → 2,15/1,3 (zu zweit) und 1,5/1,25 → 2,3/1,3
(zu dritt); Kapitel 7 `coopAi` 1,65 → 1,6 (zu zweit) und 1,2 → 1,1 (zu dritt). Alle anderen Felder lagen im Rahmen und
blieben unverändert.

**Niemand schluckt den Menschen das Ziel weg** (`scenarioReserves` in `scenario.ts`, Haken in `checkAbsorb` in
`sim.ts`). Verlangt ein Kapitel, einen Konzern zu schlucken (Ziel `absorb`, bisher nur Kapitel 4), kann dessen
Hauptquartier nur ein Konzern der Menschen übernehmen. Ein KI-Konzern außerhalb des Bündnisses darf dort Einfluss
nehmen, so viel er will, auch über die Schwelle – er schluckt das Ziel nicht; wer es haben will, muss ihn dort
verdrängen. Vorher schluckte in Kapitel 4 solo in 3–6 % der Partien Meridian oder Helix Ostrava, und das Kapitel
war verloren, ohne dass der Spieler etwas dagegen tun konnte. Im Koop bestand das Problem nicht: Die übrige KI
steht dort mit dem Ziel im Kartell, und eine Seite schluckt ihre eigenen Mitglieder nicht; zählt das Bündnis am
Hauptquartier zusammen 60 %, geht die Übernahme an sein stärkstes Mitglied, und das Ziel ist für alle erfüllt.
Die Regel gilt nur in Kapiteln mit einem solchen Ziel. In den anderen kann der Gegenspieler weiterhin von einem
dritten Konzern geschluckt werden (solo in Kapitel 3 in rund einem Drittel der Partien, in Kapitel 7 in jeder zehnten, in Kapitel 2 und 5 selten);
kein Ziel hängt dort an ihm, seine Vorstöße und Schließungen bleiben dann aus.

Auf „leicht“ liegen die Quoten solo bei 50–99 % (Kapitel 6: 50 %, alle anderen ab 80 %), auf „schwer“ bei 14–62 %
(Kapitel 8: 14 %, Kapitel 2 und 7: 20–24 %; je 100 Startwerte). Im Koop auf „schwer“ fallen Kapitel 4 zu zweit und zu
dritt auf 13–19 %. Wer dem Unterton in jeder Entscheidung nachgibt, hat es in den meisten Kapiteln leichter – und
verliert damit das erste Ende. Die Tests halten nur weite Schranken (mindestens 25 % Siege, Siegtag 70–400): Die
Zahlen des Grundspiels dürfen sich bewegen, ohne dass ein Kapitel gleich als kaputt gilt.

Was offen bleibt: Kapitel 6 liegt solo am unteren Rand (44 %, auf „leicht“ kaum höher – dort entscheidet das Band,
nicht die KI). Kapitel 4 zu zweit ist im Siegfall kurz (Median Tag 96). Kapitel 1 solo bleibt mit 89 % bewusst leicht.

### 2.11 Balance: Platzausgleich, Schwierigkeit, Messwerte

Alle Zahlen stammen von Testspielern (`tests/sim.test.ts`, Spielweise „sauber“; `tests/coopBot.ts`). Sie
sind ein Näherungswert für Menschen, kein Ersatz. Wer an den Stellschrauben dreht, misst in der Reihenfolge
Solo → Versus → Koop nach (Kopf von `src/game/maps.ts`), denn jede Stufe baut auf der vorigen auf.

**Was an den Regeln hängt und nicht an Zahlen**

- **Im Mehrspieler zeigen alle KI-Konzerne dasselbe Temperament** (`personaOf` in `sim.ts`). Die vier
  Temperamente gehören der Solopartie. Am Tisch hinge sonst an jedem Platz ein anderer Nachbar – ein Vorteil,
  der dem Konzern folgt statt dem Platz und den mit „zufälligen Hauptquartieren“ kein Ausgleich auffängt.
- **Stillhalteabkommen gibt es nur in der Solopartie** (`truceBroker` in `core.ts`), dort aber für jeden
  Konzern: Führt ein Mensch Meridian, bietet Helix sie an (Ereignis `truce_helix` und das Angebot aus eigenem
  Antrieb). Vorher bekam, wer Meridian führte, keine – das kostete den Konzern auf jeder Karte Siege. Am Tisch
  kam das Abkommen dem zugute, der neben dem Anbieter saß (gemessen: bis zu acht Punkte im Duell).
- **Platzausgleich im Versus** ist der Wohlstand des eigenen Hauptquartiers, je Karte und **je Besetzung des
  Tisches** (`versus` in `maps.ts`, `versusHqWealth`; ganze Zahlen von 4 bis 10, sonst 8; ein Punkt verschiebt
  rund fünf Prozentpunkte). Ein Wert je Platz reicht nicht: Wie gut ein Platz ist, hängt davon ab, ob daneben
  ein Mensch oder die KI sitzt. Auf der Weltkarte schlug Ostrava so Dyna (64:28) und Meridian Ostrava (68:25),
  während Helix gegen alle ausgeglichen stand. Der Schlüssel ist der Platz, nicht der Konzern; mit „zufälligen
  Hauptquartieren“ wandert der Ausgleich mit. KI-Konzerne und der Koop bleiben bei 8.
- **Im Versus stellt die Schwierigkeit nur noch Schonzeit und Kartelltag ein** (`stage` und `createGame` in
  `sim.ts`): Die KI-Konzerne spielen auf jeder Stufe so stark wie auf „normal“, und alle beginnen mit dessen
  Startkapital. Der Platzausgleich ist auf „normal“ geeicht; stärkere oder schwächere KI trifft die Plätze
  ungleich. Gemessen mit den Faktoren der Stufe (400 Partien je Tisch): 44 von 168 Werten außerhalb des
  Richtwerts, auf „schwer“ gingen im Duell bis zur Hälfte der Partien an die KI (Weltkarte, Helix gegen
  Ostrava 57:11), auf „leicht“ kippte derselbe Tisch auf 27:73, und selbst am vollen Tisch ohne KI verschob
  allein das höhere Startkapital die Plätze (Weltkarte 13/39/27/20). Jetzt: 5 von 168 außerhalb, alle
  höchstens zwei Punkte, KI-Siege höchstens 7 %. **Folge für die Oberfläche:** Die Beschreibung der
  Schwierigkeit in der Lobby („volle Kassen, träge Rivalen“) trifft im Versus nicht mehr zu; dort wäre ein
  eigener Hinweis richtig („bestimmt, wie früh sich die KI-Konzerne gegen den Führenden zusammentun“).
- **Solo je Platz:** `seats[..].pressure` (Handlungsfreude und Wucht der KI gegen diesen Platz) stellt „normal“
  auf rund 60 % für jeden Konzern, `rivalEdge` je Karte gleicht „leicht“ und „schwer“ an (derselbe Aufschlag
  trägt auf Tidewater viel weiter als auf Mare Nostrum).
- **Koop:** siehe 2.9 (Ziele, Gegenwehr, Schwierigkeit über den Vorsprung, Faktor je Besetzung).

**Versus: Siegquote je Platz in Prozent**, 1000 Startwerte je Tisch (Standardfehler rund 1,5 Punkte),
Schwierigkeit normal, alle Testspieler gleich. Richtwert: zu zweit 42–58, zu dritt 25–42, zu viert 18–32.
Vorher: 300 Startwerte je Tisch, 40 von 84 Werten außerhalb. Nachher: Startwerte, die beim Einstellen nicht
benutzt wurden; **kein Wert außerhalb**.

| Tisch | Welt vorher | Welt nachher | Mare Nostrum vorher | nachher | Tidewater vorher | nachher |
| --- | --- | --- | --- | --- | --- | --- |
| dyn+hel | 45/47 | 50/50 | 31/69 | 54/46 | 37/61 | 50/50 |
| dyn+ost | 28/64 | 51/47 | 47/48 | 47/51 | 51/45 | 54/46 |
| hel+ost | 46/53 | 55/44 | 51/49 | 51/48 | 47/53 | 55/45 |
| dyn+mer | 33/62 | 49/50 | 49/49 | 45/54 | 45/53 | 45/55 |
| hel+mer | 47/51 | 47/51 | 44/55 | 53/47 | 42/57 | 48/52 |
| ost+mer | 25/68 | 46/52 | 19/78 | 53/47 | 29/64 | 52/47 |
| dyn+hel+ost | 10/34/56 | 31/30/39 | 35/41/24 | 40/30/30 | 16/34/50 | 29/39/32 |
| dyn+hel+mer | 27/24/50 | 33/27/40 | 44/22/34 | 31/32/37 | 39/24/36 | 36/31/33 |
| dyn+ost+mer | 6/22/64 | 29/33/38 | 43/11/44 | 35/31/34 | 57/14/27 | 33/37/30 |
| hel+ost+mer | 31/36/33 | 36/32/32 | 26/26/47 | 38/32/30 | 48/34/18 | 33/37/30 |
| alle vier | 14/29/21/35 | 26/24/25/24 | 37/16/18/30 | 23/26/26/24 | 27/30/24/19 | 29/25/24/22 |

Die Plätze heißen hier nach dem Konzern, der dort ohne „zufällige Hauptquartiere“ sitzt. Median der
Partielänge je Tisch: Tag 322–457; ein KI-Konzern gewinnt in höchstens 3 % der Partien; keine Partie blieb
offen (längste: Tag 780). Mit „zufälligen Hauptquartieren“ (1500 Partien je Besetzung der Plätze, gezählt je
Platz) liegen 31 von 33 Tischen im Richtwert; außerhalb: Tidewater, Plätze Südwest gegen Nordost, 59:40, und
knapp am Rand die Weltkarte, Plätze Atlantik gegen Moskwa, 58:42. Dort wirkt der Hebel kaum (die Plätze
liegen weit auseinander, und der schwächere steht zwischen zwei KI-Konzernen); der Ausgleich steht am Anschlag.

**Solo: Siegquote je Konzern in Prozent** (Dyna/Helix/Ostrava/Meridian), Spielweise „sauber“, 600 Startwerte
je Zelle (vorher 200). Ziel: leicht 80–95, normal 50–70, schwer 15–35.

| Karte | Stufe | vorher | nachher | Median Tag nachher |
| --- | --- | --- | --- | --- |
| Welt | leicht | 99/97/97/96 | 97/90/87/88 | 284–321 |
| Welt | normal | 60/64/73/60 | 65/60/58/55 | 416–493 |
| Welt | schwer | 18/19/15/9 | 27/27/25/16 | 410–519 |
| Mare Nostrum | leicht | 96/82/97/93 | 86/92/84/90 | 306–369 |
| Mare Nostrum | normal | 66/50/81/57 | 60/57/56/59 | 399–470 |
| Mare Nostrum | schwer | 51/25/43/26 | 32/27/26/18 | 297–343 |
| Tidewater | leicht | 98/99/99/99 | 89/91/90/93 | 331–372 |
| Tidewater | normal | 63/62/68/71 | 56/56/59/57 | 461–517 |
| Tidewater | schwer | 13/22/10/5 | 21/23/17/19 | 507–551 |

Außerhalb des Ziels: Dyna auf der Weltkarte auf „leicht“ (97 %; die Zwei-Argument-Form `createGame(seed,
'normal')` ist unverändert, „leicht“ und „schwer“ haben sich über `rivalEdge` leicht verschoben). Auf
Tidewater dauern Solopartien am längsten (Median auf „normal“ um Tag 500, auf „schwer“ darüber).

## 3. Hosten und Beitreten (für Spieler)

Titelbild → **Mehrspieler**. Name eintragen (mit Steam ist der Steam-Name vorbelegt).

**Über Steam hosten** (wenn Steam läuft): "Über Steam hosten", vorher "Nur Freunde" oder
"Öffentlich" wählen. In der Lobby "Freunde einladen" – oder die Freunde wählen in ihrer
Freundesliste "Spiel beitreten". Keine Adresse, keine Portweiterleitung. Wer eine Einladung
annimmt, landet vom Titelbild aus direkt in der Lobby; aus einer laufenden Partie heraus fragt
das Spiel erst nach (eine Solopartie wird vorher gespeichert). Mit "Zusätzlich per Adresse
öffnen" ist dieselbe Lobby auch für Mitspieler ohne Steam erreichbar.

**Per Adresse hosten** (LAN, VPN, Portweiterleitung): Port stehen lassen (47800) oder ändern,
"Per Adresse hosten". Beim ersten Mal fragt die **Windows-Firewall**, ob das Spiel im Netzwerk
kommunizieren darf – für "Private Netzwerke" zulassen, sonst kommt niemand herein. Die Lobby
zeigt die Adressen des Rechners im lokalen Netz mit "Kopieren".

**Beitreten per Adresse:** Adresse des Hosts eingeben, "Beitreten". Ohne Portangabe gilt 47800.

Welche Adresse funktioniert:

- **Gleiches Netz (LAN/WLAN):** die lokale Adresse des Hosts. Funktioniert ohne Weiteres.
- **Über das Internet:** Der Host muss in seinem Router **den Port (TCP) an seinen PC
  weiterleiten** und den Freunden seine öffentliche IP-Adresse geben. Bei vielen Anschlüssen
  (DS-Lite/CGNAT) ist eine IPv4-Weiterleitung gar nicht möglich – dann Steam oder ein VPN nehmen.
- **VPN:** Alle installieren dasselbe VPN-Werkzeug für Spielernetze (z. B. Tailscale, ZeroTier,
  Radmin VPN) und verwenden die Adresse, die der Host dort hat.

**In der Lobby:** freien Konzern anklicken, Doktrin wählen (nur erworbene), "Bereit" melden.
Der Host stellt den Modus (Versus oder Koop – Koop nur zu zweit oder zu dritt), die Schwierigkeit und – wer will – einen Startwert ein, kann Spieler entfernen und
startet, sobald mindestens zwei Spieler da sind, jeder einen Konzern hat und alle bereit sind
(beides prüft auch das Relay: ohne Konzern oder Bereitschaft lehnt es den Start ab).
Plätze, die niemand nimmt, führt die KI.

**In der Partie:** Leertaste pausiert für alle, das Tempo stellt der Host. Enter öffnet den
Chat. Ereignisse erscheinen als Karte rechts über der Karte, mit Frist. Menü → "Partie
verlassen" (mit Rückfrage; beim Host endet die Partie für alle). Nach der Schlussbilanz holt der
Host mit "Zurück zur Lobby" alle gemeinsam zurück; jeder kann stattdessen "Verlassen".

Wissen sollte man: Die Verbindung per Adresse ist **unverschlüsselt** und die Lobby hat **kein
Passwort**. Wer den Port erreicht und dieselbe Spielversion hat, kann einen freien Platz belegen
(der Host kann entfernen). Nur mit Leuten spielen, denen man traut.

## 4. Was es noch NICHT gibt

- **Steam ist angebunden, aber nur mit einem Konto geprüft.** Hosten über Steam, Einladen,
  Beitritt über Einladung/Freundesliste, Rich Presence und Errungenschaften sind in der
  Oberfläche verdrahtet. Mit echtem Steam geprüft ist der Weg des Hosts (Lobby anlegen,
  Einladungsdialog aufrufen, zusätzlich per Adresse öffnen, verlassen); der Beitritt eines
  zweiten Kontos über Steam ist nur mit nachgebautem Steam geprüft. Solange die Test-App-ID 480
  eingetragen ist, führt Steam das Spiel als "Spacewar". Einzelheiten und die Liste dessen, was
  vor einem Release in Steamworks zu tun ist: `docs/STEAM-INTEGRATION.md`.
- **Keine Spielliste.** Öffentliche Steam-Lobbys werden angelegt, aber es gibt noch keinen
  Bildschirm, der sie auflistet (`steam.listLobbies()` wäre die Grundlage).
- **Per Adresse: keine NAT-Durchdringung**, kein UPnP: ohne Portweiterleitung oder VPN kein
  Spiel über das Internet (dafür ist der Weg über Steam da). **Nur IPv4** beim Hosten aus dem
  Spiel (eigenständig: `npm run relay -- --host ::`).
- **Kein Schutz vor Schummeln.** Im Lockstep hat jeder Teilnehmer den vollständigen
  Spielzustand – auch das, was die Oberfläche verbirgt (Kasse und Pläne der anderen). Ein
  manipuliertes Programm kann alles sehen; ändern kann es nur den eigenen Zustand, was als
  Abweichung auffällt und vom Host überschrieben wird. Der Host ist maßgeblich.
- **Per Adresse: keine Verschlüsselung, keine Anmeldung, kein Lobby-Passwort.**
- **Kein späterer Einstieg neuer Spieler**, keine Zuschauer, höchstens 4 Spieler.
- **Keine Hostübergabe**, wenn der Host aus dem Spiel heraus hostet: Geht er, endet die Partie.
  Jeder hat zwar den vollständigen Zustand, ein Weiterspielen allein daraus ist aber nicht gebaut.
- **Kein Speichern, kein Laden** von Mehrspielerpartien, **Wertung nur im Koop** (der Netzcode könnte
  einen geladenen Stand per Schnappschuss verteilen; eine Oberfläche dafür gibt es nicht).
- **Keine Anpassung an schlechte Leitungen** über das Stocken hinaus (keine automatisch
  wachsende Eingabeverzögerung).
- **Zurück in die Lobby nur nach Spielende über die Schlussbilanz** und nur durch den Host; aus
  einer laufenden Partie heraus bietet die Oberfläche es nicht an (das Relay könnte es).

## 5. Selbst ausprobieren: Host und Gast auf einem PC

**Automatisch (empfohlen als erster Schritt):**

```
npx vitest run tests/net.test.ts tests/net/steam.test.ts tests/netSession.test.ts
```

**Von Hand, zwei Fenster des Desktop-Programms (Entwicklermodus):**

1. Terminal 1: `npm run desktop:dev` – erstes Fenster. Terminal 2: `npm run desktop:dev2` –
   zweites Fenster mit eigenem Profil. Wer dabei nicht als "spielt Spacewar" bei Steam
   erscheinen will, setzt vorher `DW_STEAM=0`. Zwei Fenster mit demselben Steam-Konto können
   sich ohnehin nicht über Steam verbinden – auf einem PC immer per Adresse.
2. Erstes Fenster: Mehrspieler → Name → "Per Adresse hosten" (bei der Firewall-Frage
   "Zulassen").
3. Zweites Fenster: Mehrspieler → Name → Adresse `127.0.0.1` → "Beitreten".
4. Beide: Konzern wählen; Gast "Bereit"; Host "Partie starten". Leertaste lässt die Zeit laufen.
5. Zum Testen der Reparatur in einem Fenster (F12, Konsole) den Zustand verändern, z. B.
   `__dw.state.corps.dyna.credits += 1` beim Gast: Es erscheint "Nicht mehr im Gleichschritt…",
   kurz darauf "Wieder im Gleichschritt". Zweites Fenster schließen: Der Host wartet 20 s, dann
   übernimmt die KI. Neu starten → Mehrspieler → "Zurückkehren".
   Achtung: Speichert jemand währenddessen eine Quelldatei, lädt Vite beide Fenster neu.

**Mit dem gebauten Spiel:** `DynaWarrior.exe` starten und hosten; für das zweite Fenster
`DynaWarrior.exe --dw-profile=2` (eigenes Profil, sonst verhindert die Ein-Instanz-Sperre den
Start) und unter `127.0.0.1` beitreten.

**Im Browser (nur Entwicklung):** `npm run relay -- --port 47800 --host 127.0.0.1` und
`npm run dev`, dann zwei Browserfenster. Im Browser lässt sich nicht hosten; beim eigenständigen
Relay ohne `--host-key` hostet, wer zuerst beitritt. Läuft das Relay mit `--host-key <Schlüssel>`,
gibt der Host die Adresse als `127.0.0.1:47800#<Schlüssel>` ein.

**Eigenständiges Relay** (z. B. auf einem Rechner, der immer läuft):
`npm run relay -- --port 47800` – Optionen mit `--help`.

**Geprüft wurde die Oberfläche** mit zwei echten Instanzen (Edge ferngesteuert gegen ein
eigenständiges Relay, und zwei Fenster des Desktop-Programms): Lobby, Plätze, Doktrinen, Chat,
Start, gleicher Tageszähler und gleicher Hash, Operationen beider Seiten, Tempo und Pause,
Ereigniskarte mit Antwort und mit verstrichener Frist, harter Abbruch einer Instanz mit
KI-Übernahme und Rückkehr, erzwungene Abweichung mit Abgleich, Schlussbilanz, zurück zur Lobby,
zweite Partie, Verlassen – auch mit einer Instanz auf Englisch und einer auf Deutsch über 110
Tage ohne Abweichung. Zuletzt (nach dem Aufräumen, `npm run desktop:dev` + `desktop:dev2`,
Englisch gegen Deutsch): Spielerleiste mit Schonfrist und Sektorziel, acht Operationen ohne
Rollen bei 1600×900, Einstimmen bis zur Lauscher-Marke auf beiden Rechnern, Dämpfung durch den
anderen, Schlussbilanz, "Zurück zur Lobby" für beide ohne neue Verbindung, zweite Partie,
Verlassen und sofortiges erneutes Hosten auf demselben Port.
