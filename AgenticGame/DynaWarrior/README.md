# DynaWarrior

Cyberpunk-Strategiespiel für Windows (Steam) – läuft zum Entwickeln auch im Browser. Du bist der
Vorstand eines von vier Konzernen, schickst Agenten in die Sektoren einer von drei Karten und ringst um die
Welt: gegen drei KI-Konzerne oder mit zwei bis vier Spielern im Netz. Unter den Marktdaten liegt
der „Unterton“: Er macht stärker, wer ihm zuhört, und er frisst alle auf.

## Was drin ist

- **Einzelspiel:** vier spielbare Konzerne, drei Schwierigkeitsgrade, acht Operationen, Direktiven,
  51 Ereignisse mit Entscheidungen, mehrere Enden (Dominion, Konvergenz, Liquidation,
  Übernahme). Spielstand wird laufend gesichert.
- **Kampagne „Fortführungsprognose“:** acht Kapitel mit durchgehender Handlung, eigenen Zielen je Kapitel
  (Sektor halten, Rivalen schlucken, Rücklagen bilden, durchhalten, Resonanz im Band halten, stille Sektoren
  wieder öffnen), drei Enden, Sternen je Kapitel, einem Veteranen und Entscheidungen, die mitwandern. Solo und
  zu zweit oder zu dritt im Koop spielbar (`docs/MULTIPLAYER.md`, Abschnitt 2.10).
- **Abwechslung und Langzeitziele:** sechs Doktrinen, elf Auflagen (mehr Wertung für mehr Risiko),
  drei Karten (die Welt, der Mittelmeerring „Mare Nostrum“, die ertrunkene Megastadt „Tidewater“) und
  auf Wunsch ausgeloste Hauptquartiere, ausgewürfelte Weltlagen, Aktenvermerke der Agenten, Schlusswertung mit Rang, Firmenarchiv mit
  72 Vermerken (Errungenschaften, davon 4 für den Koop-Modus und 10 für die Kampagne), Freischaltungen und eine Tagesdirektive mit festem Startwert.
- **Mehrspieler (2–4 Spieler):** deterministischer Lockstep ohne Server. Ein Spieler hostet aus
  dem Spiel heraus – über Steam (Freunde, ohne Portweiterleitung) und/oder per Adresse (LAN, VPN).
  Lobby mit Konzern- und Doktrinwahl, Chat, Pause für alle, Abgleich bei Abweichungen, Rückkehr
  nach Verbindungsabbruch, KI übernimmt ausgefallene Spieler, nach der Partie zurück in die Lobby.
  Zwei Modi, die der Host in der Lobby wählt: **Versus** (jeder für sich) und **Koop** (2–3 Menschen
  als Bündnis gegen das Kartell der KI-Konzerne: gemeinsames Sektorziel, Überweisungen, Signale,
  Schulterschluss, Rettung gefallener Verbündeter; Regeln in `docs/MULTIPLAYER.md`, Abschnitt 2.9).
  Eigene Regeln: Schonfrist der Hauptquartiere, sinkendes Sektorziel, sichtbarer Anteil am
  Unterton („Lauscher“), Operation „Dämpfung“.
- **Steam:** Lobbys, Einladungen, Beitritt über die Freundesliste, Rich Presence,
  Errungenschaften. Das Spiel läuft auch ganz ohne Steam.
- **Hauptmenü:** Fortsetzen (mit Konzern, Tag und Kapitel oder Karte des laufenden Standes), Kampagne, Freie
  Partie, Mehrspieler; darunter Laden, Konzernarchiv, Hilfe, Einstellungen, Beenden. Die Tagesdirektive
  steht im Dialog der freien Partie.
