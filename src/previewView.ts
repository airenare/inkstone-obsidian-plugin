import { BLANK_LINK_SCRIPT } from "./blankLinks";
import { describeNavTiming } from "./trace";
import {
  debounce,
  FileView,
  ItemView,
  Menu,
  Notice,
  setIcon,
  TFile,
  WorkspaceLeaf,
} from "obsidian";
import { CREATE_COMMANDS } from "./createCommands";
import type { CreateType } from "./createNoteLogic";
import { GitPanel } from "./gitPanel";
import { obsidianFetcher } from "./obsidianFetcher";
import {
  decideAfterSave,
  decideEditorTarget,
  decidePreviewTarget,
  displayUrl,
  externalOpenAllowed,
  firstRunPanel,
  type FirstRun,
  siteRelativePath,
  unpublishedPanel,
  vaultPathForSiteFile,
} from "./previewLogic";
import type { ServerStatus } from "./server";
import { fetchSourceMap, normalizeUrl, type SourceMap } from "./sourceMap";
import type InkStonePlugin from "./main";

export const VIEW_TYPE_PREVIEW = "inkstone-preview";

/** The parts of Electron's <webview> element this view uses. */
interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>;
  executeJavaScript(code: string): Promise<unknown>;
  reload(): void;
  stop(): void;
  getURL(): string;
  canGoBack(): boolean;
  goBack(): void;
  canGoForward(): boolean;
  goForward(): void;
}

interface NavEvent extends Event {
  url: string;
  isMainFrame?: boolean;
  httpResponseCode?: number;
  httpStatusText?: string;
}

interface FailEvent extends Event {
  errorCode: number;
  errorDescription: string;
  validatedURL: string;
  isMainFrame: boolean;
}

interface PanelAction {
  label: string;
  onClick: () => void;
}

interface PanelSpec {
  title: string;
  body?: string;
  detail?: string;
  error?: boolean;
  actions?: PanelAction[];
}

const ERR_ABORTED = -3;
const STDERR_LINES = 60;
const SITE_SCAN_DEBOUNCE_MS = 500;

/** The "Create ..." buttons on the empty pane of a site with a homepage. */
const CREATE_BUTTONS = CREATE_COMMANDS.filter((c) => c.emptyPane);

