import type { SteamBridge, SteamEvent, SteamLobbyMeta } from '../../src/net/steam';

export interface DecodedPacket {
  kind: number;
  connId: number;
  seq: number;
  lobbyId?: bigint;
  fragIndex?: number;
  fragCount?: number;
  bytes?: Uint8Array;
  code?: number;
  reason?: string;
}

export const framing: {
  FRAGMENT_BYTES: number;
  MAX_PACKET_BYTES: number;
  MAX_MESSAGE_BYTES: number;
  REORDER_WINDOW: number;
  HEADER_BYTES: number;
  KIND: Record<'OPEN' | 'ACCEPT' | 'DATA_TO_HOST' | 'DATA_TO_CLIENT' | 'CLOSE_TO_HOST' | 'CLOSE_TO_CLIENT', number>;
  decodePacket(data: Uint8Array): DecodedPacket | null;
  encodeOpen(connId: number, lobbyId: string): Uint8Array;
  encodeAccept(connId: number): Uint8Array;
  encodeData(toHost: boolean, connId: number, seq: number, fragIndex: number, fragCount: number, bytes: Uint8Array): Uint8Array;
  packetsFor(
    texts: string[],
    options?: { connId?: number; toHost?: boolean; accept?: (index: number) => boolean; close?: { code: number; reason: string } },
  ): { packets: Uint8Array[]; results: boolean[]; dead: boolean };
  receive(packets: Uint8Array[]): { texts: string[]; closes: { code: number; reason: string }[]; errors: string[]; dead: boolean; stats: { duplicates: number; reordered: number } };
};

export const steamHelpers: {
  parseConnectLobby(argv: unknown): string | null;
  parseLobbyData(data: unknown): SteamLobbyMeta;
  classifyInitError(message: string): string;
};

export interface FakeAccount {
  steamId: string;
  user: {
    name: string;
    invites: number;
    presence: Record<string, string>;
    achievements: Set<string>;
    stats: Record<string, number>;
    cloudFiles: Map<string, string>;
    cloudEnabled: boolean;
    offline: boolean;
    initCalls: number;
    /** Pakete, die Steam diesem Konto zugestellt hat (auch zurückgehaltene). */
    packetsReceived: number;
  };
  steamworks: { init(appId?: number): unknown };
  requestJoin(lobbyId: string): void;
  failSession(otherId: string): void;
  sendRaw(toId: string, data: Uint8Array): boolean;
  createForeignLobby(data?: Record<string, string>): Promise<string>;
}

export interface FakeSteam {
  addUser(name: string): FakeAccount;
  stats: { packets: number; bytes: number; largestPacket: number; sessionRequests: number };
  lobbyData(lobbyId: string): Record<string, string>;
  lobbyMembers(lobbyId: string): string[];
}

export function createFakeSteam(options?: { latencyMs?: number; achievements?: string[]; stats?: string[] }): FakeSteam;

export interface SteamNode {
  bridge: SteamBridge;
  events: SteamEvent[];
  logs: string[];
  service: { noteLaunchArgs(argv: string[]): string | null; send(channel: number, text: unknown): boolean; setRichPresence(entries: unknown): unknown; unlockAchievement(name: unknown): unknown; createLobby(options: unknown): Promise<unknown>; joinLobby(id: unknown): Promise<unknown>; cloudWrite(name: unknown, content: unknown): unknown; setStat(name: unknown, value: unknown): unknown };
  /** Die Hosting-Sitzung (desktop/host-session.cjs), wie sie der Hauptprozess hält. */
  host: {
    readonly hostKey: string | null;
    startWebSocket(port?: number, listen?: { host?: string; allowEphemeral?: boolean }): Promise<{ ok: boolean; port?: number; hostKey?: string; error?: string; message?: string }>;
    stop(reason?: string): Promise<void>;
  };
  /** Öffnet den WebSocket-Zugang auf einem freien Port (nur 127.0.0.1). */
  startWebSocket(): Promise<{ ok: boolean; port?: number; hostKey?: string; error?: string }>;
  relayStatus(): { running: boolean; port: number | null; phase: 'lobby' | 'game' | null; players: number; connected: number };
  dispose(): Promise<void>;
}

export function createSteamNode(
  account: FakeAccount,
  options?: { loadSteamworks?: () => unknown; disabledReason?: string | null; connectTimeoutMs?: number; init?: boolean },
): SteamNode;

export interface BenchClient {
  received: string[];
  closed: { code: number; reason: string }[];
  sentPackets: Uint8Array[];
  open(): Promise<string>;
  send(text: string): boolean;
  close(code?: number, reason?: string): void;
  state(): 'idle' | 'connecting' | 'open' | 'closed';
  inject(fromId: string, data: Uint8Array): boolean;
  connId: number;
}

export interface LinkBench {
  lobbyId: string;
  members: Set<string>;
  addClient(peerId: string, options?: { lobbyId?: string; connectTimeoutMs?: number; retryMs?: number; blackhole?: boolean }): BenchClient;
  hostLinks: { remoteId: string; address: string }[];
  hostReceived: { from: string; text: string }[];
  hostClosed: { from: string; failed: boolean }[];
  toClientLog: { peerId: string; packet: DecodedPacket | null }[];
  hostSend(index: number, text: string): void;
  hostClose(index: number, code: number, reason: string): void;
  injectToHost(fromId: string, data: Uint8Array): boolean;
  peerGone(peerId: string, reason?: string): void;
  peers(): string[];
  stop(reason?: string): void;
  advance(ms: number): void;
}

export function createLinkBench(options?: { members?: string[]; refuseLinks?: boolean }): LinkBench;
