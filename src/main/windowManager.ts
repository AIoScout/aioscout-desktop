// Window + subpage management. One BrowserWindow hosts the shell renderer;
// each subpage (block coding / AI training) is a sandboxed WebContentsView
// with NO nodeIntegration and NO preload — the mixly frontend must believe it
// runs in a plain browser (its env switch checks window.process) and talk to
// the embedded server over http/ws like in web mode.

import { BrowserWindow, WebContentsView, nativeTheme, shell } from 'electron';
import path from 'node:path';
import { AppSettings, PageId, Rect } from '../shared/types';

const HIDE_MIXLY_HOME_CSS = '[m-id="home-btn"]{display:none!important}';

// Win/Linux Window Controls Overlay colors, matched to the shell tokens
// (topbar bg = --canvas, symbols = --ink; 56px = .topbar height).
function titleBarOverlayColors() {
  return {
    color: '#efeef8',
    symbolColor: '#1a1c1c',
    height: 60
  };
}

export class WindowManager {
  readonly main: BrowserWindow;
  private coding: WebContentsView | null = null;
  private training: WebContentsView | null = null;
  private active: PageId | null = null;
  private bounds: Rect = { x: 0, y: 0, width: 0, height: 0 };
  /** A shell-drawn modal (Licenses dialog, EULA gate) is open. */
  private overlayOpen = false;

