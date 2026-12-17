/**
 * Beschriftungen für Tasten. Die Belegung speichert KeyboardEvent.code („KeyZ“ ist die Taste unten
 * links neben dem Y der deutschen Tastatur, egal was daraufsteht); angezeigt wird, was auf der Taste
 * des Spielers steht, soweit der Browser die Tastaturbelegung verrät.
 */
import { hasKey, t } from '../i18n';
import { defaultKeys, type ActionId, type KeyMap } from '../settings';

const ARROWS: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };
const NUMPAD: Record<string, string> = { Add: '+', Subtract: '−', Multiply: '×', Divide: '÷', Decimal: '.', Comma: ',', Equal: '=' };
/** Zeichen der US-Belegung, falls die tatsächliche Belegung nicht bekannt ist. */
const US: Record<string, string> = {
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
  Backslash: '\\', Backquote: '`', IntlBackslash: '<',
};

/** Was auf den Tasten steht (code → Zeichen), sobald der Browser es herausgibt. */
let layout: { get(code: string): string | undefined } | null = null;
let layoutAsked = false;

/** Fragt die Tastaturbelegung ab (Chromium); ruft done, wenn sie da ist. Ohne Unterstützung geschieht nichts. */
export function loadKeyboardLayout(done: () => void): void {
  if (layoutAsked) return;
  layoutAsked = true;
  try {
    const kb = (navigator as { keyboard?: { getLayoutMap?: () => Promise<{ get(code: string): string | undefined }> } }).keyboard;
    void kb?.getLayoutMap?.().then(
      (map) => {
        layout = map;
        done();
      },
      () => undefined,
    );
  } catch {
    // Dann bleibt es bei der US-Beschriftung.
  }
}

/** Die Beschriftung einer Taste. */
export function keyLabel(code: string): string {
  if (ARROWS[code]) return ARROWS[code];
  const named = `ui.key.${code}`;
  if (hasKey(named)) return t(named);
  const printed = layout?.get(code);
  if (printed && printed.trim()) return printed.length === 1 ? printed.toUpperCase() : printed;
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^Digit(\d)$/.exec(code);
  if (m) return m[1];
  m = /^Numpad(.+)$/.exec(code);
  if (m) return t('ui.key.numpad', { key: NUMPAD[m[1]] ?? m[1] });
  return US[code] ?? code;
}

let keymap: () => KeyMap = defaultKeys;

/** Legt fest, woher die geltende Belegung kommt (main.ts: die Einstellungen). */
export function useKeys(source: () => KeyMap): void {
  keymap = source;
}

/** Die Taste hinter einer Aktion, für Tooltips und Hinweise; „—“, wenn keine belegt ist. */
export function keyOf(action: ActionId): string {
  const [a, b] = keymap()[action];
  const code = a ?? b;
  return code ? keyLabel(code) : '—';
}

/** Die Tastenzeile der Hilfe, aus der geltenden Belegung. */
export function keysLine(): string {
  const part = (action: ActionId): string => `${keyOf(action)}: ${t(`ui.act.${action}`)}`;
  const pan = [keyOf('panUp'), keyOf('panLeft'), keyOf('panDown'), keyOf('panRight')].join(' ');
  return [
    t('ui.keys.mouse'),
    `${pan}: ${t('ui.keys.pan')}`,
    part('pause'),
    `${keyOf('speed1')}/${keyOf('speed2')}/${keyOf('speed3')}: ${t('ui.keys.speed')}`,
    part('directives'),
    part('help'),
    part('quicksave'),
    part('quickload'),
    t('ui.keys.esc'),
  ].join(' · ');
}
