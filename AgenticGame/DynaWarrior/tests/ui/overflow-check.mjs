// Automatische Überlaufprüfung der Dialoge in allen Sprachen und zwei Fenstergrößen.
//
// Start (im Projektverzeichnis, ein Dev-Server muss laufen – am besten ohne HMR):
//   npx vite --port 5233 --strictPort --host 127.0.0.1          (in einem zweiten Terminal)
//   node tests/ui/overflow-check.mjs http://127.0.0.1:5233/
//
// Optionen:
//   --langs en,de,es,fr,ja,zh-CN     Sprachen (Vorgabe: alle Ordner unter src/i18n/locales)
//   --sizes 1600x900,1280x720        Fenstergrößen
//   --tours solo,net                 solo = Titel, Neues Spiel, Kampagne, Einstellungen, Speichern, Archiv;
//                                    net  = Lobby, Koop, Koop-Kampagne (zwei Browser und ein Relay)
//   --out <ordner>                   Seitenbilder und Bericht (Vorgabe: Temp-Ordner, wird am Ende genannt)
//   --port <n>                       erster Fernsteuerungsport (Vorgabe 9600; benutzt n..n+4), Relay auf 47900+(n-9600) und dem Port danach;
//                                    mit --langs und verschiedenen --port lassen sich mehrere Läufe nebeneinander starten
//   --edge <pfad>                    msedge.exe (oder Umgebungsvariable EDGE_PATH)
//
// Was geprüft wird, je Ansicht: abgeschnittener Text (scrollWidth > clientWidth bei overflow hidden/ellipsis),
// Text, der aus seinem Kasten oder aus dem Fenster ragt, umbrechende Schaltflächen, Schaltflächen, die nicht
// erreichbar sind (außerhalb des Fensters und nicht in einem rollbaren Bereich), übereinanderliegende Texte,
// rohe Schlüssel und Platzhalter im sichtbaren Text und in Tooltips, englisch oder deutsch gebliebene Texte in
// anderen Sprachen; dazu einmal je Sprache die Glyphenabdeckung (kein Zeichen als Kästchen).
//
// Der Browser läuft unsichtbar (Edge, --headless=new) und wird über das DevTools-Protokoll gesteuert; es gibt
// nur Seitenbilder (Page.captureScreenshot), kein Fenster. Das Skript braucht den Entwicklerzugang window.__dw
// (nur im Dev-Server vorhanden). Vitest nimmt die Datei nicht auf – das ist gewollt: Sie braucht einen Browser.
// Ende mit Code 1, wenn Befunde bleiben, die nicht in ALLOW (unten) als gewollt vermerkt sind.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = join(HERE, '..', '..');
const LOC = join(PROJECT, 'src', 'i18n', 'locales');

