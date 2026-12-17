/**
 * Typen der Brücke zum Desktop-Programm (`desktop/preload.cjs` → `window.dwDesktop`).
 * Im Browser gibt es sie nicht; dort kann man nur beitreten, nicht hosten.
 */

import type { DesktopStore } from '../storage';
import type { SteamBridge } from './steam';

export interface LanAddress {
  /** Name der Netzwerkschnittstelle. */
  name: string;
  address: string;
}

export type HostStartResult =
  | { ok: true; port: number; hostKey: string; addresses: LanAddress[] }
  | { ok: false; error: 'port-in-use' | 'invalid-port' | 'failed'; message: string };

export interface HostStatus {
  running: boolean;
  port: number | null;
  phase: 'lobby' | 'game' | null;
  /** Belegte Plätze. */
  players: number;
  /** Davon gerade verbunden. */
  connected: number;
  addresses: LanAddress[];
}

export interface DesktopBridge {
  readonly isDesktop: true;
  readonly host: {
    /** Startet das Relay. Läuft es schon, kommen die Daten des laufenden zurück. */
    start(port?: number): Promise<HostStartResult>;
    stop(): Promise<{ ok: true }>;
    status(): Promise<HostStatus>;
    /** IPv4-Adressen dieses Rechners im lokalen Netz. */
    addresses(): Promise<LanAddress[]>;
  };
  /** Dauerhafte Ablage für Spielstand und Einstellungen; benutzt nur `src/storage.ts`. */
  readonly store?: DesktopStore;
  /** Steam (Lobbys, Einladungen, P2P, Errungenschaften …); fehlt in älteren Desktop-Programmen. Siehe `steam.ts`. */
  readonly steam?: SteamBridge;
}

/** Liefert die Desktop-Brücke oder `null`, wenn das Spiel im Browser läuft. */
export function getDesktopBridge(): DesktopBridge | null {
  const candidate = (globalThis as { dwDesktop?: unknown }).dwDesktop;
  if (typeof candidate !== 'object' || candidate === null) return null;
  const host = (candidate as { host?: unknown }).host;
  if (typeof host !== 'object' || host === null) return null;
  if (typeof (host as { start?: unknown }).start !== 'function') return null;
  return candidate as DesktopBridge;
}
