# DynaWarrior – Release-Checkliste

Stand: 14. November 2026, Version 0.1.0 (Build-Kennung `0.1.0+s6.r5`). Dieses Dokument sagt, was in den
Prüfdurchgängen wirklich geprüft wurde, was nicht, und was vor dem Verkauf noch zu tun ist.
Technik im Einzelnen: `docs/MULTIPLAYER.md`, `docs/STEAM-INTEGRATION.md`, `docs/STEAM.md`.

## 1. Bauen

```
npm install
npx tsc --noEmit        # Typprüfung
npx vitest run          # 340 Tests (2 übersprungen)
npm run dist:win        # Build + Paketierung
```

- **Depot-Ordner für Steam: `release/win-unpacked/`** (rund 317 MB, vollständig hochladen,
  einschließlich `resources/app.asar.unpacked/` und der beiden Lizenzdateien).
- ZIP für Tester ohne Steam: `release/DynaWarrior-0.1.0-win-x64.zip` (rund 137 MB).
- `dist:win` meldet mehrmals „directory rename failed … EPERM“ und weicht dann auf Kopieren aus. Das ist
  harmlos. Alles andere wäre ein Befund. „no code signing certificate“ ist erwartet (siehe 4).
- Im Paket liegen keine `steam_appid.txt`, keine Source-Maps, keine Tests und keine Entwicklerskripte
  (geprüft am Inhalt von `app.asar`).
- Chromium-Sprachpakete (`electronLanguages`): de, en-US, es, fr, ja, zh-CN. Sie betreffen nur Chromiums
  eigene Texte, nicht das Spiel; ergänzt wurden sie, damit jede Spielsprache ihr Paket hat (wenige MB).

## 2. Was geprüft wurde – und wie

### 2a. Integrationsdurchgang (Karten, Koop, Kampagne, Einstellungen, Speicherplätze, Balance zusammen)

Die fünf großen Neuerungen entstanden getrennt; dieser Durchgang hat sie zusammen geprüft, im Browser
(Edge, unsichtbar, echte Klicks und Tasten) und im gepackten Programm.

**Behobene Fehler** (nach Schwere):

- Kampagne und Speicherstände: Ein verlorenes Kapitel verbrauchte die Partie. Wer danach einen älteren Stand
  lud und das Kapitel bestand, bekam nichts gutgeschrieben (kein Fortschritt, kein nächstes Kapitel). Jetzt
  verbraucht nur ein bestandenes Kapitel die Partie; es wird weiterhin genau einmal gewertet, auch nach
  Neustart und aus jedem Platz. Das Kapitelende sagt dazu „schon gewertet“, wenn es so ist.
- Kapitel 4 solo: Ein dritter KI-Konzern konnte Ostrava vor dem Spieler schlucken (gemessen 6 von 100
  Partien), das Kapitel war dann verloren. In Kapiteln mit dem Ziel „Konzern schlucken“ kann das Ziel-
  Hauptquartier jetzt nur ein Mensch übernehmen (`scenarioReserves`); `RULES_VERSION` ist deshalb 5.
- Nach einer schon gewerteten, noch einmal beendeten Partie bot das Titelbild weiter „Fortsetzen“ an.
- Die Speicherliste zeigte bei Kapitelständen nur die Karte; jetzt „Kapitel n · Karte“.
- Im Überweisen-Dialog (Koop) wechselten die Direktiven- und die Hilfe-Taste den Dialog.
- Lobby: Im Versus beschrieb die Schwierigkeit Kassen und KI-Stärke, die dort nicht mehr gelten. Jetzt steht
  dort ein eigener Hinweis (sechs Sprachen).
- Hauptmenü neu geordnet: Fortsetzen (mit Konzern, Tag, Kapitel oder Karte), Kampagne, Freie Partie,
  Mehrspieler; darunter Laden, Archiv, Hilfe, Einstellungen, Beenden.
- Archiv: Karte je Partie und eine Zeile zum Stand der Kampagne.
- Darstellung: Koop-Signalzeile im Sektorfenster auf 90 px gequetscht (alle Sprachen), Kapitelwahl der
  Lobby brach mitten im Wort um, Kartenbeschreibung und Modusbeschreibung abgeschnitten, „Taste drücken …“
  abgeschnitten, Kapitelübersicht bei 1280×720 abgeschnitten, offene Posten im englischen Spiel mit
  Komma der Systemsprache; Karte rückt unter der Zielanzeige weiter nach unten.