// ------------------------------------------------------------------ Aufruf

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const URL_BASE = argv.find((a) => /^https?:/.test(a));
if (!URL_BASE) {
  console.log('Aufruf: node tests/ui/overflow-check.mjs <dev-server-url> [--langs ..] [--sizes ..] [--tours solo,net] [--out ordner] [--port n]');
  process.exit(2);
}
const LANGS = opt('langs', readdirSync(LOC).sort((a, b) => (a === 'en' ? -1 : b === 'en' ? 1 : a.localeCompare(b))).join(',')).split(',');
const SIZES = opt('sizes', '1600x900,1280x720').split(',').map((s) => s.split('x').map(Number));
const TOURS = opt('tours', 'solo,net').split(',');
const PORT = Number(opt('port', '9600'));
const RELAY_PORT = 47900 + (PORT - 9600);
const EDGE = opt('edge', process.env.EDGE_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const WORK = mkdtempSync(join(tmpdir(), 'dw-overflow-'));
const OUT = opt('out', join(WORK, 'out'));
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ Gewollte Befunde

/**
 * Befunde, die so gewollt sind. kind: Art des Befunds; at/text: Ausdruck auf den Elementpfad bzw. den Text;
 * view: Ausdruck auf den Namen der Ansicht. Jeder Eintrag nennt den Grund.
 */
const ALLOW = [
  // Das Logo zeichnet seinen Schriftzug ein zweites Mal versetzt darüber (Glitch-Effekt).
  { kind: /overlap|overflow|clip/, at: /\.logo/ },
  // Namen, die der Spieler selbst eingibt (Speicherplatz, Spielername), kürzt die Liste mit Auslassungspunkten.
  { kind: /clip/, at: /sys-slot-name|\.pname|\.who/ },
  // Die Sprachwahl nennt jede Sprache in ihrer eigenen Sprache.
  { kind: /english|german/, at: /^meta\.name$/ },
  // Die Schaltflächen der Operationen tragen eine Beschreibung, die umbrechen darf.
  { kind: /wrap/, at: /button\.op/ },
  // … und in der engen Liste mit Auslassungspunkten endet; der ganze Satz steht im Tooltip der Schaltfläche.
  { kind: /clip|overflow-y/, at: /button\.op\S* > span\.mid > span\.d/ },
  // Der Wahlspruch einer Doktrin ist Zierrat; in den kleinen Karten (Lobby, Kapitelübersicht) endet er mit Auslassungspunkten.
  { kind: /clip/, at: /\[(mp-|pick-)doctrine\] > small/ },
  // Das wartende Tastenfeld („Taste drücken …“) darf zweizeilig sein.
  { kind: /wrap/, at: /button\.sys-key\.wait/ },
  // Der Name des Probe-Spielstands dieser Prüfung.
  { kind: /latin|german/, text: /^Vor dem Angriff/ },
  // Eingegebene Namen und Zeichen der Tastatur sind keine Übersetzungen.
  { kind: /english|german|latin/, text: /^(Alice|Bob|Esc|Enter|Tab|Steam|DynaWarrior|Cr|OK|F\d+|[A-Z]|×|—)$/ },
];

// ------------------------------------------------------------------ Texte der Sprachen

const stripTags = (v) => v.replace(/<[^>]+>/g, '\u0001');
const norm = (v) => v.replace(/[\s\u00a0\u202f]+/g, ' ').trim();
const dicts = {};
for (const lang of readdirSync(LOC)) {
  dicts[lang] = {};
  for (const f of readdirSync(join(LOC, lang))) {
    const ns = f.replace(/\.json$/, '');
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(join(LOC, lang, f), 'utf8')))) dicts[lang][`${ns}.${k}`] = v;
  }
}
/** Textstücke einer Sprache, wie sie als Textknoten erscheinen: zwischen den Tags, ohne Platzhalter als feste Sätze. */
function segments(lang) {
  const exact = new Map();
  const patterns = [];
  for (const [key, value] of Object.entries(dicts[lang] ?? {})) {
    for (const raw of stripTags(value).split('\u0001')) {
      const seg = norm(raw);
      if (seg.length < 4 || !/\p{L}{3}/u.test(seg)) continue;
      if (!/\{\w+\}/.test(seg)) exact.set(seg, key);
      else {
        const literal = seg.replace(/\{\w+\}/g, '');
        if (literal.replace(/[^\p{L}]/gu, '').length < 10) continue;
        const re = new RegExp('^' + seg.split(/\{\w+\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+') + '$', 's');
        patterns.push({ re, key });
      }
    }
  }
  return { exact, patterns };
}
const SEG = Object.fromEntries(Object.keys(dicts).map((l) => [l, segments(l)]));
const inLang = (lang, text) => SEG[lang].exact.has(text) || SEG[lang].patterns.some((p) => p.re.test(text));

/** Sichtbarer Text, der in einer fremden Sprache (Englisch oder Deutsch) stehen geblieben ist. */
function foreignText(lang, texts) {
  const out = [];
  for (const raw of texts) {
    const text = norm(raw);
    if (text.length < 4 || inLang(lang, text)) continue;
    for (const other of ['en', 'de']) {
      if (other === lang || !SEG[other]) continue;
      const key = SEG[other].exact.get(text) ?? SEG[other].patterns.find((p) => p.re.test(text))?.key;
      if (key) {
        out.push({ kind: other === 'en' ? 'english' : 'german', at: key, text: text.slice(0, 70), detail: '' });
        break;
      }
    }
    // Japanisch und Chinesisch: lateinische Sätze (ab drei Wörtern; zwei sind meist ein Agentenname) sind dort fast immer ein vergessener Text.
    if ((lang === 'ja' || lang.startsWith('zh')) && /^[A-Za-z][A-Za-z' ,.!?-]*\s[A-Za-z' ,.!?-]*\s[A-Za-z' ,.!?-]*[A-Za-z.!?]$/.test(text) && !/[\u3040-\u30ff\u4e00-\u9fff]/.test(text)) {
      if (!out.some((o) => o.text === text.slice(0, 70))) out.push({ kind: 'latin', at: '', text: text.slice(0, 70), detail: '' });
    }
  }
  return out;
}

// ------------------------------------------------------------------ Prüfung in der Seite

/** Läuft in der Seite. Liefert Befunde und alle sichtbaren Textstücke der obersten Ebene (Menü, Dialog oder Spielansicht). */
const PAGE_CHECK = `(() => {
  const W = innerWidth, H = innerHeight, out = [], texts = [];
  const sys = document.querySelector('#sysmenu.open');
  const modal = document.querySelector('#modal');
  const roots = sys ? [sys] : modal && modal.children.length ? [modal] : [...document.querySelectorAll('#ui > *')].filter((e) => e.id !== 'modal');
  const toasts = document.querySelector('#toasts');
  if (toasts && !roots.includes(toasts)) roots.push(toasts);
  const nm = (e) => { let s = e.tagName.toLowerCase(); if (e.id) s += '#' + e.id; const c = (typeof e.className === 'string' ? e.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 4).join('.'); if (c) s += '.' + c; return e.dataset && e.dataset.act ? s + '[' + e.dataset.act + ']' : s; };
  const path = (e) => { const p = []; for (let x = e, i = 0; x && x !== document.body && i < 3; x = x.parentElement, i++) p.unshift(nm(x)); return p.join(' > '); };
  const txt = (e) => (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 70);
  const add = (kind, e, detail) => out.push({ kind, at: path(e), text: txt(e), detail: detail || '' });
  const vis = (e) => e.checkVisibility ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true }) : true;
  const scrollsY = (cs, e) => /auto|scroll/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 1;
  // Der nächste Vorfahr, der beim Rollen stehen bleibt (Fußzeile eines Dialogs): Darunter rollt Inhalt gewollt hindurch.
  const pinned = (e) => { for (let a = e; a && a !== document.body; a = a.parentElement) if (/sticky|fixed/.test(getComputedStyle(a).position)) return a; return null; };
  const range = document.createRange();
  const leaves = [];
  for (const root of roots) {
    if (!vis(root)) continue;
    for (const e of [root, ...root.querySelectorAll('*')]) {
      if (!vis(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cs = getComputedStyle(e);
      const has = !!txt(e);
      // Abgeschnitten: Inhalt breiter (oder höher) als ein Kasten, der nicht rollt.
      if (has && /hidden|clip/.test(cs.overflowX) && e.scrollWidth > e.clientWidth + 1) add('clip', e, e.scrollWidth + ' > ' + e.clientWidth + (cs.textOverflow === 'ellipsis' ? ' (…)' : ''));
      if (has && /hidden|clip/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 3) add('clip-y', e, e.scrollHeight + ' > ' + e.clientHeight);
      if (/auto|scroll/.test(cs.overflowX) && e.scrollWidth > e.clientWidth + 1) add('hscroll', e, e.scrollWidth + ' > ' + e.clientWidth);
      if (e.title) texts.push(...e.title.split('\\n'));
      if (e.placeholder) texts.push(e.placeholder);
      // Eigener Text des Elements: Fläche und Zeilenzahl.
      let u = null; const tops = [], lines = [];
      for (const n of e.childNodes) {
        if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;
        texts.push(n.nodeValue);
        range.selectNodeContents(n);
        for (const q of range.getClientRects()) {
          if (q.width < 0.5 || q.height < 0.5) continue;
          lines.push(q);
          u = u ? { left: Math.min(u.left, q.left), top: Math.min(u.top, q.top), right: Math.max(u.right, q.right), bottom: Math.max(u.bottom, q.bottom) } : { left: q.left, top: q.top, right: q.right, bottom: q.bottom };
          if (!tops.some((y) => Math.abs(y - q.top) < q.height * 0.6)) tops.push(q.top);
        }
      }
      if (!u) continue;
      // Wo der Text hinausragt: aus einem Kasten (Rahmen, Hintergrund, Schaltfläche) oder aus dem Fenster.
      let inScrollY = false, inScrollX = false, shown = { ...u }, flagged = false;
      for (let a = e; a && a !== document.documentElement; a = a.parentElement) {
        const ar = a.getBoundingClientRect(), ac = a === e ? cs : getComputedStyle(a);
        const sx = /auto|scroll/.test(ac.overflowX), sy = /auto|scroll/.test(ac.overflowY);
        const boxy = a.tagName === 'BUTTON' || parseFloat(ac.borderLeftWidth) + parseFloat(ac.borderTopWidth) + parseFloat(ac.borderRightWidth) + parseFloat(ac.borderBottomWidth) > 0
          || ac.backgroundColor !== 'rgba(0, 0, 0, 0)' || ac.backgroundImage !== 'none';
        if (!flagged && boxy && ar.width > 0) {
          if (!sx && !inScrollX && (u.right > ar.right + 1.5 || u.left < ar.left - 1.5)) { add('overflow-x', e, 'ragt aus ' + nm(a) + ' um ' + Math.round(Math.max(u.right - ar.right, ar.left - u.left)) + 'px'); flagged = true; }
          else if (!sy && !inScrollY && (u.bottom > ar.bottom + 3 || u.top < ar.top - 3)) { add('overflow-y', e, 'ragt aus ' + nm(a) + ' um ' + Math.round(Math.max(u.bottom - ar.bottom, ar.top - u.top)) + 'px'); flagged = true; }
        }
        if (sx || sy || /hidden|clip/.test(ac.overflowX + ac.overflowY)) {
          shown = { left: Math.max(shown.left, ar.left), top: Math.max(shown.top, ar.top), right: Math.min(shown.right, ar.right), bottom: Math.min(shown.bottom, ar.bottom) };
        }
        // Was ein Kasten selbst abschneidet, meldet schon „clip“; darüber hinaus ragt der Text nicht mehr sichtbar.
        if (sy || /hidden|clip/.test(ac.overflowY)) inScrollY = true;
        if (sx || /hidden|clip/.test(ac.overflowX)) inScrollX = true;
      }
      if (!inScrollX && (u.right > W + 1 || u.left < -1)) add('offscreen', e, 'waagerecht außerhalb des Fensters');
      else if (!inScrollY && (u.bottom > H + 1 || u.top < -1)) add('offscreen', e, 'senkrecht außerhalb des Fensters');
      // Umbrechende Schaltflächen und Marken.
      const btn = e.closest('button, .pill, .tag');
      if (btn && tops.length > 1) add('wrap', e, tops.length + ' Zeilen in ' + nm(btn));
      if (shown.right - shown.left > 1 && shown.bottom - shown.top > 1) leaves.push({ e, r: shown, lines, pin: pinned(e) });
    }
    // Schaltflächen müssen erreichbar sein: im Fenster oder in einem rollbaren Bereich.
    for (const b of root.querySelectorAll('button')) {
      if (!vis(b)) continue;
      const r = b.getBoundingClientRect();
      if (r.width < 1) continue;
      if (r.top >= -1 && r.left >= -1 && r.bottom <= H + 1 && r.right <= W + 1) continue;
      let scroller = null;
      for (let a = b.parentElement; a && a !== document.documentElement; a = a.parentElement) if (scrollsY(getComputedStyle(a), a)) { scroller = a; break; }
      if (!scroller) add('unreachable', b, 'außerhalb des Fensters, nichts rollt');
      else if (b.matches('.pri, .choices > button')) add('action-scroll', b, 'erst nach Rollen sichtbar');
    }
    for (const d of root.querySelectorAll('.dialog, .title')) {
      const r = d.getBoundingClientRect();
      if (r.top < -1 || r.left < -1 || r.bottom > H + 1 || r.right > W + 1) add('dialog-offscreen', d, Math.round(r.left) + ',' + Math.round(r.top) + ' – ' + Math.round(r.right) + ',' + Math.round(r.bottom) + ' in ' + W + '×' + H);
    }
    // Rohe Schlüssel und Platzhalter.
    const all = (root.innerText || '') + '\\n' + [...root.querySelectorAll('[title]')].map((e) => e.title).join('\\n');
    for (const m of all.matchAll(/\\b(?:ui|game|story|mods|legacy|coop|campaign|meta)\\.[A-Za-z_][\\w-]*(?:\\.[\\w-]+)*|\\{[A-Za-z_]\\w*\\}/g)) out.push({ kind: 'raw', at: nm(root), text: m[0], detail: '' });
  }
  // Übereinanderliegende Texte.
  for (let i = 0; i < leaves.length; i++) for (let j = i + 1; j < leaves.length; j++) {
    const a = leaves[i], b = leaves[j];
    const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
    if (w <= 3 || h <= 3 || a.pin !== b.pin || a.e.contains(b.e) || b.e.contains(a.e)) continue;
    // Umbrochener Text: Es zählen die einzelnen Zeilen, nicht die Fläche um alle Zeilen.
    if (!a.lines.some((x) => b.lines.some((y) => Math.min(x.right, y.right) - Math.max(x.left, y.left) > 3 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 3))) continue;
    out.push({ kind: 'overlap', at: path(a.e), text: txt(a.e).slice(0, 30) + ' ⟷ ' + txt(b.e).slice(0, 30), detail: Math.round(w) + '×' + Math.round(h) + 'px mit ' + path(b.e) });
  }
  return JSON.stringify({ out, texts: [...new Set(texts.map((t) => t.replace(/\\s+/g, ' ').trim()).filter(Boolean))] });
})()`;

// ------------------------------------------------------------------ Browser

const VK = { Escape: 27, Enter: 13, Backspace: 8, F5: 116, F9: 120 };
/** Dev-Seite: keine Bewegung (die Prüfung misst den Endzustand). */
const NO_MOTION = `(() => { const add = () => { const s = document.createElement('style'); s.textContent = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important}'; document.documentElement.appendChild(s); }; if (document.documentElement) add(); else document.addEventListener('DOMContentLoaded', add); })();`;
/** Tut so, als liefe die Seite im Desktop-Programm: Dann erscheinen „Beenden“ und die Größe der Oberfläche. */
const FAKE_DESKTOP = `window.dwDesktop = { win: { isFullscreen: async () => ({ fullscreen: false }), setFullscreen: async (on) => ({ ok: true, fullscreen: on }), onFullscreen: () => () => {}, setZoom: (f) => f, getZoom: () => 1, quit: async () => ({ ok: true }) } };`;

class Browser {
  constructor(name) {
    this.name = name;
    this.errors = [];
    this.pending = new Map();
    this.id = 0;
  }

  static async launch(name, port, { desktop = false } = {}) {
    const b = new Browser(name);
    b.child = spawn(EDGE, [
      '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(WORK, `edge-${name}-${port}`)}`, '--window-size=1600,900',
      '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows', '--no-first-run', '--no-default-browser-check', '--mute-audio', 'about:blank',
    ], { stdio: 'ignore' });
    let target;
    for (let i = 0; i < 80 && !target; i++) {
      await sleep(250);
      try {
        target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
      } catch { /* noch nicht da */ }
    }
    if (!target) throw new Error(`${name}: Edge antwortet nicht auf Port ${port}`);
    b.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, j) => { b.ws.onopen = r; b.ws.onerror = j; });
    b.ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && b.pending.has(d.id)) { b.pending.get(d.id)(d.result ?? d); b.pending.delete(d.id); }
      if (d.method === 'Runtime.exceptionThrown') b.errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
    };
    await b.send('Page.enable');
    await b.send('Runtime.enable');
    await b.send('DOM.enable');
    await b.send('CSS.enable');
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: NO_MOTION + (desktop ? FAKE_DESKTOP : '') });
    return b;
  }

  send(method, params = {}) {
    return new Promise((r) => { this.pending.set(++this.id, r); this.ws.send(JSON.stringify({ id: this.id, method, params })); });
  }

  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) this.errors.push('eval: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text) + ' in ' + expr.slice(0, 120));
    return r.result?.value;
  }

  /** Wie ev, mit d = window.__dw und s = d.state. */
  dw(body) {
    return this.ev(`(async () => { const d = window.__dw, s = d.state; ${body} })()`);
  }

  async size(w, h) {
    await this.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
  }

  async goto(url = URL_BASE) {
    await this.send('Page.navigate', { url });
    await this.wait(`!!window.__dw && !!document.querySelector('#modal')`, 20000);
    await sleep(500);
  }

  /** Leert den Speicher der Seite, legt Sprache und weitere Werte ab und lädt neu. keep: Speicherplätze behalten. */
  async reset(lang, items = {}, keep = false) {
    if (!(await this.ev(`location.href.startsWith(${JSON.stringify(URL_BASE)})`))) await this.goto();
    await this.ev(`(() => { const keep = ${keep} ? Object.entries(localStorage).filter(([k]) => k.startsWith('dynawarrior.slot.')) : []; localStorage.clear(); for (const [k, v] of keep) localStorage.setItem(k, v);
      localStorage.setItem('dynawarrior.lang', ${JSON.stringify(lang)}); for (const [k, v] of Object.entries(${JSON.stringify(items)})) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); })()`);
    await this.goto();
  }

  async shot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    if (r.data) writeFileSync(file, Buffer.from(r.data, 'base64'));
  }

  async click(x, y) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    }
    await sleep(140);
  }

  async clickSel(sel, must = true) {
    const p = await this.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    if (!p) {
      if (must) throw new Error(`nicht gefunden: ${sel}`);
      return false;
    }
    await this.click(p[0], p[1]);
    return true;
  }

  async type(sel, text) {
    await this.clickSel(sel);
    await this.ev(`document.querySelector(${JSON.stringify(sel)})?.select()`);
    await this.send('Input.insertText', { text });
    await sleep(120);
  }

  async key(k, code = k) {
    const vk = VK[k] ?? k.toUpperCase().charCodeAt(0);
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
    await sleep(150);
  }

  async wait(expr, timeout = 15000) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = await this.ev(expr);
      if (v || Date.now() > end) return v;
      await sleep(200);
    }
  }

  async sectorXY(id) {
    return this.ev(`(() => { const d = window.__dw; const s = d.state.sectors.find((x) => x.id === ${JSON.stringify(id)}); const p = d.cam.toScreen(s.x, s.y); return [p.x, p.y]; })()`);
  }

  async clickSector(id) {
    const p = await this.sectorXY(id);
    await this.click(p[0], p[1]);
    await sleep(200);
  }

  close() {
    try { this.ws.close(); } catch { /* schon zu */ }
    // Edge startet Kindprozesse: den ganzen Baum beenden.
    if (this.child?.pid) try { spawn('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { this.child.kill(); }
  }
}

// ------------------------------------------------------------------ Bericht

const report = { views: 0, findings: [], allowed: 0, steps: [], glyphs: {} };
const seen = new Set();

/** Prüft die Ansicht, die gerade offen ist, und legt ein Seitenbild ab. */
async function view(b, ctx, name) {
  await sleep(180);
  const tag = `${ctx.lang}-${ctx.w}x${ctx.h}`;
  const dir = join(OUT, tag);
  mkdirSync(dir, { recursive: true });
  const n = String(++ctx.n).padStart(3, '0');
  const label = `${ctx.tour}${n}-${name}${b.name === 'B' ? '-B' : ''}`;
  await b.shot(join(dir, `${label}.png`));
  const raw = await b.ev(PAGE_CHECK);
  if (!raw) {
    report.steps.push(`${tag} ${label}: Prüfung lieferte nichts`);
    return;
  }
  const { out, texts } = JSON.parse(raw);
  report.views++;
  const all = [...out, ...foreignText(ctx.lang, texts)];
  let shown = 0;
  for (const f of all) {
    if (ALLOW.some((a) => a.kind.test(f.kind) && (!a.at || a.at.test(f.at)) && (!a.text || a.text.test(f.text)) && (!a.view || a.view.test(name)))) {
      report.allowed++;
      continue;
    }
    report.findings.push({ tag, view: label, ...f });
    // Derselbe Befund in vielen Ansichten wird nur einmal je Sprache und Größe ausgeschrieben.
    const key = `${tag}|${f.kind}|${f.at}|${f.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    shown++;
    console.log(`  ${f.kind.toUpperCase().padEnd(13)} [${tag} ${label}] ${f.at} :: "${f.text}" ${f.detail}`);
  }
  if (process.env.DW_VERBOSE) console.log(`  ${shown ? '' : 'ok '}${label}`);
  // Rollt der Dialog, kommt ein zweites Bild vom unteren Ende dazu.
  const scrolled = await b.ev(`(() => { let any = false; for (const e of document.querySelectorAll('#sysmenu.open .sys-body, #modal .dialog, #modal .dialog *')) { if (e.scrollHeight > e.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(e).overflowY)) { e.scrollTop = e.scrollHeight; any = true; } } return any; })()`);
  if (scrolled) {
    await sleep(120);
    await b.shot(join(dir, `${label}-unten.png`));
    await b.ev(`(() => { for (const e of document.querySelectorAll('#sysmenu.open .sys-body, #modal .dialog, #modal .dialog *')) if (e.scrollTop) e.scrollTop = 0; })()`);
  }
}

/** Ein Schritt der Tour: Schlägt er fehl (Oberfläche geändert), geht es mit dem nächsten weiter. */
async function step(ctx, name, fn) {
  try {
    await fn();
  } catch (e) {
    const msg = `${ctx.lang}-${ctx.w}x${ctx.h} ${ctx.tour} Schritt „${name}“: ${e?.message ?? e}`;
    report.steps.push(msg);
    console.log(`  SCHRITT FEHLGESCHLAGEN ${msg}`);
  }
}

// ------------------------------------------------------------------ Glyphen

/** Hat jedes Zeichen der Sprache eine Glyphe (kein Kästchen), und welche Schriften zeichnen sie? */
async function glyphs(b, lang) {
  const text = Object.values(dicts[lang]).join('').replace(/<[^>]+>/g, '').replace(/\{\w+\}/g, '');
  const chars = [...new Set([...text, ...text.toLocaleUpperCase(lang)])].filter((c) => c.trim()).sort();
  const res = JSON.parse(await b.ev(`(() => {
    const chars = ${JSON.stringify(chars)};
    let d = document.getElementById('__glyphs');
    if (!d) { d = document.createElement('div'); d.id = '__glyphs'; d.style.cssText = 'position:fixed;left:0;top:0;width:900px;opacity:0.01;pointer-events:none;font-weight:600;font-size:12px;z-index:-1'; document.querySelector('#ui').appendChild(d); }
    d.textContent = chars.join(' ');
    const font = getComputedStyle(d).fontFamily;
    const c = document.createElement('canvas'); c.width = 28; c.height = 28;
    const g = c.getContext('2d', { willReadFrequently: true }); g.textBaseline = 'middle'; g.textAlign = 'center';
    const sig = (ch, style = '600 18px ') => { g.clearRect(0, 0, 28, 28); g.font = style + font; g.fillStyle = '#fff'; g.fillText(ch, 14, 14); const px = g.getImageData(0, 0, 28, 28).data; let h = 0, n = 0; for (let i = 3; i < px.length; i += 4) if (px[i] > 40) { n++; h = (h * 31 + i) | 0; } return n + ':' + h; };
    // Ein Kästchen gleicht dem Ersatzzeichen in jeder Größe; ein echtes Zeichen, das ihm ähnelt (ロ, 口), nicht in beiden.
    const NONE = ['\\u0378', '\\uFFFF', '\\u{10FFFE}'];
    const tofu = new Set(NONE.map((c) => sig(c))), tofu2 = new Set(NONE.map((c) => sig(c, '400 23px ')));
    return JSON.stringify({ font, n: chars.length, missing: chars.filter((ch) => { const s = sig(ch); return s.startsWith('0:') || (tofu.has(s) && tofu2.has(sig(ch, '400 23px '))); }) });
  })()`));
  const doc = await b.send('DOM.getDocument', { depth: 0 });
  const node = await b.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#__glyphs' });
  const fonts = await b.send('CSS.getPlatformFontsForNode', { nodeId: node.nodeId });
  res.fonts = (fonts.fonts ?? []).map((f) => `${f.familyName} ×${f.glyphCount}`).join(', ');
  await b.ev(`document.getElementById('__glyphs')?.remove()`);
  report.glyphs[lang] = res;
  console.log(`  Glyphen ${lang}: ${res.n} Zeichen, fehlend: ${res.missing.length ? res.missing.join(' ') : 'keine'} – gezeichnet von: ${res.fonts}`);
  for (const ch of res.missing) report.findings.push({ tag: lang, view: 'glyphs', kind: 'glyph', at: res.font, text: ch, detail: `U+${ch.codePointAt(0).toString(16)}` });
}

// ------------------------------------------------------------------ Hilfen für beide Touren

const CHAPTER_IDS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'];
const LOST = ['deadline', 'rival', 'eliminated', 'convergence', 'goal.absorb', 'goal.resMax', 'goal.hold', 'deadline'];
const VETERAN = { name: 'Maximiliane Wolkenstein-Okonkwo', cls: 'suit', level: 3, stats: { stealth: 3, force: 2, net: 4, sway: 9 } };

/** Kampagnenstand mit den ersten n Kapiteln, einem Veteranen, der Entscheidung aus Kapitel 5 und zwei Enden. */
function campaignProgress(n, endings = []) {
  const chapters = {};
  CHAPTER_IDS.slice(0, n).forEach((id, i) => {
    chapters[id] = { stars: 1 + (i % 3), difficulty: i % 2 ? 'hard' : 'normal', day: 150 + i * 9, debt: i === 3 ? 1.5 : 0.5, runs: 1 + (i % 2), date: '2026-11-01T10:00:00.000Z', ...(i === 1 ? { coop: true } : {}) };
  });
  return { chapters, endings, veteran: VETERAN, pact: n >= 5 };
}

const emptyProfile = () => ({
  version: 1, points: 0, pointsEarned: 0, unlocked: [], achievements: {}, runs: 0, wins: 0, doctrineRuns: {}, doctrineWins: {}, difficultyWins: {},
  endings: {}, bestScore: 0, dailyDays: 0, dailyWins: 0, dailies: {}, history: [],
});

/** Ein volles Profil: alle Vermerke, alle Doktrinen, Laufhistorie mit Karten, Koop und Tagesdirektive. Braucht die Module des Dev-Servers. */
async function fullProfile(b, chapters, endings) {
  const ids = await b.ev(`(async () => { try {
    const base = new URL('.', location.href).href;
    const L = await import(base + 'src/game/legacy.ts'), C = await import(base + 'src/game/coopLegacy.ts'), K = await import(base + 'src/game/campaignLegacy.ts'), M = await import(base + 'src/game/modifiers.ts'), P = await import(base + 'src/game/maps.ts');
    return { ach: [...L.ACHIEVEMENTS, ...C.COOP_ACHIEVEMENTS, ...K.CAMPAIGN_ACHIEVEMENTS].map((a) => a.id), doctrines: M.DOCTRINES.map((x) => x.id), mandates: M.MANDATES.map((x) => x.id), maps: P.MAPS.map((x) => x.id), ranks: L.RANKS.length };
  } catch (e) { return { error: String(e) }; } })()`);
  const p = emptyProfile();
  p.campaign = campaignProgress(chapters, endings);
  if (!ids || ids.error) {
    report.steps.push(`Profil: Module nicht lesbar (${ids?.error ?? 'kein Ergebnis'})`);
    return p;
  }
  Object.assign(p, { points: 123456, pointsEarned: 234567, unlocked: [...ids.doctrines, ...ids.mandates], runs: 48, wins: 21, bestScore: 98765, coopRuns: 6, coopWins: 3, dailyDays: 12, dailyWins: 5 });
  for (const id of ids.ach) p.achievements[id] = '2026-10-28T18:30:00.000Z';
  const endingIds = ['dominion', 'convergence', 'bankrupt', 'takeover', 'deadline', 'open'];
  p.history = endingIds.concat(endingIds).map((ending, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}T20:00:00.000Z`, doctrine: ids.doctrines[i % ids.doctrines.length], mandates: [], conditions: [], difficulty: 'normal', ending,
    day: 180 + i * 17, sectors: 4 + i, score: 12345 + i * 7001, rank: i % ids.ranks, points: 300 + i,
    ...(i % 3 === 0 ? {} : { map: ids.maps[i % ids.maps.length] }), ...(i % 4 === 1 ? { coop: true } : {}), ...(i % 5 === 2 ? { daily: '2026-11-03' } : {}),
  }));
  return p;
}

