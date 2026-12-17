'use strict';
// Steam-Einstellungen des Desktop-Programms. DIE EINE STELLE für die App-ID.
//
// !!! VOR DEM RELEASE ERSETZEN !!!
// 480 ist "Spacewar", Valves öffentliche Test-App. Damit lässt sich alles entwickeln, aber:
//   - Spieler erscheinen bei ihren Freunden als "spielt Spacewar",
//   - Lobbys, Errungenschaften, Statistiken und Cloud gehören zu Spacewar, nicht zu DynaWarrior,
//   - die Lobby-Liste enthält Lobbys fremder Entwickler, die ebenfalls 480 benutzen.
// Sobald es eine eigene App-ID gibt: hier eintragen, sonst nirgends. Siehe docs/STEAM-INTEGRATION.md.
//
// Eine Datei steam_appid.txt braucht das Spiel NICHT (die ID wird beim Start übergeben) und
// sie darf auch nicht im Steam-Depot landen.

const DEV_APP_ID = 480;

module.exports = Object.freeze({
  /** Steam-App-ID. Platzhalter: 480 (Spacewar). */
  appId: DEV_APP_ID,
  /** Zum Erkennen des Platzhalters (Warnung im Log und in `steam.status()`). */
  devAppId: DEV_APP_ID,
  /**
   * Steam-Overlay (Shift+Tab, Einladungsdialog) im Electron-Fenster. Setzt die
   * Chromium-Schalter `in-process-gpu` und `disable-direct-composition` und zeichnet das
   * Fenster laufend neu. Abschaltbar ohne Neubau: `--dw-no-overlay` oder DW_STEAM_OVERLAY=0.
   */
  overlay: true,
  /**
   * Nur mit echter App-ID sinnvoll: Wurde die .exe direkt gestartet, beendet sich das Spiel
   * und lässt sich von Steam neu starten (SteamAPI_RestartAppIfNecessary). Mit 480 immer aus.
   */
  restartThroughSteam: false,
});
