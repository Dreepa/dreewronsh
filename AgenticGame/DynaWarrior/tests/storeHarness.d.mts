export const STORE_KEYS: string[];
export function fileOf(key: string): string | null;

export interface TempDir {
  dir: string;
  list(): string[];
  read(name: string): string;
  write(name: string, text: string): void;
  remove(): void;
}
export function tempDir(): TempDir;

export interface FileStore {
  load(): Record<string, string>;
  all(): Record<string, string>;
  set(key: unknown, value: unknown): boolean;
  flush(): Promise<void>;
  flushSync(): void;
}
export function openStore(dir: string, options?: { failRename?: number }): { store: FileStore; logs: string[] };