/** Entscheidet die laufende Kapitelpartie von außen (alle beteiligten Fenster bekommen denselben Eingriff). */
const END_CHAPTER = (won, cause = 'deadline', final = 1) => `
  const me = d.ui.localCorp, others = Object.keys(s.corps).filter((f) => f !== me);
  if (${won}) { for (const g of s.scenario.goals) { g.done = true; g.failed = false; } s.scenario.flags.final = ${final}; s.scenario.cause = null; }
  else { s.scenario.cause = ${JSON.stringify(cause)}; if (s.scenario.goals[0]) s.scenario.goals[0].failed = ${JSON.stringify(cause)}.startsWith('goal.'); }
  const reason = ${won} ? 'dominion' : ${JSON.stringify(cause)} === 'convergence' ? 'convergence' : ${JSON.stringify(cause)} === 'eliminated' ? 'eliminated' : ${JSON.stringify(cause)} === 'rival' ? 'dominion' : 'deadline';
  s.result = { reason, winner: ${won} ? me : others[0], day: s.day, placements: ${won} ? [me, ...others] : [...others, me], scenario: ${won} ? 'won' : 'lost'${won ? `, ...(s.coop ? { alliance: 'won' } : {})` : `, ...(s.coop ? { alliance: 'lost' } : {})`} };
  d.refresh();`;