- Übersetzungen es/fr/ja/zh-CN der neuen Texte: rund 37 Zeilen es (Anrede usted statt tú, falsche Begriffe),
  fr fehlende geschützte Leerzeichen in rund 156 Zeilen und rund 40 inhaltliche Korrekturen, ja 22, zh-CN 19;
  in drei Sprachen war „quarters“ (Stadtviertel) als Quartal übersetzt.

**Im Browser geprüft (alles bestanden):**

- Solo: Kapitel beginnen, F5, Spielmenü (Uhr steht), Namen mit W/A/S/D/E/H/M tippen (steuert nichts),
  benannter Platz, gewinnen, F9 und Laden nach dem Ende und nach Neuladen (nie doppelt gewertet),
  verlieren → älterer Stand → bestehen (gewertet), Fortsetzen nach Neuladen mit gleichem Zustands-Hash;
  freie Partie mit ausgelosten Hauptquartieren auf allen drei Karten: F5, Neuladen, F9 vom Titel stellt
  Karte, Plätze und Stand genau wieder her.
- Netz, zwei Instanzen über ein Relay (51 Prüfungen): Lobby mit Modus, Karte, Auslosung, Schwierigkeit,
  Kapitel zugleich; Koop auf Tidewater, Mare Nostrum und Weltkarte, Versus auf Mare Nostrum, Koop-Kapitel 6
  (Tidewater), 3 (Mare Nostrum) und 1 (Welt) – jeweils gleicher Hash am Anfang, nach sechs Tagen, am Ende;
  Esc öffnet das Netzmenü, ohne anzuhalten; Einstellungen und Tastenbelegung mitten in der Partie; F5 legt
  nichts ab; Überweisung; Verbindungsabbruch, KI übernimmt, Wiedereinstieg im Koop und im Koop-Kapitel;
  Rückkehr in die Lobby mit erhaltenen Einstellungen; Wertung je einmal, auch nach Rückkehr in die beendete
  Partie. Dieser Lauf fand vor den letzten Änderungen an Texten, CSS und der Regel für Kapitel 4 statt und
  wurde im Browser nicht wiederholt; der Gleichschritt danach ist durch die Tests und den Lauf im gepackten
  Programm gedeckt.
- Automatische Überlaufprüfung `tests/ui/overflow-check.mjs` (Aufruf im Kopf der Datei): 1686 Ansichten in
  sechs Sprachen bei 1600×900 und 1280×720, ohne Befund (in drei parallelen Teilläufen; rund 2180 Treffer
  sind als gewollt ausgenommen, fast alle gekürzte Beschreibungen mit vollem Text im Tooltip); alle
  japanischen und chinesischen Zeichen haben eine Glyphe. Rund 45 Bilder wurden angesehen, die übrigen nur
  maschinell geprüft – vor allem zh-CN, Abspann A/B, die Rückfragen und die Hilfe in Koop und Kampagne.

**Im gepackten Programm geprüft (ferngesteuert, Fenster außerhalb des Bildschirms):**

- Solo (20 von 20 Prüfungen): neues Hauptmenü, Einstellungen ändern (stumm, Bildrate 30, Maus invertiert,
  Direktiven auf G, Sprache Deutsch), Kampagnenkapitel 1 beginnen, F5, bei 4× weiterspielen, Prozess hart
  beenden. Neustart: Sprache und alle Einstellungen sind da (Datei und Oberfläche), „Fortsetzen“ nennt das
  Kapitel und führt an den Tag des Abbruchs (Stand höchstens fünf Tage alt), Zielanzeige da, die umbelegte
  Taste wirkt, die Speicherliste zeigt „Kapitel 1 · Die Welt“, der Schnellspeicher lädt.
- Zwei Instanzen mit getrennten `--dw-profile` (17 von 17; Host Japanisch, Gast Spanisch): hosten per
  Adresse, gleiche Build-Kennung `0.1.0+s6.r5`, Host stellt die Kampagne ein, Koop-Kapitel 5 auf Tidewater
  mit gleichem Hash am Anfang, an Tag 14 und am Ende, Esc beim Gast hält nichts an, zurück in die Lobby
  (Host rückt auf Kapitel 6), Versus auf Mare Nostrum mit ausgelosten Hauptquartieren auf „schwer“, gleicher
  Hash am Anfang und an Tag 16, Gast verlässt, beide beenden normal.
