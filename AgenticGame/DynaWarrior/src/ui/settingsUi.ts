/**
 * Spielmenü, Einstellungen und Speicherplätze: ein eigenes Dialogfenster über allem anderen.
 *
 * Anders als die Dialoge des HUD (hud.ts baut sie bei jeder Änderung des Spielstands neu) gehört
 * dieses Fenster sich selbst: Es wird nur neu aufgebaut, wenn sich darin etwas ändert. Regler lassen
 * sich deshalb ziehen, ohne dass ihnen das Element unter der Maus weggetauscht wird, und eine
 * Tastenbelegung kann auf den nächsten Tastendruck warten.
 *
 * Solange es offen ist, gehören ihm alle Tasten (main.ts sieht sie nicht), und die Uhr einer
 * Solopartie steht.
 */
import './settings.css';
import { chapterById } from '../game/campaign';
import { DIFFICULTY_BY_ID, FACTIONS } from '../game/data';
import { isMapId, mapOf } from '../game/maps';
import type { FactionId } from '../game/types';
import { getLang, LANGS, setLang, t } from '../i18n';
import { gameWindow } from '../desktopWindow';
import { isTyping } from '../engine/mapKeys';
import { escapeHtml } from '../net/protocol';
import {
  loadBlock, MANUAL_SLOTS, NAME_MAX, saveBlock, slotLoadBlock, type PlayContext, type Saves, type SlotId, type SlotInfo,
} from '../saves';
import {
  ACTIONS, actionOf, AUTOSAVE_DAYS, bindKey, defaultSettings, EFFECT_LEVELS, FPS_LIMITS, isBindable, SECTIONS, SPEED_RANGE, TIP_DELAYS,
  UI_SCALE, type ActionId, type SectionId, type Settings, type SettingsStore,
} from '../settings';
import { keyLabel, loadKeyboardLayout } from './keyLabels';

type Screen = 'pause' | 'settings' | 'saves';

interface Confirm {
  title: string;
  text: string;
  yes: string;
  danger: boolean;
  /** Eine Taste, die wie „Ja“ wirkt (Schnellladen: dieselbe Taste noch einmal). */
  key?: string | null;
  run(): void;
}

/** Was das Menü vom Spiel braucht. */
export interface MenuHost {
  settings: SettingsStore;
  saves: Saves;
  /** Die Lage, nach der sich Speichern und Laden richten. */
  context(): PlayContext;
  /** Kennung der Partie, die gerade gespielt wird. */
  currentRun(): string | null;
  /** Ginge beim Laden Fortschritt verloren, der in keinem Platz von Hand gesichert ist? */
  unsaved(): boolean;
  /** Vorschlag für die Bezeichnung eines neuen Standes. */
  defaultName(): string;
  save(id: SlotId, name: string): boolean;
  load(id: SlotId): boolean;
  toTitle(): void;
  help(): void;
  /** Eine Nutzergeste ist da: Der Ton darf anlaufen. */
  gesture(): void;
  /** Ein Probeton, damit die Lautstärke beim Ziehen zu hören ist. */
  preview(): void;
  /** Das Menü wurde geöffnet oder geschlossen, oder die Sprache hat gewechselt. */
  changed(): void;
}

const attr = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const pct = (v: number): string => `${Math.round(v * 100)} %`;

export class SystemMenu {
  private el: HTMLElement;
  /** Offene Bildschirme, der oberste zuletzt; leer = geschlossen. */
  private stack: Screen[] = [];
  private tab: SectionId = 'audio';
  private mode: 'save' | 'load' = 'load';
  private confirm: Confirm | null = null;
  /** Die Tastenbelegung, die auf den nächsten Tastendruck wartet. */
  private capture: { action: ActionId; slot: 0 | 1 } | null = null;
  /** Rückmeldung in der Fußzeile des Dialogs. */
  private note: { text: string; tone: 'ok' | 'warn' } | null = null;
  /** Vom Spieler getippte Bezeichnung für den nächsten Stand; null = der Vorschlag gilt. */
  private name: string | null = null;
  private fullscreen = false;
  private lastPreview = 0;