// ------------------------------------------------------------------ Tour: allein

async function soloTour(b, ctx) {
  const v = (name) => view(b, ctx, name);
  await b.size(ctx.w, ctx.h);
  await b.reset(ctx.lang);
  if (ctx.first) await step(ctx, 'Glyphen', () => glyphs(b, ctx.lang));

  await step(ctx, 'Titel', async () => {
    await v('titel');
    await b.key('F9', 'F9');
    await b.key('F5', 'F5');
    await v('titel-schnellspeicher-leer');
    if (await b.clickSel('.title [data-act="quit"]', false)) {
      await v('beenden-rueckfrage');
      await b.key('Escape');
    }
    await b.clickSel('.title [data-act="profile"]');
    await v('archiv-leer');
    await b.key('Escape');
    await b.clickSel('.title [data-act="help"]');
    await v('hilfe-titel');
    await b.key('Escape');
  });

  await step(ctx, 'Neues Spiel', async () => {
    await b.clickSel('.title [data-act="new"]');
    await v('neues-spiel');
    const maps = await b.ev(`[...document.querySelectorAll('.pick.map[data-act="pick-map"]')].map((e) => e.dataset.arg)`);
    for (const m of maps.slice(1)) {
      await b.clickSel(`.pick.map[data-arg="${m}"]`);
      await v(`neues-spiel-${m}`);
    }
    await b.clickSel('.pick[data-act="pick-shuffle"]');
    await v('neues-spiel-auslosung');
    await b.key('Escape');
  });

  await step(ctx, 'Kampagne, neues Profil', async () => {
    await b.clickSel('.title [data-act="camp-open"]');
    await v('kampagne-neu');
    await b.clickSel('[data-act="camp-start"]');
    await v('k1-besprechung-neu');
    await b.clickSel('[data-act="close"]');
    await b.dw(END_CHAPTER(true));
    await v('k1-gewonnen-erstes-mal');
    await b.clickSel('.camp-end [data-act="menu"]', false);
  });

  // Ab hier: sieben Kapitel abgeschlossen, alle Vermerke; das Finale ist offen.
  await step(ctx, 'Kampagne, alle Kapitel', async () => {
    await b.reset(ctx.lang, { 'dynawarrior.profile': await fullProfile(b, 7, ['a', 'b']) });
    await b.clickSel('.title [data-act="camp-open"]');
    await v('kampagne-fortschritt');
    for (const [i, id] of CHAPTER_IDS.entries()) {
      await step(ctx, `Kapitel ${id}`, async () => {
        if (!(await b.ev(`window.__dw.ui.modal === 'campaign'`))) {
          await b.dw(`d.ui.modal = 'intro'; d.refresh();`);
          await b.clickSel('.title [data-act="camp-open"]');
        }
        await b.clickSel(`.pick.chapter[data-arg="${id}"]`);
        await v(`k${i + 1}-uebersicht`);
        await b.clickSel('[data-act="camp-start"]');
        await b.wait(`window.__dw.ui.modal === 'briefing'`, 5000);
        await v(`k${i + 1}-besprechung`);
        await b.clickSel('[data-act="close"]');
        await v(`k${i + 1}-spiel`);
        if (i === 2) {
          // Ein Stand mitten im Kapitel, für die Speicherliste und „Fortsetzen“.
          await b.dw(`for (let k = 0; k < 3; k++) d.tickDay(s); d.saves.write('b', { state: s, run: d.runId, recorded: false, name: '' }); d.refresh();`);
          await b.clickSel('#top [data-act="help"]');
          await v('k3-hilfe');
          await b.key('Escape');
          await b.dw(`d.ui.selectedSector = s.hq[d.ui.localCorp]; d.ui.selectedAgent = s.corps[d.ui.localCorp].agents[0]?.id ?? null; d.refresh();`);
          await v('k3-sektor');
          await b.dw(`d.ui.selectedSector = null; d.ui.selectedAgent = null; d.refresh();`);
          await b.key('Escape');
          await b.clickSel('[data-sys="title"]');
          await v('titel-fortsetzen-kapitel');
          await b.clickSel('.title [data-act="continue"]');
        }
        await b.dw(END_CHAPTER(true, '', i === 7 ? 0 : 1));
        await v(`k${i + 1}-gewonnen`);
        if (i === 7) {
          await b.clickSel('[data-act="camp-credits"]');
          await v('abspann-a');
          for (const [e, unsigned] of [['b', false], ['c', false], ['c', true]]) {
            await b.dw(`d.ui.campaign.credits = { ending: '${e}', unsigned: ${unsigned}, corp: d.ui.localCorp }; d.ui.modal = 'credits'; d.refresh();`);
            await v(`abspann-${e}${unsigned ? '-ohne-unterschrift' : ''}`);
          }
          await b.clickSel('[data-act="camp-credits-close"]');
          await v('kampagne-abgeschlossen');
          await b.clickSel('[data-act="camp-start"]');
        } else {
          await b.clickSel(`.camp-end [data-act="camp-start"][data-arg="${id}"]`);
        }
        await b.wait(`window.__dw.ui.modal === 'briefing'`, 5000);
        await b.clickSel('[data-act="close"]');
        await b.dw(END_CHAPTER(false, LOST[i]));
        await v(`k${i + 1}-verloren-${LOST[i].replace('.', '-')}`);
        await b.clickSel('.camp-end [data-act="camp-open"]');
      });
    }
    await b.dw(`d.ui.modal = 'intro'; d.refresh();`);
    await b.clickSel('.title [data-act="profile"]');
    await v('archiv-voll');
    await b.key('Escape');
  });

  await step(ctx, 'Freies Spiel', async () => {
    if (!(await b.ev(`window.__dw.ui.modal === 'intro'`))) await b.dw(`d.ui.modal = 'intro'; d.refresh();`);
    await b.clickSel('.title [data-act="new"]');
    const maps = await b.ev(`[...document.querySelectorAll('.pick.map[data-act="pick-map"]')].map((e) => e.dataset.arg)`);
    await b.clickSel(`.pick.map[data-arg="${maps[1] ?? maps[0]}"]`);
    await b.clickSel('[data-act="start"]');
    await b.wait(`window.__dw.ui.modal === 'briefing'`, 5000);
    await v('frei-besprechung');
    await b.clickSel('[data-act="close"]');
    await b.dw(`for (let k = 0; k < 2; k++) d.tickDay(s); d.refresh();`);
    await v('frei-spiel');
    await b.key('F5', 'F5');
    await v('schnellspeichern-meldung');
    await b.dw(`d.saves.write('a', { state: s, run: d.runId, recorded: false, name: 'Vor dem Angriff auf die Themse-Arkologie, zweiter Versuch' }); d.saves.write('c', { state: s, run: d.runId, recorded: false, name: '東京の夜' });
      const raw = localStorage.getItem('dynawarrior.slot.a'); localStorage.setItem('dynawarrior.slot.g', '{kaputt'); try { const f = JSON.parse(raw); f.v = 999; localStorage.setItem('dynawarrior.slot.h', JSON.stringify(f)); } catch {}`);
    await b.dw(`d.issue({ type: 'recruit', corp: d.ui.localCorp, agent: s.corps[d.ui.localCorp].recruits?.[0]?.id ?? -1 }); d.tickDay(s); d.refresh();`);
    await b.key('F9', 'F9');
    await v('schnellladen-rueckfrage');
    await b.key('Escape');
  });

  await step(ctx, 'Spielmenü und Speicherplätze', async () => {
    await b.dw(`d.sysMenu.close(); d.ui.modal = null; d.refresh();`);
    await b.key('Escape');
    await v('spielmenue');
    await b.clickSel('[data-sys="saves"][data-arg="save"]');
    await v('speichern');
    await step(ctx, 'Überschreiben', async () => {
      await b.clickSel('[data-sys="slot-save"]');
      if (await b.ev(`!!document.querySelector('.sys-confirm')`)) {
        await v('speichern-ueberschreiben');
        await b.key('Escape');
      }
    });
    await step(ctx, 'Löschen', async () => {
      await b.clickSel('[data-sys="slot-del"]');
      await v('speichern-loeschen');
      await b.key('Escape');
    });
    await b.clickSel('[data-sys="mode"][data-arg="load"]');
    await v('laden');
    await step(ctx, 'Laden-Rückfrage', async () => {
      await b.dw(`d.issue({ type: 'recruit', corp: d.ui.localCorp, agent: -1 }); d.tickDay(s);`);
      await b.clickSel('[data-sys="slot-load"]');
      if (await b.ev(`!!document.querySelector('.sys-confirm')`)) {
        await v('laden-rueckfrage');
        await b.key('Escape');
      }
    });
    await b.dw(`d.sysMenu.close(); d.sysMenu.show('pause');`);
    await b.clickSel('[data-sys="title"]');
    await v('titel-fortsetzen-frei');
    await b.clickSel('.title [data-act="saves"]');
    await v('laden-vom-titel');
    await b.dw(`d.sysMenu.close();`);
  });

  await step(ctx, 'Einstellungen', async () => {
    await b.clickSel('.title [data-act="settings"]');
    for (const tab of ['audio', 'display', 'controls', 'game']) {
      await b.clickSel(`[data-sys="tab"][data-arg="${tab}"]`);
      await v(`einstellungen-${tab}`);
      if (tab === 'controls') {
        await b.clickSel('[data-sys="bind"]');
        await v('einstellungen-taste-druecken');
        await b.key('Escape');
        if (await b.clickSel('[data-sys="resetkeys"]', false)) {
          if (await b.ev(`!!document.querySelector('.sys-confirm')`)) {
            await v('einstellungen-tasten-zuruecksetzen');
            await b.key('Escape');
          }
        }
      }
    }
    await b.clickSel('[data-sys="reset"]');
    if (await b.ev(`!!document.querySelector('.sys-confirm')`)) {
      await v('einstellungen-zuruecksetzen');
      await b.key('Escape');
    }
    await b.dw(`d.sysMenu.close();`);
  });
}