- Mit Steam (App 480, ein Konto, 7 Sekunden; 7 von 7): Steam verfügbar, „Über Steam hosten“ legt eine Lobby
  an (nur Freunde), verlassen. Einladungsdialog und Overlay wurden **nicht** aufgerufen.
- Nicht im gepackten Programm, nur im Browser: Wiedereinstieg nach Verbindungsabbruch im Koop und im
  Koop-Kapitel, Koop auf den anderen Karten, „genau einmal werten“. Das Kapitelende im gepackten Lauf
  entstand durch einen Eingriff in den Spielstand des Hosts, nicht durch 200 gespielte Tage.

**Kampagnen-Balance** (Testspieler, „normal“, 300 Startwerte je Feld; Einzelheiten in `MULTIPLAYER.md` 2.10):
solo 44–89 %, Koop zu zweit 49–73 %, zu dritt 50–76 %. Kapitel 1 ist als Einstieg bewusst leicht (89 % solo),
Kapitel 6 solo liegt am unteren Rand (44–54 % je nach Startwerten).

**Nicht geprüft oder offen aus diesem Durchgang:**

- Lobby zu dritt und zu viert, Koop zu dritt im echten Programm (nur in den Tests und Bot-Läufen).
- „Schwer“ ist in der Kampagne stellenweise sehr hart (Kapitel 8 solo 14 %, Kapitel 4 im Koop 13–19 %).
- In Kapitel 3 schluckt solo in rund einem Drittel der Bot-Partien ein dritter Konzern den Gegenspieler
  (kein Ziel hängt daran, aber seine Vorstöße entfallen dann).
- Koop-Schlussbilanz bei 1280×720: Die letzte Zeile der Ergebnisliste liegt halb unter den Schaltflächen.
- In langen Sprachen kann bei 1280×720 die Zielanzeige einen Sektornamen neben dem eigenen Hauptquartier
  teilweise verdecken (Karte lässt sich verschieben).
- Der Abspann zeigt „Nicht unterzeichnet“ bei allen drei Enden – bitte entscheiden, ob das so gemeint ist.
- Sprachliche Entscheidungen für Muttersprachler: es „Partidas abiertas“ für offene Posten, ja „Quint“ in
  Lateinschrift, zh „那个数目“.
- Ton, Vollbild, Fenster im Vordergrund, Steam-Overlay und Einladungen: wie unten, nicht beobachtet.

### 2b. Früherer Durchgang (Grundspiel und Mehrspieler)

**Darstellung in allen sechs Sprachen.** Echter Browser (Edge, unsichtbar), echte Mausklicks, Seitenbilder.
Je Sprache bei 1600×900, dazu Englisch, Französisch, Japanisch und Chinesisch bei 1280×720: Titelbild,
Aufbau einer Partie, Lagebesprechung, Spielansicht mit Agent und Sektor, Lagebild, Direktiven, vier
Ereignisse (darunter drei „seltsame“), Hilfe, Archiv, vier Schlussbilder, Mehrspielerdialog, Lobby als
Host und Gast, Spielerleiste, acht Operationen, Ereigniskarte, Spielmenü, Schlussbild im Netz. Jedes
Bild wurde angesehen und zusätzlich maschinell auf abgeschnittenen Text, umbrechende Schaltflächen,
rohe Schlüssel und Platzhalter geprüft. Behoben wurde unter anderem:

- Kopfzeile bei 1280×720 in allen Sprachen zusammengeschoben (Datum fehlte, „Daten“ nur als „D…“).
- Sektornamen auf der Karte: weichen jetzt einander, den Seitenleisten und der Spielerleiste aus
  (vorher abgeschnitten oder übereinander, je nach Sprache und Fenstergröße).
- Akzente auf Großbuchstaben in der Kopfzeile abgeschnitten („CREDITS“ statt „CRÉDITS“).
- Chinesisch: Sektornamen in Fettschrift kaum lesbar; jetzt normale Stärke, größer, leicht gesperrt.
- „50 %“ und französische Satzzeichen brachen am Zeilenende um; Doppelpunkt und Aufzählungen folgen
  jetzt der Sprache.
