export interface RelayHandle {
  port: number;
  url: string;
  stop(reason?: string): Promise<void>;
  status(): { running: boolean; port: number | null; phase: 'lobby' | 'game' | null; players: number; connected: number; hostId: number; turn: number; build: string | null };
}

export interface RelayTestOptions {
  port?: number;
  host?: string;
  build?: string | null;
  hostKey?: string | null;
  maxPlayers?: number;
  helloTimeoutMs?: number;
  idleTimeoutMs?: number;
  rejoinGraceMs?: number;
  messagesPerSecond?: number;
  messageBurst?: number;
  bytesPerSecond?: number;
  byteBurst?: number;
  log?: ((line: string) => void) | null;
}

export const relayConstants: {
  PROTOCOL_VERSION: number;
  DEFAULT_PORT: number;
  MAX_PLAYERS: number;
  SPEED_MIN: number;
  SPEED_MAX: number;
  LIMITS: Record<string, number>;
};

export function startRelay(options?: RelayTestOptions): Promise<RelayHandle>;
export function lanAddresses(): { name: string; address: string }[];
export function runRelayCli(args: string[], timeoutMs?: number): Promise<{ code: number | null; output: string }>;
