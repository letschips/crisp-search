import {
  CachedMetadata,
  Command,
  EventRef,
  Hotkey,
  Notice,
  Plugin,
  TAbstractFile,
  TFile,
  addIcon,
  getAllTags,
  parseFrontMatterAliases,
} from "obsidian";
import { preserveUnreadableData, verifyDataWrite } from "./data-safety";
import { SearchDoc, SearchEngine } from "./engine";
import { CRISP_SEARCH_ICON, CRISP_SEARCH_ICON_SVG, PANEL_MENU_ICON, PANEL_MENU_ICON_SVG, SCOPE_ORB_ICON, SCOPE_ORB_ICON_SVG } from "./icon";
import { discoverVaultCrispLicenses, verifyLicenseCode } from "./license";
import { ActivationOutcome, LicenseController, LicenseResult } from "./license-controller";
import { searchEntitled } from "./entitlement";
import { t } from "./i18n";
import { LauncherModal } from "./modal";
import { ProviderRegistry, SEARCH_PROVIDER_API_VERSION, SearchProvider } from "./providers";
import { CrispSearchSettingTab } from "./settings-tab";
import { SortOrder, isSortOrder } from "./sort";
import { UsageStore, bodyOrder, indexedDbBackend, memoryBackend, openUsageDatabase } from "./usage";

const PLUGIN_ID = "crisp-search";