- Schaltflächen von Lagebesprechung und Schlussbilanz waren bei kleinem Fenster erst nach Rollen zu sehen.
- Einzelne Übersetzungen (Liste im Prüfbericht): uneinheitliche Begriffe für die Aufsicht (es, ja),
  zu lange Texte (es, fr), wörtliche Bruchstücke (zh).

Schriften: Alle Zeichen der japanischen und chinesischen Texte haben eine Glyphe (kein Kästchen), in der
Oberfläche wie auf der Karte; Japanisch kommt aus Yu Gothic UI, Chinesisch aus Microsoft YaHei UI.

**Das gepackte Programm (`release/win-unpacked/DynaWarrior.exe`), ohne Steam, ferngesteuert:**

- Erster Start: Englisch, sechs Sprachen im Titelbild. Umschalten auf Chinesisch und Japanisch.
- Solopartie als Helix Biodyne mit gekaufter Doktrin, 21 Tage bei 4×, zwei Operationen per Klick.
- Normal beenden, neu starten: „Fortsetzen“ stellt Sprache und Stand genau wieder her (gleicher Tag,
  gleiche Kasse). **Neu:** Beim Schließen speichert das Spiel den laufenden Stand; vorher gingen bis zu
  vier Tage verloren.
- Prozess im Spiel hart beenden, neu starten: Sprache, Profil und Stand sind da (Stand höchstens fünf
  Tage alt, so ist es gedacht).
- Zwei Instanzen gegeneinander (Host Chinesisch, Gast Französisch): hosten per Adresse, beitreten über
  `127.0.0.1`, Plätze, bereit, Start, 42 Tage mit gleichem Zustands-Hash, je eine Operation beider
  Seiten beim anderen sichtbar, Pause und Tempo durch den Host, Gast hart beendet, KI übernimmt, Gast
  startet neu und kehrt zurück, erzwungenes Ende, gleiches Ergebnis, zurück zur Lobby, verlassen.
  31 von 31 Prüfungen bestanden.
- Mit Steam (App 480, ein Konto, 8 Sekunden): Steam verfügbar, „Über Steam hosten“ legt eine Lobby an,
  verlassen. Der Einladungsdialog wurde in diesem Durchgang **nicht** aufgerufen (siehe 3).

**Einschränkungen dieser Prüfung, ehrlich:**

- Alle Programmstarts liefen mit dem Testschalter `--dw-hidden=offscreen` (Fenster außerhalb des
  Bildschirms, ohne Fokus, ohne Ton, ohne Steam-Overlay). **Vollbild beim ersten Start wurde deshalb
  nicht beobachtet**, sondern am Quelltext nachvollzogen: Ohne `window-state.json` gilt
  `DEFAULT_STATE.fullscreen = true`, und `ready-to-show` ruft `setFullScreen(true)`. Bitte einmal
  selbst mit frischem Profil starten.
- Im gepackten Programm gibt es keinen Entwicklerzugang. Der Zustands-Hash wurde von außen mit
  derselben Rechenvorschrift wie `hashState` über den Spielstand im Speicher gebildet.
- Das erzwungene Ende entstand durch einen Eingriff in den Spielstand des Hosts, nicht durch 400
  gespielte Tage.
- Ton wurde nicht geprüft.

## 3. Was NICHT geprüft ist – das braucht dich