function newPartition(): string {
  // Not "persist:", so cookies live in memory only and die with the view.
  const rand = Math.random().toString(36).slice(2, 10);
  return `inkstone-${Date.now().toString(36)}-${rand}`;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

export class InkStonePreviewView extends ItemView {
  private plugin: InkStonePlugin;
  private baseUrl: string | null = null;
  private map: SourceMap | null = null;
  private mapSeq = 0;
  private connecting: Promise<void> | null = null;

  private webview: WebviewElement | null = null;
  private webviewReady = false;
  private partition = newPartition();
  /** Last URL loaded or being loaded in the webview (may carry the token). */
  private currentUrl: string | null = null;
  /** The token-unlocked session survives until partition or server change. */
  private sessionUnlocked = false;
  private pendingTokenLoad = false;
  private lastHttpCode = 0;
  /** A "not published / not in the site folder" panel covers the webview. */
  private targetPanel = false;
  /** Counts real webview loads, so a reload never cancels a fresh one. */
  private navCount = 0;
  /** The server went down since the page loaded; reload once it is back. */
  private needsReload = false;
  /** A back/forward click is loading; sync the editor when it lands. */
  private historyNavPending = false;
  private historyBackBtn!: HTMLButtonElement;
  private historyForwardBtn!: HTMLButtonElement;

  private activeFile: TFile | null = null;
  private missRefreshedFor: string | null = null;
  private lastEditorLeaf: WorkspaceLeaf | null = null;
  /** First-run state as of the last evaluate; null before the first. */
  private firstRun: FirstRun | null = null;

  private dotEl!: HTMLElement;
  private urlEl!: HTMLInputElement;
  private privateBadgeEl!: HTMLElement;
  private ownerInput!: HTMLInputElement;
  private restartBtn!: HTMLButtonElement;
  private stageEl!: HTMLElement;
  private panelEl!: HTMLElement;
  private gitPanel: GitPanel | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: InkStonePlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_PREVIEW;
  }

  getDisplayText(): string {
    return "Site preview";
  }

  getIcon(): string {
    return "globe";
  }

  async onOpen(): Promise<void> {
    this.buildUi();
    this.addAction("file-plus", "Create note", (evt) =>
      this.showCreateMenu(evt),
    );
    this.rememberEditorLeaf(this.app.workspace.getMostRecentLeaf());
    this.activeFile = this.app.workspace.getActiveFile();

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (!leaf || leaf === this.leaf) return;
        this.rememberEditorLeaf(leaf);
        this.syncToActiveFile();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => this.syncToActiveFile()),
    );
    // A homepage created or removed changes the first-run state; the
    // metadata cache (not the server) is what it is computed from.
    const rescan = debounce(
      () => this.onSiteNotesChanged(),
      SITE_SCAN_DEBOUNCE_MS,
      true,
    );
    const { metadataCache, vault } = this.app;
    this.registerEvent(metadataCache.on("changed", rescan));
    this.registerEvent(metadataCache.on("deleted", rescan));
    this.registerEvent(metadataCache.on("resolved", rescan));
    this.registerEvent(vault.on("rename", rescan));
    // Never run a pending rescan after the view closes.
    this.register(() => rescan.cancel());

    this.onServerStatus(this.plugin.server.status);
    void this.connect();
  }

  async onClose(): Promise<void> {
    this.gitPanel?.dispose();
    this.gitPanel = null;
    this.webview?.remove();
    this.webview = null;
  }

  // ---- public API (used by main.ts and the auto-reload task) ----

  /** Called by the plugin for every server status change. */
  onServerStatus(status: ServerStatus): void {
    if (!this.dotEl) return; // not opened yet; onOpen reads the status
    this.updateDot(status);
    if (status === "starting" || status === "crashed") {
      if (this.webview) this.needsReload = true;
    }
    if (status === "starting") {
      this.sessionUnlocked = false;
      this.pendingTokenLoad = false;
      this.showPanel({ title: "Starting InkStone..." });
    } else if (status === "running") {
      void this.connect();
    } else if (status === "crashed") {
      this.baseUrl = null;
      this.showServerError(
        this.plugin.lastStartError
          ? "InkStone failed to start."
          : "The InkStone server stopped unexpectedly.",
      );
    } else if (status === "stopped") {
      this.baseUrl = null;
      this.showPanel({
        title: "InkStone server is stopped.",
        actions: [{ label: "Start server", onClick: () => void this.connect() }],
      });
    }
  }

  /**
   * Fetch the source map for the current server. Null when there is no
   * server, the request failed (the error panel is shown), or a newer
   * fetch superseded this one.
   */
  private async fetchMap(): Promise<SourceMap | null> {
    const base = this.baseUrl;
    if (!base) return null;
    const seq = ++this.mapSeq;
    let map: SourceMap;
    try {
      map = await fetchSourceMap(base, obsidianFetcher);
    } catch (e) {
      if (seq !== this.mapSeq) return null;
      this.showPanel({
        title: "Couldn't load the InkStone source map.",
        body: e instanceof Error ? e.message : String(e),
        error: true,
        actions: [{ label: "Retry", onClick: () => void this.refreshMap() }],
      });
      return null;
    }
    if (seq !== this.mapSeq || base !== this.baseUrl) return null;
    return map;
  }

  /** Refetch the source map and re-evaluate the current target. */
  async refreshMap(): Promise<void> {
    const map = await this.fetchMap();
    if (!map) return;
    this.map = map;
    this.evaluate();
  }

  /**
   * Auto-reload after a save: refetch the map, then reload the shown page
   * in place. Retargets (via the active note) only when the shown page was
   * renamed, deleted or unpublished. Does nothing when the fetch failed or
   * was superseded, so no reload lands on an error panel or a stale map.
   */
  async refreshAndReload(): Promise<void> {
    this.plugin.trace.mark("auto-reload: refreshing the source map");
    const map = await this.fetchMap();
    if (!map) return;
    const before = this.map;
    this.map = map;
    const action = decideAfterSave({
      shownUrl: this.currentUrl,
      before,
      after: map,
      panelVisible: this.targetPanel,
    });
    if (action === "retarget") this.evaluate();
    else this.reload();
  }

  /** Settings validation failed: show its problem instead of a page. */
  showEnvProblem(problem: string): void {
    this.showPanel({
      title: "InkStone isn't set up yet.",
      body: problem,
      error: true,
      actions: [
        { label: "Open settings", onClick: () => this.plugin.openSettings() },
        { label: "Retry", onClick: () => void this.connect() },
      ],
    });
  }

  /** Vault files in the site folder changed; update the git panel. */
  refreshGit(): Promise<void> {
    return this.gitPanel?.refreshIfOpen() ?? Promise.resolve();
  }

  /** Reload the page currently shown in the webview. */
  reload(): void {
    if (!this.webview || !this.webviewReady || !this.currentUrl) return;
    this.plugin.trace.mark("reload() of the shown page");
    this.webview.reload();
  }

  // ---- server connection ----

  private connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    const p = this.doConnect().finally(() => {
      if (this.connecting === p) this.connecting = null;
    });
    this.connecting = p;
    return p;
  }

  private async doConnect(): Promise<void> {
    if (!this.plugin.isConfigured()) {
      this.firstRun = "setup";
      this.showFirstRun("setup");
      return;
    }
    const res = await this.plugin.startServer();
    if (!res.ok) {
      // Start failures reach the view through the "crashed" status; a
      // cancelled start (restart raced it) needs no panel at all.
      if (res.kind === "env") this.showEnvProblem(res.message);
      return;
    }
    if (this.baseUrl !== res.baseUrl) {
      this.baseUrl = res.baseUrl;
      this.map = null;
    }
    const before = this.navCount;
    await this.refreshMap();
    // Restarted server, same URL: the old page is stale, so load it again.
    if (this.needsReload) {
      this.needsReload = false;
      if (this.navCount === before) this.reload();
    }
  }

  // ---- editor -> preview ----

  private syncToActiveFile(): void {
    const file = this.app.workspace.getActiveFile();
    if (!file || file === this.activeFile) return;
    this.activeFile = file;
    this.evaluate();
  }

  private siteFolder(): string | null {
    return this.plugin.siteFolderPath();
  }

  private vaultBase(): string | null {
    return this.plugin.vaultBasePath();
  }

  /** Decide what to show for the active note and show it. */
  private evaluate(): void {
    const file = this.activeFile;
    const base = this.baseUrl;
    const map = this.map;
    if (!base || !map) return;
    const firstRun = this.plugin.firstRunState();
    this.firstRun = firstRun;
    // No homepage yet: offer one wherever there is no page to show.
    const noHomepage = firstRun === "create-homepage";
    if (!file) {
      if (noHomepage) this.showFirstRun("create-homepage");
      else if (!this.currentUrl) this.showEmptyPanel();
      return;
    }
    const vaultBase = this.vaultBase();
    const site = this.siteFolder();
    const rel =
      vaultBase && site ? siteRelativePath(vaultBase, file.path, site) : null;
    if (rel === null) {
      this.setPrivateBadge(false);
      this.targetPanel = true;
      if (noHomepage) {
        this.showFirstRun("create-homepage");
        return;
      }
      this.showPanel({
        title: "Not in the site folder",
        body: `"${file.name}" isn't part of the InkStone site.`,
      });
      return;
    }
    const entry = map.urlForFile(rel);
    if (!entry && this.missRefreshedFor !== rel) {
      // Maybe a brand-new note: refetch once before calling it unpublished.
      this.missRefreshedFor = rel;
      void this.refreshMap();
      return;
    }
    if (entry) this.missRefreshedFor = null;
    const owner = this.plugin.server.ownerUnlock;
    const token =
      owner && !this.sessionUnlocked ? this.plugin.server.token : "";
    const target = decidePreviewTarget(entry, owner, token);
    if (target.kind !== "url") {
      this.setPrivateBadge(false);
      this.targetPanel = true;
      if (noHomepage) this.showFirstRun("create-homepage");
      else this.showPanel(unpublishedPanel(file.name, file.extension));
      return;
    }
    this.setPrivateBadge(!!entry?.private);
    this.navigate(base + target.url);
  }

  /** Notes changed: re-evaluate when the first-run state moved. */
  private onSiteNotesChanged(): void {
    if (this.firstRun === null || this.firstRun === "setup") return;
    if (this.plugin.firstRunState() !== this.firstRun) this.evaluate();
  }

  private createDialog(type: CreateType, secondary?: boolean): void {
    this.plugin.openCreateDialog(type, {
      secondary,
      leaf: this.lastEditorLeaf,
    });
  }

  /** The header's "Create note" menu: every create action. */
  private showCreateMenu(evt: MouseEvent): void {
    const menu = new Menu();
    for (const c of CREATE_COMMANDS) {
      menu.addItem((item) =>
        item
          .setTitle(c.name)
          .onClick(() => this.createDialog(c.type, c.secondary)),
      );
    }
    menu.showAtMouseEvent(evt);
  }

  private showFirstRun(kind: "setup" | "create-homepage"): void {
    const text = firstRunPanel(kind);
    const actions: PanelAction[] =
      kind === "setup"
        ? [
            {
              label: "Open settings",
              onClick: () => this.plugin.openSettings(),
            },
            { label: "Retry", onClick: () => void this.connect() },
          ]
        : [
            {
              label: "Create homepage",
              onClick: () => this.createDialog("homepage"),
            },
          ];
    this.showPanel({ ...text, actions });
  }

  /** No note open: say so, plus "Create ..." buttons when possible. */
  private showEmptyPanel(): void {
    const canCreate = this.plugin.siteRel() !== null;
    this.showPanel({
      title: "Open a note in the site folder to preview it.",
      actions: canCreate
        ? CREATE_BUTTONS.map((b) => ({
            label: b.name,
            onClick: () => this.createDialog(b.type, b.secondary),
          }))
        : undefined,
    });
  }

  private sameTarget(a: string | null, b: string | null): boolean {
    if (!a || !b) return false;
    return originOf(a) === originOf(b) && normalizeUrl(a) === normalizeUrl(b);
  }

  private navigate(url: string, force = false): void {
    if (!force && this.sameTarget(url, this.currentUrl) && this.webview) {
      if (this.lastHttpCode < 400) this.hidePanel();
      return;
    }
    this.navCount++;
    this.plugin.trace.mark(`navigate() loads ${displayUrl(url)}`);
    this.currentUrl = url;
    this.pendingTokenLoad = /[?&]token=/.test(url);
    this.urlEl.value = displayUrl(url);
    this.hidePanel();
    if (!this.webview) {
      this.createWebview(url);
    } else if (this.webviewReady) {
      // Rejects when a newer navigation supersedes this one; harmless.
      this.webview.loadURL(url).catch(() => {});
    } else {
      this.webview.setAttribute("src", url);
    }
  }

  // ---- webview ----

  private createWebview(url: string): void {
    this.webview?.remove();
    this.webviewReady = false;
    // "webview" is Electron-only and missing from lib.dom typings.
    const wv = createEl("webview" as "div") as unknown as WebviewElement;
    wv.addClass("inkstone-webview");
    wv.setAttribute("partition", this.partition);
    wv.setAttribute("src", url);
    for (const name of [
      "did-start-loading",
      "did-start-navigation",
      "did-navigate",
      "dom-ready",
      "did-finish-load",
      "did-stop-loading",
    ]) {
      wv.addEventListener(name, () => {
        if (this.webview === wv) this.plugin.trace.mark(`page: ${name}`);
      });
    }
    wv.addEventListener("did-finish-load", () => {
      if (this.webview !== wv) return;
      // When the page itself says it first painted, relative to its start.
      void (async () => {
        try {
          const raw = await wv.executeJavaScript(
            "(function () { var n = performance.getEntriesByType('navigation')[0] || {}; var f = performance.getEntriesByType('paint').find(function (p) { return p.name === 'first-contentful-paint'; }); return JSON.stringify({startTime: n.startTime, redirectEnd: n.redirectEnd, fetchStart: n.fetchStart, domainLookupStart: n.domainLookupStart, domainLookupEnd: n.domainLookupEnd, connectStart: n.connectStart, connectEnd: n.connectEnd, requestStart: n.requestStart, responseStart: n.responseStart, responseEnd: n.responseEnd, domContentLoadedEventEnd: n.domContentLoadedEventEnd, loadEventEnd: n.loadEventEnd, fcp: f && f.startTime}); })()",
          );
          this.plugin.trace.mark(`page timing: ${describeNavTiming(String(raw))}`);
        } catch {
          // page already gone
        }
      })();
    });
    wv.addEventListener("dom-ready", () => {
      if (this.webview !== wv) return;
      this.webviewReady = true;
      this.syncHistoryButtons();
      // target="_blank" links and window.open() need help in a webview.
      wv.executeJavaScript(BLANK_LINK_SCRIPT).catch(() => undefined);
    });
    wv.addEventListener("will-navigate", (e) => {
      if (this.webview === wv) this.onWillNavigate((e as NavEvent).url);
    });
    wv.addEventListener("did-navigate", (e) => {
      const ev = e as NavEvent;
      if (this.webview === wv) {
        this.onDidNavigate(ev.url, ev.httpResponseCode ?? 0, ev.httpStatusText ?? "");
      }
    });
    wv.addEventListener("did-navigate-in-page", (e) => {
      const ev = e as NavEvent;
      if (this.webview !== wv || ev.isMainFrame === false) return;
      const prev = this.currentUrl;
      this.currentUrl = ev.url;
      this.urlEl.value = displayUrl(ev.url);
      this.historyNavPending = false;
      this.syncHistoryButtons();
      if (!this.sameTarget(prev, ev.url)) this.openInEditor(ev.url);
    });
    wv.addEventListener("did-fail-load", (e) => {
      const ev = e as FailEvent;
      if (this.webview !== wv || !ev.isMainFrame) return;
      if (ev.errorCode === ERR_ABORTED) return;
      this.showServerError(
        `Couldn't load ${displayUrl(ev.validatedURL)}: ${ev.errorDescription}`,
        true,
      );
    });
    this.webview = wv;
    this.stageEl.prepend(wv);
  }

  /** User clicked a link (or the page set location): sync the editor. */
  private onWillNavigate(url: string): void {
    this.plugin.trace.mark(`click -> ${displayUrl(url)}`, true);
    if (this.baseUrl && originOf(url) !== originOf(this.baseUrl)) {
      // External link: keep the preview on the site. Only web and mail
      // links go to the system browser; other schemes are dropped.
      this.webview?.stop();
      if (externalOpenAllowed(url)) window.open(url);
      return;
    }
    this.currentUrl = url;
    this.urlEl.value = displayUrl(url);
    this.openInEditor(url);
  }

  private onDidNavigate(url: string, code: number, statusText: string): void {
    this.lastHttpCode = code;
    this.syncHistoryButtons();
    if (this.baseUrl && originOf(url) !== originOf(this.baseUrl)) {
      if (this.webview?.canGoBack()) this.webview.goBack();
      return;
    }
    this.currentUrl = url;
    this.urlEl.value = displayUrl(url);
    if (this.historyNavPending) {
      // Back/forward fires no will-navigate; keep the editor in step.
      this.historyNavPending = false;
      this.openInEditor(url);
    }
    const entry = this.map?.fileForUrl(url);
    this.setPrivateBadge(!!entry?.private);

    if (this.pendingTokenLoad) {
      this.pendingTokenLoad = false;
      if (code === 200) this.sessionUnlocked = true;
    } else if (
      code === 200 &&
      entry?.private &&
      this.plugin.server.ownerUnlock &&
      !this.sessionUnlocked
    ) {
      // Owner view reached a private note before the session was unlocked
      // (e.g. via a link right after a server restart): unlock it now.
      const t = decidePreviewTarget(entry, true, this.plugin.server.token);
      if (t.kind === "url" && this.baseUrl) {
        this.navigate(this.baseUrl + t.url, true);
        return;
      }
    }

    if (code >= 400 || (code > 0 && code < 200)) {
      this.showServerError(
        `The page returned HTTP ${code}${statusText ? ` ${statusText}` : ""}.`,
        true,
      );
    } else {
      this.hidePanel();
    }
  }

  // ---- preview -> editor ----

  private rememberEditorLeaf(leaf: WorkspaceLeaf | null): void {
    if (leaf && leaf !== this.leaf && leaf.view instanceof FileView) {
      this.lastEditorLeaf = leaf;
    }
  }

  private isAttached(leaf: WorkspaceLeaf): boolean {
    let found = false;
    this.app.workspace.iterateAllLeaves((l) => {
      if (l === leaf) found = true;
    });
    return found;
  }

  private editorLeaf(): WorkspaceLeaf {
    const last = this.lastEditorLeaf;
    if (last && this.isAttached(last)) return last;
    let found: WorkspaceLeaf | null = null;
    this.app.workspace.iterateRootLeaves((l) => {
      if (!found && l !== this.leaf && l.view instanceof FileView) found = l;
    });
    const leaf =
      found ?? this.app.workspace.createLeafBySplit(this.leaf, "vertical", true);
    this.lastEditorLeaf = leaf;
    return leaf;
  }

  private openInEditor(url: string): void {
    const map = this.map;
    if (!map) return;
    const target = decideEditorTarget(url, map);
    if (target.kind !== "open") return;
    const vaultBase = this.vaultBase();
    const site = this.siteFolder();
    const vaultPath =
      vaultBase && site
        ? vaultPathForSiteFile(vaultBase, site, target.file)
        : null;
    const file =
      vaultPath === null
        ? null
        : this.app.vault.getAbstractFileByPath(vaultPath) ??
          this.app.vault.getAbstractFileByPath(vaultPath.normalize("NFD"));
    if (!(file instanceof TFile)) {
      new Notice(`InkStone: "${target.file}" isn't in this vault, so it can't be opened here.`);
      return;
    }
    const leaf = this.editorLeaf();
    const view = leaf.view;
    if (view instanceof FileView && view.file === file) return;
    // The preview already shows this page; don't bounce it back.
    this.activeFile = file;
    this.plugin.trace.mark("editor: opening note");
    void (async () => {
      await leaf.openFile(file, { active: false });
      this.plugin.trace.mark("editor: note opened");
    })();
  }

  // ---- owner view ----

  private setOwnerView(on: boolean): void {
    this.plugin.server.setOwnerUnlock(on);
    this.sessionUnlocked = false;
    if (!on) {
      // Fresh in-memory partition = no unlock cookie = visitor view.
      this.partition = newPartition();
      this.webview?.remove();
      this.webview = null;
    }
    const target = this.currentPageTarget();
    if (target) {
      this.navigate(target, true);
    } else {
      this.currentUrl = null;
      this.evaluate();
    }
  }

  /** The page the webview is on, re-decided for the current owner state. */
  private currentPageTarget(): string | null {
    const base = this.baseUrl;
    const cur = this.currentUrl;
    if (!base || !cur || originOf(cur) !== originOf(base)) return null;
    const entry = this.map?.fileForUrl(cur);
    if (entry) {
      const owner = this.plugin.server.ownerUnlock;
      const t = decidePreviewTarget(entry, owner, owner ? this.plugin.server.token : "");
      if (t.kind === "url") return base + t.url;
    }
    try {
      const u = new URL(cur);
      u.searchParams.delete("token");
      return u.toString();
    } catch {
      return null;
    }
  }

  // ---- UI ----

  private buildUi(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("inkstone-preview");

    const bar = root.createDiv({ cls: "inkstone-toolbar" });
    this.historyBackBtn = this.makeHistoryButton(bar, "arrow-left", "Back", () =>
      this.webview?.goBack(),
    );
    this.historyForwardBtn = this.makeHistoryButton(bar, "arrow-right", "Forward", () =>
      this.webview?.goForward(),
    );
    this.dotEl = bar.createSpan({ cls: "inkstone-dot" });
    this.urlEl = bar.createEl("input", {
      cls: "inkstone-url",
      attr: { type: "text", readonly: "", "aria-label": "Current URL" },
    });
    this.privateBadgeEl = bar.createSpan({
      cls: "inkstone-badge",
      text: "Private",
      attr: { title: "Not published: visitors see the Private Note placeholder" },
    });
    this.privateBadgeEl.hide();

    const owner = bar.createEl("label", {
      cls: "inkstone-owner",
      attr: { title: "Show private notes as the owner sees them" },
    });
    this.ownerInput = owner.createEl("input", { attr: { type: "checkbox" } });
    this.ownerInput.checked = this.plugin.server.ownerUnlock;
    owner.appendText("Owner view");
    this.ownerInput.addEventListener("change", () =>
      this.setOwnerView(this.ownerInput.checked),
    );

    this.restartBtn = bar.createEl("button", {
      cls: "inkstone-restart",
      text: "Restart",
      attr: { title: "Restart the server to pick up changes it doesn't reload" },
    });
    this.restartBtn.addEventListener("click", () =>
      void this.plugin.restartServer(),
    );
    const stopBtn = bar.createEl("button", {
      cls: "inkstone-stop",
      text: "Stop",
      attr: {
        title: "Stop the server and close this pane. Opening the preview starts it again",
      },
    });
    stopBtn.addEventListener("click", () =>
      void this.plugin.stopServerAndClose(),
    );

    this.gitPanel = new GitPanel(root, {
      getService: () => this.plugin.gitService(),
      // Files changed on disk: refetch the map and reload in place. The
      // vault events fire too; the scheduler collapses them.
      onPulled: () => this.refreshAndReload(),
    });

    this.stageEl = root.createDiv({ cls: "inkstone-stage" });
    this.panelEl = this.stageEl.createDiv({ cls: "inkstone-panel" });
    this.panelEl.hide();
  }

  private makeHistoryButton(
    bar: HTMLElement,
    icon: string,
    label: string,
    go: () => void,
  ): HTMLButtonElement {
    const btn = bar.createEl("button", {
      cls: "inkstone-nav clickable-icon",
      attr: { "aria-label": label, title: label },
    });
    setIcon(btn, icon);
    btn.disabled = true;
    btn.addEventListener("click", () => {
      this.historyNavPending = true;
      go();
    });
    return btn;
  }

  /** Enable Back/Forward only when the webview has history that way. */
  private syncHistoryButtons(): void {
    const wv = this.webview;
    const ready = !!wv && this.webviewReady;
    this.historyBackBtn.disabled = !ready || !wv.canGoBack();
    this.historyForwardBtn.disabled = !ready || !wv.canGoForward();
  }

  private updateDot(status: ServerStatus): void {
    this.dotEl.className = `inkstone-dot is-${status}`;
    this.dotEl.setAttribute("aria-label", `Server ${status}`);
    this.dotEl.setAttribute("title", `Server ${status}`);
  }

  private setPrivateBadge(on: boolean): void {
    this.privateBadgeEl.toggle(on);
  }

  private showServerError(message: string, pageCanShow = false): void {
    const actions: PanelAction[] = [
      { label: "Restart server", onClick: () => void this.plugin.restartServer() },
    ];
    if (pageCanShow && this.webview) {
      actions.push({ label: "Show page", onClick: () => this.hidePanel() });
    }
    // stderr also carries werkzeug's request log; the tail is what matters.
    const stderr = this.plugin.server.lastStderr
      .trim()
      .split("\n")
      .slice(-STDERR_LINES)
      .join("\n");
    const startErr = this.plugin.lastStartError;
    this.showPanel({
      title: message,
      body: startErr && startErr !== message ? startErr : undefined,
      detail: stderr || undefined,
      error: true,
      actions,
    });
  }

  private showPanel(spec: PanelSpec): void {
    const p = this.panelEl;
    p.empty();
    p.toggleClass("is-error", !!spec.error);
    p.createEl("h3", { text: spec.title });
    if (spec.body) p.createEl("p", { text: spec.body });
    const pre = spec.detail
      ? p.createEl("pre", { cls: "inkstone-stderr", text: spec.detail })
      : null;
    if (spec.actions?.length) {
      const row = p.createDiv({ cls: "inkstone-actions" });
      for (const a of spec.actions) {
        const b = row.createEl("button", { text: a.label });
        b.addEventListener("click", a.onClick);
      }
    }
    p.show();
    this.stageEl.addClass("has-panel");
    if (pre) pre.scrollTop = pre.scrollHeight;
  }

  private hidePanel(): void {
    this.targetPanel = false;
    this.panelEl.hide();
    this.stageEl.removeClass("has-panel");
  }
}