// ------------------------------------------------------------------ Tour: im Netz

async function netTour(A, B, ctx) {
  const relay = ctx.relay;
  const va = (name) => view(A, ctx, name);
  const vb = (name) => view(B, ctx, name);
  const both = async (name) => { await va(name); await vb(name); };
  const onBoth = async (body) => { await A.dw(body); await B.dw(body); };
  for (const b of [A, B]) await b.size(ctx.w, ctx.h);
  await A.goto();
  await A.reset(ctx.lang, { 'dynawarrior.profile': await fullProfile(A, 8, ['a']) });
  await B.reset(ctx.lang);
  const pause = async (on) => {
    if ((await A.ev(`window.__dw.session.paused`)) !== on) await A.clickSel('#top [data-act="speed"][data-arg="0"]');
    await A.wait(`window.__dw.session.paused === ${on}`, 4000);
  };
  const startGame = async () => {
    await A.clickSel('[data-act="mp-start"]');
    await A.wait(`!!window.__dw.net && window.__dw.ui.modal === 'briefing'`, 10000);
    await B.wait(`!!window.__dw.net && window.__dw.ui.modal === 'briefing'`, 10000);
    await sleep(700);
  };
  const seatUp = async () => {
    const seats = await A.ev(`[...document.querySelectorAll('.seat:not([disabled])')].map((e) => e.dataset.arg)`);
    await A.clickSel(`.seat[data-arg="${seats[0]}"]`);
    await sleep(300);
    await B.clickSel(`.seat[data-arg="${seats[1]}"]`);
    await sleep(300);
    if (await B.ev(`!document.querySelector('[data-act="mp-ready"].on')`)) await B.clickSel('[data-act="mp-ready"]');
    await A.wait(`document.querySelector('[data-act="mp-start"]')?.disabled === false`, 5000);
  };

  await step(ctx, 'Lobby', async () => {
    await A.clickSel('.title [data-act="mp"]');
    await va('mehrspieler');
    await A.type('input[data-field="mp-name"]', 'Alice');
    await A.type('input[data-field="mp-address"]', relay);
    await A.key('Enter');
    await A.wait(`window.__dw.ui.modal === 'lobby'`, 10000);
    await B.clickSel('.title [data-act="mp"]');
    await B.type('input[data-field="mp-name"]', 'Bob');
    await B.type('input[data-field="mp-address"]', relay);
    await B.clickSel('[data-act="mp-join"]');
    await B.wait(`window.__dw.ui.modal === 'lobby'`, 10000);
    await sleep(600);
    await both('lobby-versus');
    const diffs = await A.ev(`[...document.querySelectorAll('[data-act="mp-diff"]')].map((e) => e.dataset.arg)`);
    for (const d of diffs) {
      await A.clickSel(`[data-act="mp-diff"][data-arg="${d}"]`);
      await sleep(300);
      await va(`lobby-versus-${d}`);
    }
    await A.clickSel(`[data-act="mp-diff"][data-arg="${diffs[1] ?? diffs[0]}"]`);
    const maps = await A.ev(`[...document.querySelectorAll('[data-act="mp-map"]')].map((e) => e.dataset.arg)`);
    for (const m of maps.slice(1)) {
      await A.clickSel(`[data-act="mp-map"][data-arg="${m}"]`);
      await sleep(300);
      await va(`lobby-karte-${m}`);
    }
    await A.clickSel('[data-act="mp-shuffle"]');
    await sleep(300);
    await both('lobby-auslosung');
    await A.clickSel('[data-act="mp-shuffle"]');
    await A.clickSel(`[data-act="mp-map"][data-arg="${maps[0]}"]`);
    await A.clickSel('.modes .pick[data-arg="campaign"]');
    await sleep(500);
    const chapters = await A.ev(`[...document.querySelectorAll('.pick.chap:not([disabled])')].map((e) => e.dataset.arg)`);
    for (const c of chapters) {
      await A.clickSel(`.pick.chap[data-arg="${c}"]`);
      await sleep(350);
      await va(`lobby-kampagne-${c}`);
      if (c === 'c1' || c === 'c6') await vb(`lobby-kampagne-${c}`);
    }
    await A.clickSel('.modes .pick[data-arg="coop"]');
    await sleep(500);
    await seatUp();
    await sleep(300);
    await both('lobby-koop-bereit');
  });

  await step(ctx, 'Koop-Partie', async () => {
    await startGame();
    await both('koop-besprechung');
    await A.clickSel('.briefing [data-act="close"]');
    await B.clickSel('.briefing [data-act="close"]');
    await sleep(400);
    await both('koop-spiel');
    const [ca, cb] = [await A.ev(`window.__dw.ui.localCorp`), await B.ev(`window.__dw.ui.localCorp`)];
    await step(ctx, 'Überweisen', async () => {
      await A.clickSel(`.netstrip [data-act="coop-give"][data-arg="${cb}"]`);
      await va('koop-ueberweisen-leer');
      await A.clickSel('[data-act="coop-amt"][data-arg="credits:500"]', false);
      await A.clickSel('[data-act="coop-amt"][data-arg="data:10"]', false);
      await va('koop-ueberweisen');
      await A.clickSel('[data-act="coop-send"]', false);
      await sleep(600);
      await both('koop-ueberwiesen');
      if (await A.ev(`window.__dw.ui.modal === 'transfer'`)) await A.key('Escape');
    });
    await step(ctx, 'Signale', async () => {
      const hqB = await B.ev(`window.__dw.state.hq['${cb}']`);
      await B.clickSector(hqB);
      await vb('koop-sektor-buendnis');
      await B.clickSel('#right [data-act="coop-ping"][data-arg="help"]');
      await A.wait(`window.__dw.state.corps['${cb}'].ping?.kind === 'help'`, 6000);
      await sleep(300);
      await both('koop-signal-hilfe');
      await A.clickSector(hqB);
      await va('koop-sektor-signal');
      await B.clickSel('#right [data-act="coop-ping"][data-arg="target"]', false);
      await sleep(900);
      await va('koop-signal-ziel');
    });
    await step(ctx, 'Schulterschluss', async () => {
      const target = await A.ev(`(() => { const s = window.__dw.state; const home = s.sectors.find((x) => x.id === s.hq['${ca}']); return home.links.find((id) => !s.sectors.find((x) => x.id === id).hq); })()`);
      await A.clickSel('#left .card.agent:not(.recruit)');
      await A.clickSector(target);
      await A.clickSel('#right button.op[data-arg="infiltrate"]');
      await B.wait(`window.__dw.state.corps['${ca}'].agents.some((a) => a.op && a.op.sector === '${target}')`, 6000);
      await B.clickSel('#left .card.agent:not(.recruit)');
      await B.clickSector(target);
      await sleep(300);
      await vb('koop-schulterschluss-sektor');
      await B.clickSel('#right button.op[data-arg="infiltrate"]');
      await A.wait(`window.__dw.state.corps['${cb}'].agents.some((a) => a.op?.joint)`, 6000);
      await sleep(300);
      await both('koop-schulterschluss');
    });
    await step(ctx, 'Gefallener Verbündeter', async () => {
      await A.dw(`const hq = s.sectors.find((x) => x.id === s.hq['${cb}']); const foes = Object.keys(s.corps).filter((f) => !s.humans.includes(f)); for (const f of Object.keys(s.corps)) hq.influence[f] = 0; hq.influence['${cb}'] = 10; hq.influence[foes[0]] = 45; hq.influence[foes[1]] = 40; hq.shield = 0; hq.shieldBy = null; s.corps['${ca}'].credits = 9000;`);
      await pause(false);
      await A.wait(`window.__dw.state.corps['${cb}'].alive === false`, 25000);
      await B.wait(`window.__dw.state.corps['${cb}'].alive === false`, 25000);
      await pause(true);
      await sleep(900);
      await A.dw(`d.ui.selectedSector = null; d.refresh();`);
      await B.dw(`d.ui.selectedSector = null; d.refresh();`);
      await both('koop-gefallen');
    });
    await step(ctx, 'Hilfe und Spielmenü', async () => {
      await B.clickSel('#top [data-act="help"]');
      await vb('koop-hilfe');
      await B.key('Escape');
      await A.key('Escape');
      await A.key('Escape');
      if (await A.ev(`window.__dw.ui.modal === 'netmenu'`)) {
        await va('netz-spielmenue');
        await A.key('Escape');
      }
    });
    await step(ctx, 'Schlussbilanz', async () => {
      await A.dw(`for (const sec of s.sectors) { if (sec.hq) continue; for (const f of Object.keys(s.corps)) sec.influence[f] = 0; sec.influence['${ca}'] = 35; sec.influence['${cb}'] = 35; }`);
      await pause(false);
      await A.wait(`window.__dw.state.result !== null`, 25000);
      await B.wait(`window.__dw.state.result !== null`, 25000);
      await sleep(1500);
      await both('koop-ende-gewonnen');
      // Die anderen Ausgänge nur als Anzeige: derselbe Eingriff in beiden Fenstern.
      for (const [reason, alliance] of [['dominion', 'lost'], ['eliminated', 'lost'], ['deadline', 'lost'], ['convergence', 'lost'], ['laststanding', 'won']]) {
        await onBoth(`s.result.reason = '${reason}'; s.result.alliance = '${alliance}'; d.refresh();`);
        await va(`koop-ende-${reason}-${alliance}`);
      }
      await onBoth(`s.result.reason = 'dominion'; s.result.alliance = 'won'; d.refresh();`);
    });
  });

  await step(ctx, 'Koop-Kampagne', async () => {
    await A.clickSel('[data-act="net-lobby"]');
    await A.wait(`window.__dw.ui.modal === 'lobby'`, 8000);
    await B.wait(`window.__dw.ui.modal === 'lobby'`, 8000);
    await sleep(800);
    await A.clickSel('.modes .pick[data-arg="campaign"]');
    await sleep(500);
    await A.clickSel(`.pick.chap[data-arg="${ctx.chapter}"]`);
    await sleep(500);
    await seatUp();
    await both(`lobby-kampagne-bereit-${ctx.chapter}`);
    await startGame();
    await both('koop-kapitel-besprechung');
    await A.clickSel('.briefing [data-act="close"]');
    await B.clickSel('.briefing [data-act="close"]');
    await sleep(400);
    await both('koop-kapitel-spiel');
    await B.clickSel('#top [data-act="help"]');
    await vb('koop-kapitel-hilfe');
    await B.key('Escape');
    await onBoth(END_CHAPTER(true, '', 0));
    await sleep(500);
    await both('koop-kapitel-gewonnen');
    if (await A.clickSel('[data-act="camp-credits"]', false)) {
      await va('koop-abspann');
      await A.clickSel('[data-act="camp-credits-close"]');
    }
    await onBoth(END_CHAPTER(false, 'deadline'));
    await both('koop-kapitel-verloren');
  });
}