  constructor(private host: MenuHost) {
    this.el = document.createElement('div');
    this.el.id = 'sysmenu';
    document.body.appendChild(this.el);
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('input', (e) => this.onInput(e, false));
    this.el.addEventListener('change', (e) => this.onInput(e, true));
    // Vor allen anderen: Was im Menü getippt wird, erreicht das Spiel nicht.
    window.addEventListener('keydown', (e) => this.onKey(e), true);
    gameWindow.onFullscreen((on) => {
      this.fullscreen = on;
      if (this.top === 'settings' && this.tab === 'display') this.render();
    });
    void gameWindow.isFullscreen().then((on) => {
      this.fullscreen = on;
    });
  }

  /** Liegt das Menü (oder eine seiner Rückfragen) gerade über dem Spiel? */
  get open(): boolean {
    return this.stack.length > 0 || this.confirm !== null;
  }

  private get top(): Screen | null {
    return this.stack[this.stack.length - 1] ?? null;
  }

  /** Öffnet einen Bildschirm; „Zurück“ führt dorthin, wo der Spieler herkam. */
  show(screen: Screen, mode: 'save' | 'load' = 'load'): void {
    if (this.top !== screen) this.stack.push(screen);
    if (screen === 'saves') {
      this.mode = mode;
      this.name = null;
    }
    this.note = null;
    this.capture = null;
    this.render();
    this.host.changed();
  }

  /** Spielmenü auf, oder zu, wenn es schon offen ist. */
  togglePause(): void {
    if (this.open) this.close();
    else this.show('pause');
  }

  close(): void {
    if (!this.open) return;
    this.stack = [];
    this.confirm = null;
    this.capture = null;
    this.note = null;
    this.render();
    this.host.changed();
  }

  /** Eine Rückfrage, auch ohne offenes Menü (Schnellladen). */
  ask(confirm: Confirm): void {
    this.confirm = confirm;
    this.render();
    this.host.changed();
  }

  /** Fragt, ob das Programm beendet werden soll (nur im Desktop-Programm). */
  askQuit(): void {
    if (!gameWindow.desktop) return;
    this.ask({
      title: t('ui.pause.quitTitle'),
      text: t(this.host.context().running ? 'ui.pause.quitSaved' : 'ui.pause.quitPlain'),
      yes: t('ui.pause.quit'),
      danger: true,
      run: () => gameWindow.quit(),
    });
  }

  /** Einen Schritt zurück: Rückfrage verwerfen, sonst den obersten Bildschirm schließen. */
  private back(): void {
    if (this.capture) this.capture = null;
    else if (this.confirm) this.confirm = null;
    else this.stack.pop();
    this.note = null;
    this.render();
    this.host.changed();
  }

  // ------------------------------------------------------------------ Eingaben

  private onKey(e: KeyboardEvent): void {
    if (!this.open) return;
    e.stopImmediatePropagation();
    if (e.isComposing) return;
    if (this.capture) {
      e.preventDefault();
      this.captureKey(e.code);
      return;
    }
    const typing = isTyping(e.target);
    if (e.key === 'Escape') {
      e.preventDefault();
      if (typing) (e.target as HTMLElement).blur();
      else this.back();
      return;
    }
    if (this.confirm && !e.repeat && (e.key === 'Enter' || (this.confirm.key && e.code === this.confirm.key))) {
      e.preventDefault();
      this.runConfirm();
      return;
    }
    if (typing) return;
    const action = actionOf(this.host.settings.value.controls.keys, e.code);
    // Die Menütaste schließt das Spielmenü auch wieder.
    if (action === 'menu' && !e.repeat && !this.confirm && this.top === 'pause') {
      e.preventDefault();
      this.close();
      return;
    }
    // Funktionstasten sollen im Menü nichts im Browser auslösen (F5 lädt sonst die Seite neu).
    if (/^F\d+$/.test(e.code) && e.code !== 'F11' && e.code !== 'F12') e.preventDefault();
  }