export interface SearchSettings {
  licenseCode: string;
  recentCommands: string[];
  sortOrder: SortOrder;
  // Folder for notes created from the panel; empty follows Obsidian's own new-note location.
  newNoteFolder: string;
  // Kept out of the index on top of Obsidian's own excluded files.
  excludedFolders: string[];
  recentQueries: string[];
  learnUsage: boolean;
  // An empty panel shows only the field and a type button; typing opens the full panel.
  compactPanel: boolean;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// Trimmed, without surrounding slashes, each once; "" would exclude the whole vault.
function folderList(folders: string[]): string[] {
  const clean = folders.map((folder) => folder.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
  return [...new Set(clean)];
}

function normalizeSettings(raw: unknown): SearchSettings {
  const data = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    licenseCode: typeof data.licenseCode === "string" ? data.licenseCode : "",
    recentCommands: strings(data.recentCommands).slice(0, RECENT_COMMAND_LIMIT),
    sortOrder: isSortOrder(data.sortOrder) ? data.sortOrder : "recent",
    newNoteFolder: typeof data.newNoteFolder === "string" ? data.newNoteFolder : "",
    excludedFolders: folderList(strings(data.excludedFolders)),
    recentQueries: strings(data.recentQueries).filter(Boolean).slice(0, RECENT_QUERY_LIMIT),
    learnUsage: data.learnUsage !== false,
    compactPanel: data.compactPanel === true,
  };
}

const RECENT_COMMAND_LIMIT = 20;
const USAGE_WAIT_MS = 1000;
const RECENT_QUERY_LIMIT = 10;

// Obsidian has no public API to list, look up hotkeys for or run commands; every launcher uses these.
interface CommandHost {
  commands: { commands: Record<string, Command>; executeCommandById(id: string): boolean };
  hotkeyManager?: { getHotkeys(id: string): Hotkey[] | undefined; getDefaultHotkeys(id: string): Hotkey[] | undefined };
}

// Each indexing slice gives the main thread back after this long, so typing never stalls.
const SLICE_MS = 12;

// A message-channel task, not setTimeout: Chromium clamps timers in a background window to about one per
// second, which made a full index of a 3,800-file vault take over an hour while Obsidian was not in front.
function sliceBreak(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

// Module-level on purpose: a method could be replaced on the instance and feed the gate a fake result.
async function checkLicense(code: string, online: boolean): Promise<LicenseResult> {
  const result = await verifyLicenseCode(code, PLUGIN_ID, online ? undefined : { online: false });
  return { valid: result.valid, payload: result.payload, reason: result.reason };
}

export default class CrispSearchPlugin extends Plugin {
  usage: UsageStore | null = null;
  private usageDb: IDBDatabase | null = null;
  private usageLoaded: Promise<void> = Promise.resolve();
  readonly engine = new SearchEngine();
  indexed = 0;
  total = 0;
  ready = false;
  // Names, aliases, headings and tags of every file are in; bodies may still be on their way.
  namesReady = false;
  // Settles when the current pass has every name in, for callers that need to wait for it.
  namesIndexed: Promise<void> = Promise.resolve();
  // Files that are not in the index because their last read failed; cleared as soon as one indexes.
  private readonly failures = new Set<string>();
  private changeQueued = false;
  settings: SearchSettings = normalizeSettings(null);
  // data.json could not be read and could not be backed up: nothing is written this session.
  private dataWriteBlocked = false;
  private saveErrorShown = false;
  private indexStarted = false;
  private settingTab: CrispSearchSettingTab | null = null;
  private generation = 0;
  // Bumped by every index write for a path; a read that finishes after a newer write is dropped.
  private readonly versions = new Map<string, number>();
  private saving: Promise<boolean> = Promise.resolve(true);
  private readonly licenseController = new LicenseController({
    verify: checkLicense,
    discover: () => discoverVaultCrispLicenses(this.app, PLUGIN_ID),
    getCode: () => this.settings.licenseCode,
    persistCode: (code) => {
      this.settings.licenseCode = code;
      return this.saveSettings();
    },
    onChange: () => this.onLicenseChange(),
  }, this);
  private progressListeners = new Set<() => void>();
  private unloaded = false;

  get recentCommands(): string[] {
    return this.settings.recentCommands;
  }

  get license(): LicenseResult {
    return this.licenseController.state;
  }

  /** Searching needs an activated licence; the index is only built once one is in place. */
  get licensed(): boolean {
    return searchEntitled(this) && this.licenseController.licensed;
  }

  get licenseUnsaved(): boolean {
    return this.licenseController.unsaved;
  }

  // Other plugins' results (Crisp Tempo's tasks, Crisp Pulse's memos); see src/providers.ts.
  readonly providers = new ProviderRegistry();

  get searchProviderApiVersion(): number {
    return SEARCH_PROVIDER_API_VERSION;
  }

  /**
   * Adds another plugin's items to the panel under their own tab. Returns the function that removes
   * them again; call it when the registering plugin unloads. Plugins that load before Crisp Search
   * (or outlive a reload of it) register again on the workspace event "crisp-search:ready".
   */
  registerSearchProvider(provider: SearchProvider): () => void {
    return this.providers.register(provider);
  }

  async onload(): Promise<void> {
    const raw: unknown = await this.loadData();
    await this.protectUnreadableData(raw);
    this.settings = normalizeSettings(raw);
    // Startup stays local: only the embedded-key signature check, the online check runs later.
    await this.licenseController.loadLocal();
    this.registerInterval(window.setInterval(() => this.licenseController.checkExpiry(), 60_000));

    addIcon(CRISP_SEARCH_ICON, CRISP_SEARCH_ICON_SVG);
    addIcon(PANEL_MENU_ICON, PANEL_MENU_ICON_SVG);
    addIcon(SCOPE_ORB_ICON, SCOPE_ORB_ICON_SVG);
    this.settingTab = new CrispSearchSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
    this.addCommand({ id: "open", name: t("打开搜索面板", "Open search panel"), callback: () => this.openLauncher() });
    this.addCommand({
      id: "rebuild-index",
      name: t("重建搜索索引", "Rebuild search index"),
      callback: () => {
        if (searchEntitled(this)) void this.rebuildIndex();
        else new Notice(t("Crisp Search 需要激活后才能使用", "Crisp Search needs to be activated before use"));
      },
    });
    this.addRibbonIcon(CRISP_SEARCH_ICON, "Crisp Search", () => this.openLauncher());
    this.app.workspace.onLayoutReady(() => {
      // Obsidian queues this callback; the plugin may have been disabled or reloaded before it runs.
      if (this.unloaded) return;
      this.watchVault();
      this.usageLoaded = this.startUsage();
      this.startIndexIfLicensed();
      void this.licenseController.refreshInBackground().catch((error) => {
        console.debug("Crisp Search background license check failed", error);
      });
      // Providers that were waiting for Crisp Search (or lost their place when it reloaded) register now.
      this.app.workspace.trigger("crisp-search:ready");
    });
  }

  onunload(): void {
    this.unloaded = true;
    this.usageDb?.close();
    this.stopIndex();
    this.licenseController.dispose();
    this.progressListeners.clear();
  }

  // Never overwrite a data.json that could not be read and could not be backed up either,
  // and never write from an instance that has already been unloaded.
  async saveData(data: unknown): Promise<void> {
    if (this.dataWriteBlocked || this.unloaded) return;
    await super.saveData(data);
  }

  /**
   * Saves one after another and reads data.json back, because Obsidian's saveData() swallows write
   * errors. Resolves false (after one notice) when the write could not be confirmed.
   */
  saveSettings(): Promise<boolean> {
    const operation = this.saving.then(async () => {
      // Taken when the write starts, so it includes every change made while this save waited.
      const snapshot = JSON.parse(JSON.stringify(this.settings)) as SearchSettings;
      if (this.unloaded || this.dataWriteBlocked) return false;
      try {
        await this.saveData(snapshot);
        await verifyDataWrite(this.app.vault?.adapter, `${this.manifest?.dir}/data.json`, snapshot);
        this.saveErrorShown = false;
        return true;
      } catch (error) {
        console.debug("Crisp Search settings save failed", error);
        if (!this.saveErrorShown) {
          this.saveErrorShown = true;
          new Notice(t("Crisp Search：设置没有写入磁盘，重启后会丢失。下次修改时会再试。", "Crisp Search: settings were not written to disk and will be lost on restart. It will try again on the next change."));
        }
        return false;
      }
    });
    this.saving = operation.catch(() => false);
    return operation;
  }

  activate(code: string): Promise<ActivationOutcome> {
    return this.licenseController.activate(code);
  }

  retrySaveLicense(): Promise<boolean> {
    return this.licenseController.retrySave();
  }

  clearLicense(): Promise<boolean> {
    return this.licenseController.clear();
  }

  openSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  private onLicenseChange(): void {
    this.settingTab?.display();
    if (searchEntitled(this)) this.startIndexIfLicensed();
    else if (this.indexStarted) this.stopIndex();
    // An open panel switches between the activation prompt and search.
    this.emitProgress();
  }

  private startIndexIfLicensed(): void {
    if (this.indexStarted || !searchEntitled(this) || this.unloaded || !this.app.workspace.layoutReady) return;
    void this.rebuildIndex();
  }

  // Licence cleared, expired or revoked: the running pass stops and the index is dropped. Activating
  // again builds it anew.
  private stopIndex(): void {
    this.indexStarted = false;
    this.generation++;
    this.ready = false;
    this.namesReady = false;
    this.indexed = 0;
    this.total = 0;
    for (const path of this.engine.paths()) this.engine.remove(path);
    this.failures.clear();
    this.versions.clear();
  }

  // loadData() yields undefined when data.json exists but cannot be read; keep a copy before defaults take over.
  private async protectUnreadableData(raw: unknown): Promise<void> {
    if (raw !== undefined) return;
    const result = await preserveUnreadableData(this.app.vault?.adapter, `${this.manifest?.dir}/data.json`);
    if (result.state === "preserved") {
      const backupName = result.backupPath.split("/").pop();
      new Notice(
        t(
          `Crisp Search 的设置文件无法读取，已备份为 ${backupName} 并恢复默认设置。`,
          `Crisp Search: settings file could not be read. Backed up as ${backupName} and restored defaults.`,
        ),
        12000,
      );
    } else if (result.state === "failed") {
      this.dataWriteBlocked = true;
      console.error("Crisp Search could not back up unreadable data.json", result.error);
      new Notice(t("Crisp Search 的设置文件无法读取，也无法备份。为保护原文件，本次运行不会保存设置。", "Crisp Search: settings file could not be read or backed up. To protect the original file, settings won't be saved this session."), 0);
    }
  }

  openLauncher(): void {
    new LauncherModal(this.app, this).open();
  }

  listCommands(): Command[] {
    return Object.values((this.app as unknown as CommandHost).commands.commands);
  }

  hotkeysFor(id: string): Hotkey[] {
    const manager = (this.app as unknown as CommandHost).hotkeyManager;
    return manager?.getHotkeys(id) ?? manager?.getDefaultHotkeys(id) ?? [];
  }

  // True when the host found and ran the command; it does not report what the command achieved.
  executeCommand(id: string): boolean {
    return (this.app as unknown as CommandHost).commands.executeCommandById(id);
  }

  recordCommand(id: string): void {
    this.settings.recentCommands = [id, ...this.settings.recentCommands.filter((other) => other !== id)].slice(
      0,
      RECENT_COMMAND_LIMIT,
    );
    void this.saveSettings();
  }

  // Follows the store only once it has loaded, so nothing recorded earlier can be overwritten by the load.
  private async startUsage(): Promise<void> {
    let store = new UsageStore(memoryBackend);
    try {
      const appId = (this.app as unknown as { appId?: string }).appId ?? this.app.vault.getName();
      const db = await openUsageDatabase(`crisp-search/${appId}`);
      if (this.unloaded) {
        db.close();
        return;
      }
      this.usageDb = db;
      store = new UsageStore(indexedDbBackend(db));
      await store.load();
    } catch (error) {
      console.warn("Crisp Search: usage history lasts for this session only", error);
    }
    if (this.unloaded) return;
    this.usage = store;
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file && this.settings.learnUsage) store.recordVisit(file.path);
      }),
    );
  }

  // Usage only decides the order of the body pass, so a database that hangs must not hold the pass up.
  private async usageSettled(): Promise<void> {
    let timer = 0;
    await Promise.race([this.usageLoaded, new Promise((resolve) => (timer = window.setTimeout(resolve, USAGE_WAIT_MS)))]);
    window.clearTimeout(timer);
  }

  recordOpen(query: string, path: string): void {
    if (this.settings.learnUsage) this.usage?.recordOpen(query, path);
  }

  clearUsage(): Promise<void> {
    return this.usage?.clear() ?? Promise.resolve();
  }

  get recentQueries(): string[] {
    return this.settings.recentQueries;
  }

  recordQuery(query: string): void {
    const text = query.trim();
    if (!text) return;
    this.settings.recentQueries = [text, ...this.settings.recentQueries.filter((other) => other !== text)].slice(
      0,
      RECENT_QUERY_LIMIT,
    );
    void this.saveSettings();
  }

  forgetQuery(query: string): void {
    this.settings.recentQueries = this.settings.recentQueries.filter((other) => other !== query);
    void this.saveSettings();
  }

  clearQueries(): void {
    this.settings.recentQueries = [];
    void this.saveSettings();
  }

  // Newly excluded files leave the index at once; the re-index then adds files no longer excluded.
  async setExcludedFolders(folders: string[]): Promise<void> {
    const next = folderList(folders);
    if (next.join("\n") === this.settings.excludedFolders.join("\n")) return;
    this.settings.excludedFolders = next;
    void this.saveSettings();
    await this.applyExclusions();
  }

  private applyExclusions(): Promise<void> {
    if (!this.indexStarted) return Promise.resolve();
    for (const path of this.engine.paths()) if (this.isIgnored(path)) this.removePath(path);
    return this.rebuildIndex();
  }

  onProgress(listener: () => void): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  get failed(): string[] {
    return [...this.failures];
  }

  private emitProgress(): void {
    for (const listener of this.progressListeners) listener();
  }

  // Edits arrive in bursts (a save, a sync); listeners hear about each burst once.
  private notifyChange(): void {
    if (this.changeQueued) return;
    this.changeQueued = true;
    queueMicrotask(() => {
      this.changeQueued = false;
      if (this.unloaded) return;
      // Not mid-pass: a clean-up then would hold back every body still to be read until it ends.
      if (this.ready) this.engine.compact();
      this.emitProgress();
    });
  }

  isIgnored(path: string): boolean {
    if (this.settings.excludedFolders.some((folder) => path.startsWith(`${folder}/`))) return true;
    const cache = this.app.metadataCache as unknown as { isUserIgnored?: (path: string) => boolean };
    return cache.isUserIgnored?.(path) ?? false;
  }

  // Registered once the layout is ready, so the vault's start-up create events are not replayed here.
  // Until a licence starts the index, events are ignored: an unactivated copy indexes nothing.
  private watchVault(): void {
    // Obsidian's own excluded files changed (Settings → Files and links); it sends no file events for that.
    const vault = this.app.vault as unknown as { on(name: "config-changed", callback: (key: string) => void): EventRef };
    this.registerEvent(
      vault.on("config-changed", (key) => {
        if (key !== "userIgnoreFilters") return;
        (this.app.metadataCache as unknown as { updateUserIgnoreFilters?: () => void }).updateUserIgnoreFilters?.();
        void this.applyExclusions();
      }),
    );
    this.registerEvent(this.app.vault.on("create", (file) => this.indexStarted && this.onFileEvent(file)));
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.usage?.remove(file.path);
        if (this.indexStarted) this.removePath(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.usage?.rename(oldPath, file.path);
        if (!this.indexStarted) return;
        this.removePath(oldPath);
        this.onFileEvent(file);
      }),
    );
    // The event carries the file's current text, so it is applied at once and outdates pending reads.
    this.registerEvent(
      this.app.metadataCache.on("changed", (file, data, cache) => {
        if (!this.indexStarted) return;
        this.bump(file.path);
        if (this.isIgnored(file.path)) this.removePath(file.path);
        else this.upsert(file, data, cache);
        this.notifyChange();
      }),
    );
  }

  // The latest re-index, for callers that need to wait for it.
  indexing: Promise<void> = Promise.resolve();

  // Re-reads every file. Results stay searchable meanwhile; files gone from the vault are dropped at the end.
  rebuildIndex(): Promise<void> {
    this.indexing = this.runIndex();
    return this.indexing;
  }

  private async runIndex(): Promise<void> {
    // From the first pass on, vault events keep the index current.
    this.indexStarted = true;
    const generation = ++this.generation;
    const files = this.app.vault.getFiles().filter((file) => !this.isIgnored(file.path));
    this.ready = false;
    this.indexed = 0;
    this.total = files.length;
    this.namesReady = false;
    this.emitProgress();
    const started = performance.now();
    let sliceStart = started;
    const current = () => !this.unloaded && generation === this.generation;
    // First pass: names from Obsidian's metadata cache, no file reads, so a note can be found by name within
    // a second of startup. Files already indexed keep their full entry until their body is read again.
    let namesDone!: () => void;
    this.namesIndexed = new Promise((resolve) => (namesDone = resolve));
    try {
      for (const file of files) {
        if (!current()) return;
        if (!this.engine.has(file.path)) {
          this.upsert(file, "", file.extension === "md" ? this.app.metadataCache.getFileCache(file) : null);
        }
        if (performance.now() - sliceStart > SLICE_MS) {
          await sliceBreak();
          sliceStart = performance.now();
        }
      }
    } finally {
      namesDone();
    }
    if (!current()) return;
    this.namesReady = true;
    const namesMs = performance.now() - started;
    this.emitProgress();
    // Second pass: bodies, the ones most likely to be searched for first.
    await this.usageSettled();
    if (!current()) return;
    const usage = this.settings.learnUsage ? this.usage : null;
    const ordered = bodyOrder(files, (file) => ({
      note: file.extension === "md",
      activity: usage?.activity(file.path) ?? 0,
      mtime: file.stat?.mtime ?? 0,
    }));
    for (const file of ordered) {
      if (!current()) return;
      try {
        await this.indexFile(file, current);
      } catch (error) {
        // One unreadable file must not stop the rest of the vault from being indexed.
        console.warn(`Crisp Search: could not index ${file.path}`, error);
        this.engine.remove(file.path);
        this.failures.add(file.path);
      }
      if (!current()) return;
      this.indexed++;
      if (performance.now() - sliceStart > SLICE_MS) {
        this.emitProgress();
        await sliceBreak();
        sliceStart = performance.now();
      }
    }
    if (!current()) return;
    // Judge against the vault as it is now: files created during the pass are indexed by their own events.
    const kept = new Set(this.app.vault.getFiles().filter((file) => !this.isIgnored(file.path)).map((file) => file.path));
    for (const path of this.engine.paths()) if (!kept.has(path)) this.engine.remove(path);
    for (const path of this.failures) if (!kept.has(path)) this.failures.delete(path);
    this.ready = true;
    // The bodies pass replaced every names-only entry; clean up behind it now that the pass is over.
    this.engine.compact();
    console.debug(`Crisp Search: ${files.length} names in ${Math.round(namesMs)} ms, bodies in ${Math.round(performance.now() - started)} ms`);
    this.emitProgress();
  }

  private onFileEvent(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    const path = file.path;
    this.indexFile(file)
      .catch((error) => {
        console.warn(`Crisp Search: could not index ${path}`, error);
        this.failures.add(path);
      })
      .finally(() => this.notifyChange());
  }

  private bump(path: string): number {
    const version = (this.versions.get(path) ?? 0) + 1;
    this.versions.set(path, version);
    return version;
  }

  private removePath(path: string): void {
    this.bump(path);
    this.engine.remove(path);
    this.failures.delete(path);
    this.notifyChange();
  }

  // Throws only for a read failure that is still current; outdated reads are dropped silently.
  private async indexFile(file: TFile, current: () => boolean = () => true): Promise<void> {
    // The TFile is renamed in place, so the path is fixed now: after a rename this read belongs to no one.
    const path = file.path;
    const generation = this.generation;
    const version = this.bump(path);
    const fresh = () => !this.unloaded && generation === this.generation && current() &&
      file.path === path && this.versions.get(path) === version;
    if (this.isIgnored(file.path)) {
      this.engine.remove(file.path);
      return;
    }
    if (file.extension !== "md") {
      this.upsert(file, "", null);
      return;
    }
    let content: string;
    try {
      content = await this.app.vault.cachedRead(file);
    } catch (error) {
      if (fresh()) throw error;
      return;
    }
    // A newer pass or event has written this path, or the file was deleted while it was being read.
    if (!fresh() || this.app.vault.getAbstractFileByPath(path) !== file) return;
    // Exclusions can change while cachedRead is in flight.
    if (this.isIgnored(path)) {
      this.removePath(path);
      return;
    }
    this.upsert(file, content, this.app.metadataCache.getFileCache(file));
  }

  private upsert(file: TFile, content: string, cache: CachedMetadata | null): void {
    const doc: SearchDoc = {
      path: file.path,
      basename: file.basename,
      extension: file.extension,
      content,
      headings: (cache?.headings ?? []).map((h) => ({ text: h.heading, line: h.position.start.line })),
      tags: cache ? (getAllTags(cache) ?? []).map((tag) => tag.replace(/^#/, "")) : [],
      aliases: parseFrontMatterAliases(cache?.frontmatter ?? null) ?? [],
    };
    this.engine.upsert(doc);
    this.failures.delete(file.path);
  }
}