- **Einstellungen und Speichern:** Spielmenü mit Esc (im Mehrspieler ein eigenes Menü, das die Partie nicht anhält); Einstellungen für Ton (Gesamt, Musik, Effekte),
  Anzeige (Vollbild, Größe der Oberfläche, Bildeffekte, weniger Blitzen und Wackeln, Bildrate),
  Steuerung (Maus invertieren für Ziehen und Zoom-Rad, Tempo, Scrollen mit Tasten und am Rand, frei
  belegbare Tasten) und Spielablauf. Schnellspeichern mit F5, Schnellladen mit F9, dazu der laufende
  Stand und acht benannte Speicherplätze. Regeln dazu stehen unten unter „Speichern, Laden und Wertung“.
- **Sprachen:** Englisch (Standard), Deutsch, Spanisch, Französisch, Japanisch und vereinfachtes
  Chinesisch, umschaltbar im Titelbild. Die letzten vier sind maschinell übersetzt und noch nicht von
  Muttersprachlern gegengelesen (siehe `docs/RELEASE-CHECKLIST.md`).
- **Eigene Technik:** kleine Engine ohne Fremdbibliotheken im Fenster (Schleife, Kamera, Eingabe,
  deterministischer Zufall), Canvas-Karte, prozedurales Audio und prozedurale Bilder – keine
  Bild- oder Tondateien.

## Starten

```
npm install
npm run dev            # Browser, http://localhost:5173 (nur Einzelspiel und Beitritt per Adresse)
npm run desktop:dev    # Desktop-Programm im Entwicklermodus (Vite + Electron, F12 = Konsole)
npm test               # alle Tests
```

`?demo` an der URL überspringt den Startbildschirm.

### Alle Skripte

| Befehl | Wirkung |
| --- | --- |
| `npm run dev` | Vite-Entwicklungsserver für den Browser |
| `npm test` | Vitest: Simulation und Balance, Netzcode mit echtem Relay, Steam mit nachgebautem Steam, Übersetzungen, Speicher |
| `npm run build` | Typprüfung (`tsc --noEmit`) und Produktionsbuild nach `dist/` |
| `npm run desktop` | Build und Start in Electron aus `dist/` |
| `npm run desktop:dev` | Vite auf Port 5173 + Electron-Fenster mit Hot Reload |
| `npm run desktop:dev2` | zweites Fenster mit eigenem Profil am Dev-Server des ersten – Host und Gast auf einem PC |
| `npm run desktop:nosteam` | wie `desktop`, aber ohne Steam (erscheint nicht als „spielt Spacewar“) |
| `npm run relay` | eigenständiges Relay für den Mehrspieler: `npm run relay -- --port 47800` (Optionen mit `--help`) |
| `npm run dist:win` | Build + Paketierung für Windows x64 nach `release/` (Ordner für das Steam-Depot und ZIP) |
| `npm run steam:achievements` | gibt die Errungenschaften als Tabelle für Steamworks aus |

Nützliche Schalter des Desktop-Programms: `--dw-profile=<name>` (eigenes Profil, z. B. für eine
zweite Instanz), `--dw-no-steam` oder `DW_STEAM=0` (ohne Steam), `--dw-no-overlay`.
Nur für automatische Tests: `--dw-hidden` bzw. `DW_HIDDEN=1` startet das Programm, ohne je ein Fenster
zu zeigen oder den Fokus zu nehmen (kein Vollbild, kein Taskleisteneintrag, kein Steam-Overlay, die
gespeicherte Fenstergröße bleibt unberührt); `--dw-hidden=offscreen` zeigt das Fenster ohne Fokus weit
außerhalb des Bildschirms. Ohne den Schalter ändert sich nichts.

## Aufbau