// ------------------------------------------------------------------ Ablauf

const browsers = [];
let relayProc = null;
const cleanup = () => {
  for (const b of browsers) b.close();
  if (relayProc?.pid) try { spawn('taskkill', ['/pid', String(relayProc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { relayProc.kill(); }
};
process.on('uncaughtException', (e) => { console.log('ABBRUCH', e); cleanup(); process.exit(3); });
process.on('unhandledRejection', (e) => { console.log('ABBRUCH', e); cleanup(); process.exit(3); });
process.on('SIGINT', () => { cleanup(); process.exit(3); });

console.log(`Überlaufprüfung: ${LANGS.join(', ')} × ${SIZES.map((s) => s.join('×')).join(', ')} × ${TOURS.join(', ')} gegen ${URL_BASE}`);
if (TOURS.includes('solo')) {
  const b = await Browser.launch('S', PORT, { desktop: true });
  browsers.push(b);
  for (const lang of LANGS) {
    let first = true;
    for (const [w, h] of SIZES) {
      console.log(`— allein, ${lang} ${w}×${h}`);
      await soloTour(b, { lang, w, h, n: 0, tour: 's', first });
      first = false;
    }
  }
  b.close();
}
if (TOURS.includes('net')) {
  let run = 0;
  for (const lang of LANGS) {
    for (const [w, h] of SIZES) {
      console.log(`— im Netz, ${lang} ${w}×${h}`);
      // Je Durchgang frische Browser: Eine Netzsitzung hängt an der Seite, und der Platz in der Partie am Profil.
      // … und ein frisches Relay: Das alte hält die vorige Sitzung noch eine Weile fest. Die Ports wechseln, damit ein
      // Browser, der gerade endet, nicht für den neuen gehalten wird.
      relayProc = spawn(process.execPath, [join(PROJECT, 'desktop', 'relay.cjs'), '--port', String(RELAY_PORT + (run % 2)), '--host', '127.0.0.1'], { stdio: 'ignore' });
      await sleep(800);
      const A = await Browser.launch(`A${run}`, PORT + 1 + (run % 2) * 2);
      const B = await Browser.launch(`B${run}`, PORT + 2 + (run % 2) * 2);
      A.name = 'A';
      B.name = 'B';
      browsers.push(A, B);
      // Die Kapitel wechseln von Durchgang zu Durchgang, das Finale (mit Abspann) ist immer einmal je Sprache dabei.
      await soloGuard(() => netTour(A, B, { lang, w, h, n: 0, tour: 'n', relay: `127.0.0.1:${RELAY_PORT + (run % 2)}`, chapter: run % 2 === 0 ? 'c8' : CHAPTER_IDS[1 + (run % 6)] }));
      for (const b of [A, B]) if (b.errors.length) report.steps.push(`${lang}-${w}x${h} Seite ${b.name}: ${[...new Set(b.errors)].slice(0, 5).join(' | ')}`);
      A.close();
      B.close();
      const old = relayProc;
      relayProc = null;
      if (old?.pid) spawn('taskkill', ['/pid', String(old.pid), '/T', '/F'], { stdio: 'ignore' });
      await sleep(1200);
      run++;
    }
  }
}
async function soloGuard(fn) {
  try {
    await fn();
  } catch (e) {
    report.steps.push(`Tour abgebrochen: ${e?.message ?? e}`);
    console.log('  TOUR ABGEBROCHEN', e?.message ?? e);
  }
}
for (const b of browsers) if (b.name === 'S' && b.errors.length) report.steps.push(`Seite S: ${[...new Set(b.errors)].slice(0, 8).join(' | ')}`);
cleanup();
await sleep(800);

// Zusammenfassung
const byKind = {};
for (const f of report.findings) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
const distinct = new Set(report.findings.map((f) => `${f.tag}|${f.kind}|${f.at}|${f.text}`)).size;
writeFileSync(join(OUT, 'bericht.json'), JSON.stringify(report, null, 1));
console.log('\n==== Ergebnis ====');
console.log(`Geprüfte Ansichten: ${report.views}`);
console.log(`Befunde: ${report.findings.length} (${distinct} verschiedene)${Object.keys(byKind).length ? ' – ' + Object.entries(byKind).map(([k, n]) => `${k}: ${n}`).join(', ') : ''}; als gewollt übergangen: ${report.allowed}`);
console.log(`Fehlgeschlagene Schritte: ${report.steps.length}${report.steps.length ? '\n  ' + report.steps.join('\n  ') : ''}`);
console.log(`Seitenbilder und bericht.json: ${OUT}`);
for (let i = 0; i < 5; i++) {
  try {
    for (const d of readdirSync(WORK)) if (d.startsWith('edge-')) rmSync(join(WORK, d), { recursive: true, force: true });
    // Liegt der Bericht woanders, bleibt vom Arbeitsordner nichts übrig.
    if (readdirSync(WORK).length === 0) rmSync(WORK, { recursive: true, force: true });
    break;
  } catch {
    await sleep(500);
  }
}
process.exit(report.findings.length || report.steps.length ? 1 : 0);