  private captureKey(code: string): void {
    const cap = this.capture;
    if (!cap) return;
    const store = this.host.settings;
    this.capture = null;
    this.note = null;
    if (code === 'Escape') {
      // Abbrechen: Die Belegung bleibt.
    } else if (code === 'Backspace' || code === 'Delete') {
      store.update((d) => {
        d.controls.keys = bindKey(d.controls.keys, cap.action, cap.slot, null).keys;
      });
    } else if (!isBindable(code)) {
      this.note = { text: t('ui.set.keys.reserved', { key: keyLabel(code) }), tone: 'warn' };
    } else {
      const result = bindKey(store.value.controls.keys, cap.action, cap.slot, code);
      store.update((d) => {
        d.controls.keys = result.keys;
      });
      if (result.taken) this.note = { text: t('ui.set.keys.taken', { key: keyLabel(code), action: t(`ui.act.${result.taken}`) }), tone: 'warn' };
    }
    this.render();
  }

  private runConfirm(): void {
    const c = this.confirm;
    if (!c) return;
    this.confirm = null;
    c.run();
    this.render();
    this.host.changed();
  }

  private onClick(e: MouseEvent): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-sys]');
    this.host.gesture();
    // Ein Klick irgendwohin beendet das Warten auf eine Taste.
    if (this.capture && (!el || el.dataset.sys !== 'bind')) {
      this.capture = null;
      if (!el) return this.render();
    }
    if (!el || el.hasAttribute('disabled')) return;
    const arg = el.dataset.arg ?? '';
    const store = this.host.settings;
    this.note = null;
    switch (el.dataset.sys) {
      case 'resume':
        return this.close();
      case 'back':
        return this.back();
      case 'settings':
        return this.show('settings');
      case 'saves':
        return this.show('saves', arg === 'save' ? 'save' : 'load');
      case 'help':
        this.close();
        this.host.help();
        return;
      case 'title':
        this.close();
        this.host.toTitle();
        return;
      case 'quit':
        return this.askQuit();
      case 'yes':
        return this.runConfirm();
      case 'tab':
        if (SECTIONS.includes(arg as SectionId)) this.tab = arg as SectionId;
        break;
      case 'toggle':
        store.update((d) => {
          const now = read(d, arg);
          if (typeof now === 'boolean') write(d, arg, !now);
        });
        break;
      case 'pick': {
        const [path, value] = arg.split('|');
        store.update((d) => {
          const now = read(d, path);
          write(d, path, typeof now === 'number' ? Number(value) : value);
        });
        break;
      }
      case 'fullscreen':
        void gameWindow.setFullscreen(!this.fullscreen).then((on) => {
          this.fullscreen = on;
          this.render();
        });
        return;
      case 'lang':
        setLang(arg);
        this.host.changed();
        break;
      case 'reset':
        this.confirm = {
          title: t('ui.set.resetTitle'),
          text: t('ui.set.resetText', { section: t(`ui.set.tab.${this.tab}`) }),
          yes: t('ui.set.reset'),
          danger: false,
          run: () => store.resetSection(this.tab),
        };
        break;
      case 'resetkeys':
        this.confirm = {
          title: t('ui.set.keys.resetTitle'),
          text: t('ui.set.keys.resetText'),
          yes: t('ui.set.keys.reset'),
          danger: false,
          run: () => store.resetKeys(),
        };
        break;
      case 'bind': {
        const [action, slot] = arg.split('|');
        if (ACTIONS.includes(action as ActionId)) this.capture = { action: action as ActionId, slot: slot === '1' ? 1 : 0 };
        break;
      }
      case 'mode':
        this.mode = arg === 'save' ? 'save' : 'load';
        break;
      case 'slot-save':
        this.saveTo(arg as SlotId);
        break;
      case 'slot-load':
        this.loadFrom(arg as SlotId);
        break;
      case 'slot-del':
        this.remove(arg as SlotId);
        break;
    }
    this.render();
  }

  private onInput(e: Event, done: boolean): void {
    const el = e.target;
    if (!(el instanceof HTMLInputElement)) return;
    if (el.dataset.name !== undefined) {
      this.name = el.value;
      return;
    }
    const path = el.dataset.set;
    if (!path) return;
    const value = Number(el.value) / 100;
    const out = el.parentElement?.querySelector('output');
    if (out) out.textContent = pct(value);
    // Die Größe der Oberfläche gilt erst beim Loslassen: Sonst wandert der Regler unter der Maus weg.
    if (path === 'display/uiScale' && !done) return;
    this.host.settings.update((d) => write(d, path, value));
    if (path === 'display/uiScale') return this.render();
    if (path.startsWith('audio/') && path !== 'audio/music') {
      const now = performance.now();
      if (now - this.lastPreview > 140) {
        this.lastPreview = now;
        this.host.preview();
      }
    }
  }

  // ------------------------------------------------------------------ Speichern und Laden

  private slotLabel(slot: SlotInfo): string {
    if (slot.kind !== 'manual') return t(`ui.saves.kind.${slot.kind}`);
    return slot.name ? escapeHtml(slot.name) : t('ui.saves.slotN', { n: MANUAL_SLOTS.indexOf(slot.id as (typeof MANUAL_SLOTS)[number]) + 1 });
  }

  private saveTo(id: SlotId): void {
    const host = this.host;
    if (id === 'auto' || saveBlock(host.context())) return;
    const slot = host.saves.info(id);
    const write = (): void => {
      const ok = host.save(id, (this.name ?? host.defaultName()).trim() || host.defaultName());
      this.note = ok ? { text: t('ui.saves.saved', { slot: this.slotLabel(host.saves.info(id)) }), tone: 'ok' } : { text: t('ui.saves.failed'), tone: 'warn' };
      if (ok) this.name = null;
    };
    if (slot.status === 'empty') return write();
    this.confirm = {
      title: t('ui.saves.overwriteTitle'),
      text: t('ui.saves.overwriteText', { slot: this.slotLabel(slot) }),
      yes: t('ui.saves.overwrite'),
      danger: true,
      run: write,
    };
  }

  private loadFrom(id: SlotId): void {
    const host = this.host;
    const slot = host.saves.info(id);
    if (slotLoadBlock(slot, host.context(), host.currentRun())) return;
    const go = (): void => {
      if (host.load(id)) this.close();
      else this.note = { text: t('ui.saves.loadFailed'), tone: 'warn' };
    };
    if (!host.unsaved()) return go();
    this.confirm = {
      title: t('ui.saves.loadTitle'),
      text: t('ui.saves.loadText', { slot: this.slotLabel(slot) }),
      yes: t('ui.saves.load'),
      danger: true,
      run: go,
    };
  }

  private remove(id: SlotId): void {
    const slot = this.host.saves.info(id);
    if (slot.status === 'empty') return;
    this.confirm = {
      title: t('ui.saves.deleteTitle'),
      text: t('ui.saves.deleteText', { slot: this.slotLabel(slot) }),
      yes: t('ui.saves.delete'),
      danger: true,
      run: () => {
        this.host.saves.remove(id);
        this.note = { text: t('ui.saves.deleted'), tone: 'ok' };
      },
    };
  }

  // ------------------------------------------------------------------ Aufbau

  /** Baut das Fenster neu auf. Die Rollposition des Inhalts bleibt, solange derselbe Bildschirm offen ist. */
  render(): void {
    const body = this.el.querySelector<HTMLElement>('.sys-body');
    const key = body?.dataset.key ?? '';
    const scroll = body?.scrollTop ?? 0;
    const html = this.confirm ? this.confirmHtml(this.confirm) : this.top === 'pause' ? this.pauseHtml() : this.top === 'settings' ? this.settingsHtml() : this.top === 'saves' ? this.savesHtml() : '';
    this.el.innerHTML = html;
    this.el.classList.toggle('open', html !== '');
    const next = this.el.querySelector<HTMLElement>('.sys-body');
    if (next && next.dataset.key === key) {
      next.scrollTop = scroll;
      this.el.querySelector('.dialog')?.classList.add('still');
    }
    if (this.top === 'settings' && this.tab === 'controls') loadKeyboardLayout(() => this.top === 'settings' && this.render());
  }

  private confirmHtml(c: Confirm): string {
    return `
      <div class="dialog sys-confirm${c.danger ? ' tone-bad' : ''}">
        <h1>${c.title}</h1>
        <p>${c.text}</p>
        <div class="choices">
          <button class="${c.danger ? 'danger' : 'pri'}" data-sys="yes">${c.yes}</button>
          <button data-sys="back">${t('ui.set.cancel')}</button>
        </div>
      </div>`;
  }

  private pauseHtml(): string {
    const ctx = this.host.context();
    const why = saveBlock(ctx);
    const inGame = ctx.running && !ctx.net;
    return `
      <div class="dialog sys-pause">
        <h1>${t('ui.pause.title')}</h1>
        <p class="keys">${t(inGame ? 'ui.pause.note' : 'ui.pause.noteIdle')}</p>
        <div class="choices col">
          <button class="pri" data-sys="resume">${t('ui.pause.resume')}</button>
          <button data-sys="saves" data-arg="save"${why ? ` disabled title="${attr(t(`ui.saves.block.${why}`))}"` : ''}>${t('ui.pause.save')}</button>
          <button data-sys="saves" data-arg="load">${t('ui.pause.load')}</button>
          <button data-sys="settings">${t('ui.set.title')}</button>
          <button data-sys="help">${t('ui.intro.how')}</button>
          <button data-sys="title">${t('ui.pause.toTitle')}</button>
          ${gameWindow.desktop ? `<button class="danger" data-sys="quit">${t('ui.pause.quit')}</button>` : ''}
        </div>
        ${why === 'daily' ? `<p class="keys sys-why">${t('ui.saves.block.daily')}</p>` : ''}
      </div>`;
  }

  // --- Bausteine der Einstellungen

  private row(label: string, control: string, hint = ''): string {
    return `<div class="sys-row"><div class="sys-label"><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</div><div class="sys-ctl">${control}</div></div>`;
  }

  private slider(path: string, value: number, min: number, max: number, step: number, disabled = false): string {
    return `<input type="range" data-set="${path}" min="${Math.round(min * 100)}" max="${Math.round(max * 100)}" step="${Math.round(step * 100)}" value="${Math.round(value * 100)}"${disabled ? ' disabled' : ''}><output>${pct(value)}</output>`;
  }

  private toggle(path: string, on: boolean): string {
    return `<button class="sys-switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" data-sys="toggle" data-arg="${path}"><i></i><span>${t(on ? 'ui.set.on' : 'ui.set.off')}</span></button>`;
  }

  private seg(path: string, current: string | number, options: readonly (readonly [string | number, string])[]): string {
    return `<div class="sys-seg">${options.map(([v, label]) => `<button class="${v === current ? 'on' : ''}" data-sys="pick" data-arg="${path}|${v}">${label}</button>`).join('')}</div>`;
  }

  private audioTab(s: Settings): string {
    const a = s.audio;
    return (
      this.row(t('ui.set.audio.master'), this.slider('audio/master', a.master, 0, 1, 0.01)) +
      this.row(t('ui.set.audio.music'), this.slider('audio/music', a.music, 0, 1, 0.01)) +
      this.row(t('ui.set.audio.sfx'), this.slider('audio/sfx', a.sfx, 0, 1, 0.01)) +
      this.row(t('ui.set.audio.muted'), this.toggle('audio/muted', a.muted), t('ui.set.audio.mutedHint', { key: this.keysOf('mute') })) +
      this.row(t('ui.set.audio.background'), this.toggle('audio/muteInBackground', a.muteInBackground), t('ui.set.audio.backgroundHint'))
    );
  }

  private displayTab(s: Settings): string {
    const d = s.display;
    const real = gameWindow.desktop ? gameWindow.applyScale(d.uiScale) : 1;
    const scaleHint = !gameWindow.desktop
      ? t('ui.set.display.scaleDesktop')
      : real < d.uiScale - 0.001
        ? t('ui.set.display.scaleCapped', { n: Math.round(real * 100) })
        : t('ui.set.display.scaleHint');
    return (
      this.row(
        t('ui.set.display.fullscreen'),
        `<button class="sys-switch${this.fullscreen ? ' on' : ''}" role="switch" aria-checked="${this.fullscreen}" data-sys="fullscreen"><i></i><span>${t(this.fullscreen ? 'ui.set.on' : 'ui.set.off')}</span></button>`,
        t(gameWindow.desktop ? 'ui.set.display.fullscreenHint' : 'ui.set.display.fullscreenBrowser'),
      ) +
      this.row(t('ui.set.display.scale'), this.slider('display/uiScale', d.uiScale, UI_SCALE.min, UI_SCALE.max, UI_SCALE.step, !gameWindow.desktop), scaleHint) +
      this.row(t('ui.set.display.effects'), this.seg('display/effects', d.effects, EFFECT_LEVELS.map((v) => [v, t(`ui.set.display.fx.${v}`)] as const)), t('ui.set.display.effectsHint')) +
      this.row(t('ui.set.display.calm'), this.toggle('display/reduceMotion', d.reduceMotion), t('ui.set.display.calmHint')) +
      this.row(
        t('ui.set.display.fps'),
        this.seg('display/fpsLimit', d.fpsLimit, FPS_LIMITS.map((v) => [v, v === 0 ? t('ui.set.display.fpsOff') : t('ui.set.display.fpsN', { n: v })] as const)),
        t('ui.set.display.fpsHint'),
      )
    );
  }

  private keysOf(action: ActionId): string {
    const pair = this.host.settings.value.controls.keys[action].filter((c): c is string => c !== null);
    return pair.length ? pair.map(keyLabel).join(' / ') : '—';
  }

  private controlsTab(s: Settings): string {
    const c = s.controls;
    const chip = (action: ActionId, slot: 0 | 1): string => {
      const waiting = this.capture?.action === action && this.capture.slot === slot;
      const code = c.keys[action][slot];
      return `<button class="sys-key${waiting ? ' wait' : ''}${code ? '' : ' none'}" data-sys="bind" data-arg="${action}|${slot}" title="${attr(t('ui.set.keys.chipTip'))}">${waiting ? t('ui.set.keys.press') : code ? escapeHtml(keyLabel(code)) : '—'}</button>`;
    };
    const rows = ACTIONS.map((a) => `<div class="sys-bind"><span>${t(`ui.act.${a}`)}</span>${chip(a, 0)}${chip(a, 1)}</div>`).join('');
    return (
      this.row(t('ui.set.controls.invertDrag'), this.toggle('controls/invertDrag', c.invertDrag), t(c.invertDrag ? 'ui.set.controls.invertDragOn' : 'ui.set.controls.invertDragOff')) +
      this.row(t('ui.set.controls.invertZoom'), this.toggle('controls/invertZoom', c.invertZoom), t(c.invertZoom ? 'ui.set.controls.invertZoomOn' : 'ui.set.controls.invertZoomOff')) +
      this.row(t('ui.set.controls.zoomSpeed'), this.slider('controls/zoomSpeed', c.zoomSpeed, SPEED_RANGE.min, SPEED_RANGE.max, SPEED_RANGE.step)) +
      this.row(t('ui.set.controls.panSpeed'), this.slider('controls/panSpeed', c.panSpeed, SPEED_RANGE.min, SPEED_RANGE.max, SPEED_RANGE.step), t('ui.set.controls.panSpeedHint')) +
      this.row(t('ui.set.controls.keyScroll'), this.toggle('controls/keyScroll', c.keyScroll), t('ui.set.controls.keyScrollHint', { keys: [this.keysOf('panUp'), this.keysOf('panLeft'), this.keysOf('panDown'), this.keysOf('panRight')].join(' · ') })) +
      this.row(t('ui.set.controls.edgeScroll'), this.toggle('controls/edgeScroll', c.edgeScroll), t('ui.set.controls.edgeScrollHint')) +
      `<h2><span>${t('ui.set.keys.title')}</span><small>${t('ui.set.keys.hint')}</small></h2>
       <div class="sys-binds">${rows}</div>
       <p class="keys">${t('ui.set.keys.fixed')}</p>
       <div class="sys-inline"><button data-sys="resetkeys">${t('ui.set.keys.reset')}</button></div>`
    );
  }

  private gameTab(s: Settings): string {
    const g = s.game;
    const langs = `<div class="sys-seg wrap">${LANGS.map((l) => `<button class="${l.code === getLang() ? 'on' : ''}" data-sys="lang" data-arg="${l.code}" lang="${l.code}">${l.name}</button>`).join('')}</div>`;
    return (
      this.row(t('ui.intro.language'), langs) +
      this.row(t('ui.set.game.autoPause'), this.toggle('game/autoPauseEvents', g.autoPauseEvents), t('ui.set.game.autoPauseHint', { key: this.keysOf('pause') })) +
      this.row(t('ui.set.game.pauseOnBlur'), this.toggle('game/pauseOnBlur', g.pauseOnBlur), t('ui.set.game.soloOnly')) +
      this.row(
        t('ui.set.game.autosave'),
        this.seg('game/autosaveDays', g.autosaveDays, AUTOSAVE_DAYS.map((v) => [v, v === 0 ? t('ui.set.game.autosaveOff') : v === 1 ? t('ui.set.game.autosaveDaily') : t('ui.set.game.autosaveN', { n: v })] as const)),
        t('ui.set.game.autosaveHint'),
      ) +
      this.row(t('ui.set.game.tipDelay'), this.seg('game/tipDelay', g.tipDelay, TIP_DELAYS.map((v) => [v, t(`ui.set.game.tip.${v}`)] as const)), t('ui.set.game.tipDelayHint')) +
      this.row(t('ui.set.game.hints'), this.toggle('game/hints', g.hints), t('ui.set.game.hintsHint'))
    );
  }

  private settingsHtml(): string {
    const s = this.host.settings.value;
    const tabs = SECTIONS.map((id) => `<button class="${id === this.tab ? 'on' : ''}" data-sys="tab" data-arg="${id}">${t(`ui.set.tab.${id}`)}</button>`).join('');
    const body = this.tab === 'audio' ? this.audioTab(s) : this.tab === 'display' ? this.displayTab(s) : this.tab === 'controls' ? this.controlsTab(s) : this.gameTab(s);
    const isDefault = JSON.stringify(s[this.tab]) === JSON.stringify(defaultSettings()[this.tab]);
    return `
      <div class="dialog sys sys-settings">
        <h1>${t('ui.set.title')} <button class="x" data-sys="back" title="${attr(t('ui.set.done'))}">×</button></h1>
        <div class="sys-tabs">${tabs}</div>
        <div class="sys-body" data-key="settings-${this.tab}">${body}</div>
        <div class="sys-foot">
          <button data-sys="reset"${isDefault ? ' disabled' : ''}>${t('ui.set.reset')}</button>
          ${this.noteHtml(t('ui.set.saved'))}
          <button class="pri" data-sys="back">${t('ui.set.done')}</button>
        </div>
      </div>`;
  }

  private noteHtml(idle = ''): string {
    return this.note ? `<span class="sys-note ${this.note.tone}">${this.note.text}</span>` : `<span class="sys-note">${idle}</span>`;
  }

  private slotMeta(slot: SlotInfo): string {
    if (slot.status === 'empty') return `<span class="dim">${t('ui.saves.empty')}</span>`;
    if (slot.status === 'corrupt') return `<span class="bad">${t('ui.saves.corrupt')}</span>`;
    const m = slot.meta;
    const parts: string[] = [];
    if (m) {
      const corp = Object.hasOwn(FACTIONS, m.corp) ? FACTIONS[m.corp as FactionId] : null;
      parts.push(corp ? `<b style="color:${corp.color}">${corp.name}</b>` : escapeHtml(m.corp));
      parts.push(t('ui.top.day', { n: m.day }));
      parts.push(escapeHtml(DIFFICULTY_BY_ID[m.difficulty as keyof typeof DIFFICULTY_BY_ID]?.name ?? m.difficulty));
      // Ein Kampagnenkapitel nennt Kapitel und Karte, eine freie Partie die Karte.
      const chapter = chapterById(m.chapter);
      const map = isMapId(m.map) ? mapOf(m.map).name : m.map;
      if (chapter) parts.push(`<span class="gold" title="${attr(t(`campaign.ch.${chapter.id}.title`))}">${escapeHtml(t('campaign.ui.kicker', { n: chapter.index + 1, map }))}</span>`);
      else if (m.map) parts.push(escapeHtml(map));
      if (m.daily) parts.push(`<span class="gold">${t('legacy.ui.daily')}</span>`);
      if (m.ended) parts.push(t('ui.saves.ended'));
    }
    const text = parts.join(' · ');
    return slot.status === 'incompatible'
      ? `<span class="bad sys-status" title="${attr(t('ui.saves.incompatibleTip'))}">${t('ui.saves.incompatible', { v: slot.version ?? '?' })}</span>${text ? `<span class="dim">${text}</span>` : ''}`
      : text;
  }

  private savesHtml(): string {
    const host = this.host;
    const ctx = host.context();
    const cantSave = saveBlock(ctx);
    const cantLoad = loadBlock(ctx);
    // Ohne laufende Partie gibt es nichts zu speichern: Dann zeigt der Dialog nur das Laden.
    const mode = this.mode === 'save' && (cantSave === 'nogame' || cantSave === 'ended') ? 'load' : this.mode;
    const saving = mode === 'save';
    const lang = getLang();
    const when = (at: number): string => (at > 0 ? new Date(at).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }) : '');
    const rows = host.saves
      .list()
      .filter((slot) => !(saving && slot.kind === 'auto'))
      .map((slot) => {
        let main: string;
        if (saving) {
          main = `<button class="${slot.status === 'empty' ? 'pri' : ''}" data-sys="slot-save" data-arg="${slot.id}"${cantSave ? ' disabled' : ''}>${t(slot.status === 'empty' ? 'ui.saves.saveHere' : 'ui.saves.overwrite')}</button>`;
        } else {
          const why = slotLoadBlock(slot, ctx, host.currentRun());
          const tip = why === 'daily' ? t('ui.saves.block.dailyLoad') : why === 'net' ? t('ui.saves.block.net') : '';
          main = slot.status !== 'ok' ? '' : `<button class="pri" data-sys="slot-load" data-arg="${slot.id}"${why ? ' disabled' : ''}${tip ? ` title="${attr(tip)}"` : ''}>${t('ui.saves.load')}</button>`;
        }
        const del = slot.status === 'empty' ? '' : `<button class="sys-del" data-sys="slot-del" data-arg="${slot.id}" title="${attr(t('ui.saves.delete'))}">×</button>`;
        return `
          <div class="sys-slot ${slot.status} ${slot.kind}">
            <div class="sys-slot-name"><b>${this.slotLabel(slot)}</b>${slot.kind === 'manual' ? '' : `<small>${t(`ui.saves.kindHint.${slot.kind}`, { key: this.keysOf('quicksave') })}</small>`}</div>
            <div class="sys-slot-meta">${this.slotMeta(slot)}</div>
            <time>${when(slot.at)}</time>
            <div class="sys-slot-act">${main}${del}</div>
          </div>`;
      })
      .join('');
    const block = saving ? cantSave : cantLoad;
    const warn = block ? `<p class="mp-error">${t(`ui.saves.block.${block}`)}</p>` : '';
    const nameRow = saving && !cantSave
      ? `<label class="fieldrow"><span>${t('ui.saves.name')}</span><input type="text" data-name maxlength="${NAME_MAX}" value="${attr(this.name ?? host.defaultName())}" spellcheck="false"></label>`
      : '';
    const canSwitch = !(cantSave === 'nogame' || cantSave === 'ended');
    const tabs = canSwitch
      ? `<div class="sys-tabs"><button class="${saving ? 'on' : ''}" data-sys="mode" data-arg="save">${t('ui.pause.save')}</button><button class="${saving ? '' : 'on'}" data-sys="mode" data-arg="load">${t('ui.pause.load')}</button></div>`
      : '';
    return `
      <div class="dialog sys sys-saves">
        <h1>${t(saving ? 'ui.pause.save' : 'ui.pause.load')} <button class="x" data-sys="back">×</button></h1>
        ${tabs}${warn}${nameRow}
        <div class="sys-body" data-key="saves-${mode}"><div class="sys-slots">${rows}</div></div>
        <div class="sys-foot">
          ${this.noteHtml(t(saving ? 'ui.saves.hintSave' : 'ui.saves.hintLoad', { save: this.keysOf('quicksave'), load: this.keysOf('quickload') }))}
          <button data-sys="back">${t('ui.set.back')}</button>
        </div>
      </div>`;
  }
}

/** Liest eine Einstellung über ihren Pfad („audio/master“). */
function read(s: Settings, path: string): unknown {
  const [section, key] = path.split('/');
  const box = (s as unknown as Record<string, Record<string, unknown>>)[section];
  return box && Object.hasOwn(box, key) ? box[key] : undefined;
}

/** Setzt eine Einstellung über ihren Pfad; Unbekanntes bleibt ohne Wirkung (geprüft wird beim Ablegen). */
function write(s: Settings, path: string, value: unknown): void {
  const [section, key] = path.split('/');
  if (!SECTIONS.includes(section as SectionId)) return;
  const box = (s as unknown as Record<string, Record<string, unknown>>)[section];
  if (Object.hasOwn(box, key) && key !== 'keys') box[key] = value;
}