```
src/
  engine/        Schleife, Kamera, Eingabe, deterministischer Zufall, prozedurales Audio
  game/          reine Simulation ohne DOM
    sim.ts         Tagesschritt, Operationen, KI, Regeln (auch die des Mehrspielers)
    commands.ts    alles, was den Spielstand ändert, ist ein Kommando
    story.ts       Ereignisse und Entscheidungen
    modifiers.ts   Doktrinen, Auflagen, Weltlagen, Aktenvermerke
    legacy.ts      Schlusswertung, Vermerke, Profil, Tagesdirektive
    campaign.ts    die acht Kapitel der Kampagne; scenario.ts wertet ihre Ziele aus (Zustand: GameState.scenario)
    data.ts        Inhalte und Balance
    maps.ts        Kartenregister: Sektoren, Verbindungen, Land, Plätze, Bohrloch, Siegziel je Karte
  net/           Mehrspieler ohne Spielwissen: Protokoll, Lockstep, Lobby, Transporte (WebSocket, Steam)
  render/        Canvas-Karte mit Nachbearbeitung, prozedurale Bilder
  ui/            Oberfläche als DOM-Overlay (hud.ts, netHud.ts, style.css)
  i18n/          Übersetzungen: locales/<sprache>/<namensraum>.json
  session.ts     Sitzung im Einzelspiel; netSession.ts dasselbe im Gleichschritt
  settings.ts    Einstellungen und Tastenbelegung (Vorgaben, Prüfung, Versionen); ui/settingsUi.ts zeigt sie
  saves.ts       Speicherplätze der Solopartien und die Regeln für Speichern, Laden und Wertung
  multiplayer.ts Steuerung: Hosten, Beitreten, Lobby, Partie, Rückkehr, Einladungen
  storage.ts     der eine Ort für alles, was dauerhaft abgelegt wird
  main.ts        verbindet alles
desktop/
  main.cjs, preload.cjs   Electron-Hauptprozess und die Brücke window.dwDesktop
  relay.cjs               Relay und Lobby-Server (im Spiel oder eigenständig)
  host-session.cjs        ein Relay, mehrere Zugänge (Adresse, Steam)
  steam*.cjs              Steam-Dienst, Verbindungsschicht, Rahmung, Einstellungen
  store.cjs               Spielstand und Einstellungen als Dateien (übersteht harte Abbrüche)
tests/           Vitest; tests/ui/overflow-check.mjs prüft die Dialoge in allen Sprachen im echten Browser auf Überläufe
docs/            MULTIPLAYER.md, STEAM-INTEGRATION.md, STEAM.md, INTEGRATION-DEPTH.md
```

Grundsätze, die den Mehrspieler tragen: Die Simulation ist deterministisch (nur `rand(state)`,
keine Uhr), der Spielstand ist reines JSON und enthält keinen übersetzten Text, und jede Änderung
läuft über ein Kommando. Einzelheiten und Regeln für neue Inhalte: `docs/MULTIPLAYER.md`.

## Eine Sprache hinzufügen

1. `src/i18n/locales/en` kopieren und nach dem Sprachcode benennen (z. B. `fr`).
2. In allen Dateien die Werte übersetzen; Schlüssel, Platzhalter wie `{name}` und HTML wie `<b>`
   bleiben unverändert. `meta.json` enthält den Namen der Sprache für den Umschalter. Mehrzahlformen
   enden auf `_one`, `_other` (je nach Sprache auch `_few`, `_many` …); `_other` ist Pflicht.
3. Fertig – die Sprache erscheint von selbst im Titelbild. `npm test` prüft, dass keine Schlüssel
   oder Platzhalter fehlen (`tests/i18n.test.ts`).

Die Namensräume: `ui` (Oberfläche), `game` (Stammdaten, Protokoll, Operationen), `story`
(Ereignisse), `mods` (Doktrinen, Auflagen, Weltlagen), `legacy` (Wertung, Vermerke, Archiv),
`coop` (Koop-Modus), `campaign` (Kampagne), `meta`. Schriften für Kyrillisch und CJK sind in `src/ui/style.css` vorbereitet. Für den
Steam-Build die Sprache außerdem in `package.json` unter `build.electronLanguages` eintragen.

## Steam