| Thema | Was fehlt |
| --- | --- |
| Steam mit zwei Konten | Einladung verschicken und annehmen, „Spiel beitreten“, P2P zwischen zwei Rechnern, Kaltstart per Einladung. Geht erst mit eigener App-ID. Anleitung: `docs/STEAM-INTEGRATION.md` Abschnitt 8 |
| Einladungsdialog und Overlay | Ob der Dialog erscheint und sich bedienen lässt (Shift+Tab). In diesem Durchgang bewusst nicht aufgerufen, weil kein Fenster auf dem Bildschirm erscheinen durfte |
| Internet zwischen zwei Haushalten | Portweiterleitung, VPN, echte Laufzeiten, Verbindungsabbrüche. Geprüft ist nur ein Rechner über `127.0.0.1` |
| Übersetzungen es, fr, ja, zh-CN | Maschinell übersetzt und maschinell gegengelesen. Geprüft sind Darstellung und einheitliche Begriffe, nicht Stil und Ton. Muttersprachler sollten gegenlesen, vor allem die 51 Ereignisse und die Texte der Kampagne |
| Spielspaß und Balance | Kein Mensch hat eine ganze Partie, ein Kapitel oder eine Koop-Partie gespielt. Alle Zahlen (Solo, Versus, Koop, Kampagne) stammen aus Bot-Läufen |
| Fairness der Plätze | In Bot-Partien zu zweit und zu dritt schneidet Dyna (Mitte der Karte) schlechter ab. Mit Menschen prüfen und nachstellen |
| Steam Cloud | Nicht verbunden. Spielstände liegen nur lokal unter `%APPDATA%\DynaWarrior\store\` |
| Errungenschaften | 72 Stück (davon 4 Koop, 10 Kampagne) samt je zwei Symbolen in Steamworks anlegen und veröffentlichen. Tabelle: `npm run steam:achievements` (die Liste in `STEAM-INTEGRATION.md` 9.3 nennt noch „15000 Cr“; das Spiel schreibt jetzt „15,000“) |
| Rich Presence | Texte in Steamworks hochladen, zusätzlich für es, fr, ja, zh-CN |
| Fenstergrößen | Geprüft sind 1600×900 und 1280×720. Nicht geprüft: 4K, Ultrawide, Windows-Skalierung über 100 % |
| Andere Rechner | Nur dieser PC (Windows 11). Kein Windows 10, kein Steam Deck, kein Rechner ohne die Schriften Bahnschrift, Yu Gothic UI, Microsoft YaHei UI |

## 4. Platzhalter und offene Enden im Projekt

- **App-ID 480** in `desktop/steam-config.cjs` (Valves Test-App „Spacewar“). Die einzige Stelle.
- **`description` und `author` in `package.json`** sind als PLACEHOLDER markiert. `author` landet in den
  Eigenschaften der `.exe`. Bitte Namen oder Firma eintragen.
- **Icon** ist ein erzeugter Platzhalter (`desktop/icon.ico`, `desktop/icon.png`).
- **Keine Code-Signatur.** Wer die ZIP direkt lädt, kann eine SmartScreen-Warnung sehen.
- **Shopseite:** Grafiken, Screenshots, Trailer und Texte fehlen.
- Kleinigkeiten, die blieben: Bei sechs Operationen wird eine zweizeilige Beschreibung in Spanisch
  manchmal gekürzt (voller Text im Tooltip). Im Archiv rutscht bei langen Titeln die Belohnung in die
  zweite Zeile. Das spanische Kurzdatum im Protokoll hat keine führende Null. Im Mehrspieler kann der
  Hinweis für die ersten Züge bei 1280×720 dreizeilig werden.

## 5. Vor dem Verkauf, nach Dringlichkeit

1. Eigene App-ID eintragen, neu bauen, als Depot hochladen, über Steam installieren und starten.
2. Mit zwei Konten und zwei Rechnern die Anleitung in `STEAM-INTEGRATION.md` Abschnitt 8 durchspielen,
   einschließlich Kaltstart per Einladung und Overlay.
3. Einmal sichtbar starten: Vollbild beim ersten Start, F11, Ton, Schließen und Fortsetzen.
4. Mit Menschen spielen: die Kampagne von vorn bis hinten (solo und ein paar Kapitel im Koop), mehrere ganze
   Solopartien, Koop zu zweit und zu dritt, Versus zu zweit bis zu viert, auf allen drei Karten. Auf Spielspaß,
   Länge und die Schwierigkeit der Kapitel achten (Kapitel 6 solo, alles auf „schwer“).
5. Eine Partie über das Internet zwischen zwei Haushalten (Steam und per Adresse).
6. Übersetzungen es, fr, ja, zh-CN gegenlesen lassen – oder diese Sprachen im Shop nicht als unterstützt
   angeben.
7. Errungenschaften mit Symbolen und Rich-Presence-Texte in Steamworks anlegen und veröffentlichen.
8. `author` und `description` eintragen, echtes Icon, Shopgrafiken, Screenshots, Trailer.
9. Entscheiden: Steam Cloud (Auto-Cloud auf `store\save.json` und `store\profile.json` ist der kurze Weg)
   und Code-Signatur.
10. Auf einem zweiten Rechner prüfen (Windows 10, andere Auflösung und Skalierung, möglichst Steam Deck).