  constructor() {
    // One merged title bar: the shell's topbar doubles as the drag region.
    // mac keeps the native traffic lights (hiddenInset); win/linux draw the
    // native Window Controls Overlay over the bar's right end.
    const isMac = process.platform === 'darwin';
    this.main = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 1200,
      minHeight: 760,
      title: 'AIoScout',
      titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
      ...(isMac
        ? { trafficLightPosition: { x: 16, y: 22 } }
        : { titleBarOverlay: titleBarOverlayColors() }),
      backgroundColor: '#efeef8',
      webPreferences: {
        // Shell renderer: isolated + sandboxed, talks to main via preload only.
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    if (!isMac) {
      // Overlay colors must follow the system theme like the shell tokens do.
      nativeTheme.on('updated', () => {
        if (this.main.isDestroyed()) return;
        try {
          this.main.setTitleBarOverlay(titleBarOverlayColors());
        } catch {
          /* window gone */
        }
      });
    }
    this.main.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url);
      return { action: 'deny' };
    });
  }

  get activePage(): PageId | null {
    return this.active;
  }

  private activeView(): WebContentsView | null {
    if (this.active === 'coding') return this.coding;
    if (this.active === 'training') return this.training;
    return null;
  }

  /**
   * The shell renderer draws its modals (Licenses dialog, EULA gate) in the
   * base layer, which every subpage WebContentsView sits on top of — so on
   * the training / coding pages they would be covered by the subpage. While
   * one is open the active subpage view is hidden instead of detached: the
   * page keeps running (serial monitor, live training) and reappears on top
   * of the same shell when the modal closes.
   */
  setOverlayOpen(open: boolean): void {
    this.overlayOpen = open;
    const view = this.activeView();
    if (view && !view.webContents.isDestroyed()) view.setVisible(!open);
    if (open) {
      // Keyboard focus may still be in the (now hidden) subpage.
      try {
        this.main.webContents.focus();
      } catch {
        /* window gone */
      }
    }
  }

  get codingUrl(): string | null {
    return this.coding ? this.coding.webContents.getURL() : null;
  }

  /**
   * JS injection into the block-coding view (the smartcar plugin's globals
   * live there). Resolves with the expression's value, or null when the
   * view does not exist / is not ready — callers may retry after
   * show('coding').
   */
  runOnCodingPage(js: string): Promise<unknown> | null {
    if (!this.coding) return null;
    try {
      return this.coding.webContents.executeJavaScript(js, true);
    } catch {
      return null;
    }
  }

  /** Attach (lazily creating + loading) the view for a page. */
  show(page: PageId, url: string | null, settings: AppSettings): void {
    if (!url) return;
    const existing = page === 'coding' ? this.coding : this.training;
    const view = existing ?? this.createView(page);
    if (page === 'coding') this.coding = view;
    else this.training = view;

    this.detachInactive(page);
    if (!this.main.contentView.children.includes(view)) {
      this.main.contentView.addChildView(view);
    }
    this.applyBounds(view);
    this.active = page;
    // A view attached while a shell modal is open (e.g. the training backend
    // finishing its boot behind the Licenses dialog) must stay behind it.
    view.setVisible(!this.overlayOpen);

    // WebContentsView's document.visibilityState does not reliably flip
    // when the view is re-attached, so tell the coding page explicitly —
    // its smartcar plugin reopens serial monitors the shell's handoff
    // (/serial/close-all) had closed while the page was hidden.
    if (page === 'coding') {
      try {
        view.webContents.executeJavaScript(
          'window.__aioscoutSignalVisible && window.__aioscoutSignalVisible()'
        ).catch(() => {});
      } catch {
        /* view not ready */
      }
    }

    // First-time load sequence, or the backend restarted on a new port —
    // point the view at the requested URL. For the coding view we land on
    // the server root first so we can pre-seed localStorage (language,
    // theme) on the right origin, then navigate to the board editor URL.
    const origin = new URL(url).origin;
    const current = view.webContents.getURL();
    if (current === '' || !current.startsWith(origin + '/') && current !== url) {
      const rootUrl = origin + '/';
      const target = url;
      view.webContents
        .loadURL(rootUrl)
        .then(() => {
          const seed = JSON.stringify({
            user: {
              language: settings.language,
              languageAuto: false,
              theme: 'light',
              blockRenderer: 'zelos'
            }
          });
          return view.webContents.executeJavaScript(
            `try { localStorage.setItem('mixly2.0', ${JSON.stringify(seed)}); } catch (e) {}`
          );
        })
        .then(() => view.webContents.loadURL(target))
        .catch((e) => console.error(`[views] ${page} initial load failed:`, e));
    }
  }

  private createView(page: PageId): WebContentsView {
    const view = new WebContentsView({
      webPreferences: {
        // Deliberately bare: no preload, no node. window.process stays
        // undefined so mixly's frontend keeps its web/web-socket behavior.
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    if (page === 'coding') {
      const insert = () =>
        view.webContents.insertCSS(HIDE_MIXLY_HOME_CSS).catch(() => {});
      view.webContents.on('did-finish-load', insert);
    }
    return view;
  }

  private detachInactive(page: PageId): void {
    const other = page === 'coding' ? this.training : this.coding;
    if (other) this.main.contentView.removeChildView(other);
  }

  /** Renderer reports the content-area rect in CSS px. On screen that maps
   * to window DIP via the shell's zoom factor (CSS px × zoom = DIP). */
  setContentBounds(rect: Rect): void {
    let f = 1;
    try {
      f = this.main.webContents.getZoomFactor() || 1;
    } catch {
      /* window gone */
    }
    this.bounds = {
      x: rect.x * f,
      y: rect.y * f,
      width: rect.width * f,
      height: rect.height * f
    };
    const active = this.active === 'coding' ? this.coding : this.training;
    if (active) this.applyBounds(active);
  }

  /** Zoom the shell and both subpage views together (single canvas feel). */
  setZoomFactorAll(factor: number): void {
    const contents = [this.main.webContents, this.coding?.webContents, this.training?.webContents];
    for (const wc of contents) {
      try {
        wc?.setZoomFactor(factor);
      } catch {
        /* view may be gone */
      }
    }
    // Ask the shell to re-report its content rect (CSS px change with zoom).
    try {
      this.main.webContents.send('zoom:changed', factor);
    } catch {
      /* window gone */
    }
    const active = this.active === 'coding' ? this.coding : this.training;
    if (active) this.applyBounds(active);
  }

  private applyBounds(view: WebContentsView): void {
    const { x, y, width, height } = this.bounds;
    if (width <= 0 || height <= 0) return;
    view.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height)
    });
  }

  /** Reload the coding view (e.g. after its backend restarted). */
  reloadCoding(boardUrl: string): void {
    const view = this.coding;
    if (!view) return;
    view.webContents.loadURL(boardUrl).catch((e) =>
      console.error('[views] coding reload failed:', e)
    );
  }

  detachAll(): void {
    for (const v of [this.coding, this.training]) {
      if (v) this.main.contentView.removeChildView(v);
    }
    this.active = null;
  }

  destroyAll(): void {
    for (const v of [this.coding, this.training]) {
      if (v) this.main.contentView.removeChildView(v);
    }
    this.coding = null;
    this.training = null;
    this.active = null;
  }
}
