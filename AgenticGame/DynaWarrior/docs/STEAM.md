# DynaWarrior auf Steam veröffentlichen

Stand: November 2026. Dieses Dokument beschreibt, was technisch vorhanden ist und was du
selbst erledigen musst. Gebühren, Fristen und Bildformate ändert Valve gelegentlich –
verbindlich ist immer die aktuelle Steamworks-Dokumentation
(<https://partner.steamgames.com/doc/home>).

## 1. Was im Projekt vorhanden ist

| Befehl | Wirkung |
| --- | --- |
| `npm run desktop` | Web-Build (`npm run build`) und Start in Electron aus `dist/` |
| `npm run desktop:dev` | Vite-Dev-Server auf Port 5173 + Electron-Fenster mit Hot Reload |
| `npm run dist:win` | Web-Build + Paketierung für Windows x64 nach `release/` |
| `npm run desktop:icon` | erzeugt das Platzhalter-Icon neu |
| `npm run desktop:nosteam` | wie `desktop`, aber ohne Steam (erscheint nicht als "spielt Spacewar") |
| `npm run steam:achievements` | gibt die Errungenschaften des Spiels als Tabelle für Steamworks aus |

Ergebnis von `npm run dist:win`:

- `release/win-unpacked/` – entpackter Spielordner mit `DynaWarrior.exe` (ca. 310 MB,
  fast alles davon ist die Electron/Chromium-Laufzeit). **Das ist der Ordner für das Steam-Depot.**
- `release/DynaWarrior-0.1.0-win-x64.zip` – derselbe Inhalt als ZIP (ca. 136 MB), z. B. für
  Tester ohne Steam. Es gibt bewusst keinen Installer; Steam installiert selbst.

Verhalten des Desktop-Fensters (`desktop/main.cjs`): Vollbild beim ersten Start,
F11 oder Alt+Enter schaltet um, Fenstergröße und Vollbildzustand werden in
`%APPDATA%\DynaWarrior\window-state.json` gespeichert, nur eine Instanz gleichzeitig,
externe Links öffnen im Standardbrowser.

### Bekannte Lücken im Build

- **Icon ist ein Platzhalter.** `desktop/icon.png` / `desktop/icon.ico` (cyanfarbene Raute auf
  dunklem Grund) werden von `desktop/make-icon.cjs` erzeugt. Vor dem Release durch echtes
  Artwork ersetzen; die `.ico` sollte dann mehrere Größen enthalten (16–256 px).
- **Keine Code-Signatur.** electron-builder meldet „no code signing certificate configured,
  signing is skipped“. Beim Start über Steam stört das in der Regel nicht; wer die ZIP direkt
  herunterlädt, kann eine SmartScreen-Warnung sehen. Ein Zertifikat kostet Geld und ist
  optional.
- **`author` fehlt in `package.json`** (Hinweis von electron-builder). Trage dort deinen Namen
  oder Firmennamen ein; er landet in den Datei-Eigenschaften der `.exe`.
- **Nur Windows x64.** Kein macOS-/Linux-Build. Ob das Spiel auf dem Steam Deck über Proton
  sauber läuft, ist nicht getestet.
- Die Dateien `LICENSE.electron.txt` und `LICENSES.chromium.html` im Spielordner müssen
  mit ausgeliefert werden (Lizenzpflicht), also nicht aus dem Depot löschen.
- **Die Steam-App-ID ist ein Platzhalter (480 = "Spacewar", Valves Test-App).** Vor dem Release
  in `desktop/steam-config.cjs` die eigene ID eintragen, sonst erscheint das Spiel bei Steam als
  Spacewar. Siehe `docs/STEAM-INTEGRATION.md`.
- Der Ordner `resources/app.asar.unpacked/` (darin `steam_api64.dll` und das native
  Steam-Modul) gehört zum Spiel und muss vollständig ins Depot. Eine `steam_appid.txt` gehört
  **nicht** ins Depot; das Projekt legt keine an.

## 2. Was du selbst erledigen musst

### 2.1 Steamworks-Partnerkonto

1. Auf <https://partner.steamgames.com> registrieren (als Privatperson oder Firma).
2. Identitäts-, Bank- und Steuerangaben ausfüllen (inkl. US-Steuerformular). Die Prüfung
   durch Valve dauert erfahrungsgemäß einige Tage.
3. Die einmalige Gebühr pro Spiel bezahlen („Steam Direct Fee“, zuletzt 100 US-Dollar; sie
   wird laut Valve ab einer bestimmten Umsatzschwelle verrechnet – aktuellen Betrag und
   Bedingungen siehe aktuelle Steamworks-Dokumentation).
4. Danach erhältst du eine **App-ID** und eine **Depot-ID**.

Zwischen Zahlung der Gebühr und frühestmöglichem Release liegt eine von Valve vorgegebene
Wartezeit, und die Shopseite muss eine Mindestzeit als „Demnächst verfügbar“ öffentlich sein.
Die genauen Fristen: siehe aktuelle Steamworks-Dokumentation. Plane realistisch mehrere
Wochen vom Kontoantrag bis zum Release ein.

### 2.2 Shopseite

Pflicht bzw. üblich (genaue Pixelmaße ändern sich, siehe Steamworks-Dokumentation,
Abschnitt „Store Page“ / „Graphical Assets“):

- Kapselgrafiken in mehreren Formaten (Header, kleine und große Kapsel, vertikale Kapsel)
  sowie Bibliotheksgrafiken (Bibliothekskapsel, Hero-Bild, Logo). Kapseln zeigen Logo und
  Artwork, keine Screenshots, Wertungen oder Werbetexte.
- Mindestens fünf Screenshots, die echtes Gameplay zeigen (16:9, mindestens 1920x1080
  empfohlen).
- Trailer: Valve erwartet mindestens ein Video bzw. empfiehlt es dringend; ob es formale
  Pflicht ist, siehe aktuelle Steamworks-Dokumentation. Zeige früh Gameplay.
- Kurzbeschreibung, ausführliche Beschreibung, Genres/Tags, unterstützte Sprachen,
  Systemanforderungen, Angaben zu Inhalten für Erwachsene (Fragebogen).
- Falls generative KI für Inhalte des Spiels verwendet wurde: Valve fragt das im
  Inhaltsfragebogen ab; wahrheitsgemäß ausfüllen.
- Rechtliches: Impressum/Support-Kontakt, ggf. Datenschutzerklärung und EULA.

Shopseite und Spiel-Build werden von Valve **getrennt geprüft**. Jede Prüfung dauert
üblicherweise einige Werktage; bei Beanstandungen beginnt die Runde neu. Reiche beides
deutlich vor dem geplanten Termin ein.

### 2.3 Preis

Den Preis legst du in Steamworks in US-Dollar fest; Valve schlägt Regionalpreise vor, die du
anpassen kannst. Preisänderungen und Rabatte unterliegen Regeln und Sperrfristen (siehe
aktuelle Steamworks-Dokumentation). Valve behält einen Anteil des Umsatzes ein; der
Standardsatz steht im Vertrag, den du bei der Registrierung annimmst. Dazu kommen
Umsatzsteuer, Rückerstattungen und ggf. Einkommensteuer. Eine Umsatzprognose kann dieses
Dokument nicht liefern – die meisten Spiele auf Steam verkaufen sich nur in kleinen
Stückzahlen.

### 2.4 Build hochladen (SteamPipe / steamcmd)

1. Build erzeugen: `npm run dist:win`.
2. Steamworks SDK herunterladen (Partnerseite). Darin liegt
   `tools/ContentBuilder/` mit `steamcmd.exe` unter `builder/`.
3. Eine Build-Datei anlegen, z. B. `tools/ContentBuilder/scripts/app_build_1234560.vdf`.
   `1234560` (App-ID) und `1234561` (Depot-ID) sind Platzhalter – durch deine IDs ersetzen:

   ```vdf
   "AppBuild"
   {
       "AppID" "1234560"
       "Desc" "DynaWarrior 0.1.0"
       "ContentRoot" "E:\ClaudeFable\projekte\DynaWarrior\release\win-unpacked"
       "BuildOutput" "..\output"
       "Depots"
       {
           "1234561"
           {
               "FileMapping"
               {
                   "LocalPath" "*"
                   "DepotPath" "."
                   "recursive" "1"
               }
               "FileExclusion" "*.pdb"
           }
       }
   }
   ```

4. Hochladen:

   ```bat
   steamcmd.exe +login DEIN_STEAM_BUILD_KONTO +run_app_build "..\scripts\app_build_1234560.vdf" +quit
   ```

   Steam Guard fragt beim ersten Mal nach einem Code. Empfehlenswert ist ein eigenes
   Steam-Konto nur für Uploads mit eingeschränkten Rechten.
5. In Steamworks unter **Installation → Allgemein** die Startoption setzen:
   ausführbare Datei `DynaWarrior.exe`, Betriebssystem Windows, 64 Bit.
6. Unter **SteamPipe → Builds** den hochgeladenen Build einem Branch zuweisen (zuerst einem
   eigenen Test-Branch, erst nach Freigabe `default`) und unter **Veröffentlichen** die
   Änderungen publizieren.
7. Das Spiel über den Steam-Client aus der eigenen Bibliothek installieren und testen, bevor
   du es zur Prüfung einreichst.

Den Installationsordner darf das Spiel nicht beschreiben – das tut es auch nicht; alle
veränderlichen Daten liegen unter `%APPDATA%\DynaWarrior`.

## 3. Steamworks-Anbindung: was da ist und was fehlt

Das Steamworks SDK ist über [`steamworks.js`](https://github.com/ceifa/steamworks.js) 0.4.0
eingebunden. Einzelheiten, Prüfstand, Testanleitung für zwei Konten und die Liste dessen, was
im Partnerbereich einzurichten ist: **`docs/STEAM-INTEGRATION.md`**. Kurzfassung:

**Vorhanden (Technik, noch ohne Knöpfe im Spiel):**

- Anmeldung bei Steam beim Start; ohne Steam läuft das Spiel normal weiter.
- Mehrspieler über Steam: Lobby (Freunde / öffentlich / nur Einladung), Einladung und
  "Spiel beitreten" über die Freundesliste, Verbindung über Steam-P2P **ohne
  Portweiterleitung**. Der Beitritt per Adresse bleibt als Rückfall.
- Rich Presence, Brücke für Errungenschaften und ganzzahlige Statistiken, Brücke für Steam Cloud.
- Steam-Overlay ist eingeschaltet (Chromium-Schalter gesetzt); **ob es auf echter Hardware
  sauber erscheint, muss noch von Hand geprüft werden.**

**Fehlt noch:**

- Die **eigene App-ID** (heute Platzhalter 480).
- Die **Oberfläche** für Hosten/Einladen/Beitreten über Steam und der Aufruf der
  Errungenschaften aus der Spielschicht.
- **Errungenschaften in Steamworks anlegen** (72 Stück, Liste in `docs/STEAM-INTEGRATION.md`
  9.3) samt Symbolen.
- **Steam Cloud für Spielstände** – die Brücke ist da, die Spielstände sind nicht angebunden.
- Ein Test mit **zwei echten Steam-Konten** (Einladung, Verbindung zwischen zwei Netzen).
- Bestenlisten, Workshop, Sammelkarten, DLC-Abfragen: nicht vorgesehen.
- Kein DRM. Optional lässt sich einstellen, dass ein direkt gestartetes Spiel sich über Steam
  neu startet (`restartThroughSteam`, ungeprüft).

Für einen Release ist nichts davon zwingend vorgeschrieben; Spieler erwarten aber zumindest
funktionierende Spielstände und oft Achievements.

### Spielstände heute

Spielstand, Profil und Einstellungen liegen als einzelne JSON-Dateien unter
`%APPDATA%\DynaWarrior\store\` (`save.json`, `profile.json`, `language.json`, …), geschrieben
vom Hauptprozess (`desktop/store.cjs`: erst Hilfsdatei, dann umbenennen). Eine Kopie liegt
weiterhin im `localStorage` des Electron-Profils; beim Start gilt die Datei. Folgen:

- Der Stand übersteht auch einen harten Abbruch kurz nach dem Speichern (geprüft).
- Er bleibt bei Updates und auch bei einer Deinstallation über Steam erhalten.
- Er wandert **nicht** auf einen anderen PC.
- `npm run desktop:dev` benutzt einen eigenen Ordner (`store-dev`), die Browser-Version nur
  `localStorage`: Spielstände aus der Entwicklung ersetzen nie die des gepackten Spiels.
- Wer von einer älteren Fassung kommt, behält alles: Was nur im `localStorage` liegt, wird beim
  ersten Lesen in die Dateien nachgetragen.
- Wie die Spielstände in die Steam Cloud kämen, steht in `docs/STEAM-INTEGRATION.md` 9.5. Der
  einfache Weg ist jetzt offen: Auto-Cloud auf `store\save.json` und `store\profile.json`
  richten – ganz ohne SDK-Code, aber mit der Test-App nicht prüfbar.

## 4. Checkliste vor dem Einreichen

- [ ] Echtes Icon statt Platzhalter, `author` in `package.json`, Versionsnummer gesetzt
- [ ] Eigene App-ID in `desktop/steam-config.cjs` (nicht mehr 480), keine `steam_appid.txt` im Depot
- [ ] Errungenschaften und Rich-Presence-Texte in Steamworks angelegt und veröffentlicht
- [ ] Mehrspieler über Steam mit zwei Konten getestet (`docs/STEAM-INTEGRATION.md` Abschnitt 8), Overlay geprüft
- [ ] `npm run test` und `npm run dist:win` laufen fehlerfrei
- [ ] `release/win-unpacked/DynaWarrior.exe` auf einem zweiten, sauberen Windows-PC getestet
- [ ] Verschiedene Auflösungen und Vollbild/Fenster getestet (Mindestgröße 1280x720)
- [ ] Spielstand überlebt Neustart und Update
- [ ] Shopseite vollständig, alle Grafiken hochgeladen, Fragebögen ausgefüllt
- [ ] Build über Steam installiert und von dort gestartet
- [ ] Fristen aus der aktuellen Steamworks-Dokumentation eingeplant