- **Die App-ID steht an genau einer Stelle: `desktop/steam-config.cjs`.** Dort ist noch der
  Platzhalter 480 eingetragen (Valves Test-App „Spacewar“); vor dem Release ersetzen. Eine
  `steam_appid.txt` braucht das Spiel nicht.
- Technik und Stand der Anbindung: `docs/STEAM-INTEGRATION.md`. Veröffentlichen (Konto, Depot,
  Shopseite, Checkliste): `docs/STEAM.md`.

## Wo das Spiel speichert

Im Desktop-Programm unter `%APPDATA%\DynaWarrior\store\` als einzelne JSON-Dateien (laufender
Stand `save.json`, Schnellspeicher `slot-quick.json`, benannte Plätze `slot-a.json` … `slot-h.json`,
Einstellungen `settings.json`, Profil, Sprache, letzter Aufbau, Mehrspieler-Name und -Adresse); im
Entwicklermodus `store-dev`, im Browser `localStorage`. Die Fenstergröße und ob das Spiel im Vollbild
läuft, steht in `window-state.json` daneben.

### Speichern, Laden und Wertung

- Gespeichert und geladen werden nur Solopartien. Eine Mehrspielerpartie läuft im Gleichschritt auf
  allen Rechnern; dort sind Speichern und Laden abgeschaltet und im Spielmenü erklärt.
- Jeder Stand trägt `SAVE_VERSION`. Stände anderer Versionen erscheinen in der Liste als
  „inkompatibel“, Unlesbares als „beschädigt“; beides lässt sich löschen, aber nicht laden.
- Eine Partie wird genau einmal gewertet. Jede Partie hat eine Kennung, die in all ihren Ständen
  steht; ist sie einmal im Konzernarchiv, zählt sie kein zweites Mal – auch nicht, wenn ein älterer
  Stand geladen und anders zu Ende gespielt wird. Vor dem Ende laden und neu versuchen ist erlaubt,
  wie in jedem Einzelspielerspiel.
- Kampagne: Ein bestandenes Kapitel wird je Partie genau einmal gutgeschrieben (Sterne, offene Posten,
  Veteran, Firmenwert); wer danach einen älteren Stand lädt und es noch einmal beendet, sieht den Hinweis
  „schon gewertet“. Ein verlorenes Kapitel hinterlässt nichts im Profil und verbraucht die Partie nicht:
  älteren Stand laden und doch bestehen zählt. Die Speicherliste nennt bei Kapitelständen Kapitel und Karte.
- Tagesdirektive: kein Speichern von Hand und kein Zurückladen des eigenen laufenden Standes. Die
  Partie wird jeden Spieltag gesichert und lässt sich nach dem Beenden fortsetzen, aber nicht
  zurückdrehen. Sie von vorn zu beginnen bleibt möglich; für den Tag zählt die beste Wertung.

## Bekannte Grenzen

- Steam läuft mit der Test-App-ID 480; der Beitritt eines zweiten Kontos über Steam ist nur mit
  nachgebautem Steam getestet. Errungenschaften und Rich-Presence-Texte müssen in Steamworks erst
  angelegt werden. Spielstände sind nicht mit der Steam Cloud verbunden.
- Mehrspieler: höchstens vier Spieler, kein späterer Einstieg, keine Zuschauer; Partien werden
  nicht gespeichert, und nur Koop-Partien und Kampagnenkapitel werden gewertet. Verlässt der Host die Partie, endet sie für alle. Per
  Adresse gibt es weder Verschlüsselung noch Passwort und keine NAT-Durchdringung (dafür Steam
  oder ein VPN). Kein Schutz vor manipulierten Programmen – nur mit Leuten spielen, denen man traut.
- Nur Windows x64 ist paketiert und getestet. Icon und Shopgrafiken sind Platzhalter.
- Mindestgröße des Fensters 1280×720; ausgelegt ist die Oberfläche auf 1600×900 und größer.
