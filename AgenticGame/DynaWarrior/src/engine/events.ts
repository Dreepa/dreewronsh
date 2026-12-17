export class Emitter<T> {
  private listeners: ((e: T) => void)[] = [];

  on(fn: (e: T) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  emit(e: T): void {
    for (const l of this.listeners) l(e);
  }
}
