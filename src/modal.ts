import { App, Command, Hotkey, Keymap, Menu, Modal, Notice, Platform, Scope, TFile, TFolder, normalizePath, setIcon } from "obsidian";
import { CommandIndex, CommandMatch, isCommandAvailable } from "./commands";
import { Excerpt, MAX_HITS, SearchResult, highlightRanges, highlightSegments } from "./engine";
import {
  FILTER_KINDS,
  Filter,
  FilterKind,
  SCOPES,
  Scope as SearchScope,
  filterLabel,
  isNote,
  matchesFilters,
  scopeAccepts,
  splitQuery,
  suggestValues,
} from "./filters";
import type CrispSearchPlugin from "./main";
import { PANEL_MENU_ICON, SCOPE_ORB_ICON } from "./icon";
import {
  PluginEntry,
  SettingPage,
  listPlugins,
  listSettingPages,
  openHotkeysFor,
  openSettingPage,
  pinnedCommandIds,
  setPluginEnabled,
} from "./host-entries";
import { newNoteName } from "./note-name";
import { ProviderIndex, ProviderMatch, ProviderScope, SearchProvider, loadEntries, mixedMatches, providerScope, scopeProvider } from "./providers";
import { SORT_ORDERS, SortOrder, resultOrder } from "./sort";
import { searchText } from "./search-text";
import { searchEntitled } from "./entitlement";
import { t } from "./i18n";

const RECENT_LIMIT = 8;
// Commands shown among note results; the ">" prefix lists all of them.
const MIXED_COMMAND_LIMIT = 4;
const COMMAND_PREFIX = /^[>》]/;
let instanceCount = 0;
const REFRESH_MS = 250;
// The type cards stay out this long after the pointer leaves, so crossing a gap does not close them.
const TRAY_CLOSE_MS = 160;
// Tab in the compact panel shows the cards this long, so the picked type is seen.
const TRAY_PEEK_MS = 1200;
const UNROLL_MS = 240;
// Each card leans a little, like prints fanned out of a box.
const CARD_TILTS = [-4, 3, -2, 4, -3, 2, -4, 3];

type OpenMode = "current" | "tab" | "split";

interface FileItem {
  type: "file";
  section: string;
  file: TFile;
  result?: SearchResult;
  // Set on rows of the in-note hit list: one matching line of the file.
  hit?: Excerpt;
}

interface CommandItem {
  type: "command";
  section: string;
  command: Command;
  match: CommandMatch;
}

// The query as a new note's name, offered below the results.
interface CreateItem {
  type: "create";
  section: "";
  name: string;
  // The user has seen the notes this one might duplicate.
  confirmed?: boolean;
}

// A search typed before; choosing it puts it back in the field.
interface QueryItem {
  type: "query";
  section: string;
  query: string;
}

// Below a cut list: how many matched in all, and the way to see the rest in Obsidian's own search.
interface MoreItem {
  type: "more";
  section: "";
  shown: number;
  total: number;
}

// A value for the filter being typed ("#读", "path:raw"); choosing it adds the filter.
interface SuggestItem {
  type: "suggest";
  section: string;
  kind: FilterKind;
  value: string;
}

// An installed plugin, core or community: open its settings, list its commands, switch it on or off.
interface PluginItem {
  type: "plugin";
  section: string;
  plugin: PluginEntry;
  match: CommandMatch;
}

// One of Obsidian's own settings pages.
interface SettingItem {
  type: "setting";
  section: string;
  page: SettingPage;
  match: CommandMatch;
}

// Something another plugin brought: a Tempo task, a Pulse memo. Choosing it hands the id back to that plugin.
interface ProviderItem {
  type: "provider";
  section: string;
  provider: SearchProvider;
  match: ProviderMatch;
}

type Item = FileItem | CommandItem | CreateItem | QueryItem | MoreItem | SuggestItem | PluginItem | SettingItem | ProviderItem;

// A file tab or a provider's own tab.
type PanelScope = SearchScope | ProviderScope;
// Provider results among notes and commands; their own tab shows more.
const MIXED_PROVIDER_LIMIT = 3;
const PROVIDER_LIMIT = 100;
// A provider that has not answered by then is left out of this panel.
const PROVIDER_TIMEOUT_MS = 2000;

// Plugins and settings pages among other results; the command list shows more.
const MIXED_HOST_LIMIT = 2;
const HOST_LIMIT = 6;

const FILTER_ICONS: Record<FilterKind, string> = { tag: "tag", path: "folder", ext: "file-type" };

function pluginKey(plugin: PluginEntry): string {
  return `${plugin.core ? "core" : "community"}:${plugin.id}`;
}

function filterToken(filter: Filter): string {
  return `${FILTER_KINDS.find((k) => k.kind === filter.kind)!.prefix}${filter.value}`;
}

// Recent searches shown under the recent notes in an empty panel.
const RECENT_QUERY_SHOWN = 3;

interface Action<T extends Item = Item> {
  label: string;
  icon: string;
  keys: string[];
  run: (item: T) => void;
  // Opens the right-click menu, so it is left out of that menu itself.
  more?: boolean;
}

const MOD = Platform.isMacOS ? "⌘" : "Ctrl";
const ALT = Platform.isMacOS ? "⌥" : "Alt";
const MODIFIER_KEYS: Record<string, string> = Platform.isMacOS
  ? { Mod: "⌘", Ctrl: "⌃", Meta: "⌘", Alt: "⌥", Shift: "⇧" }
  : { Mod: "Ctrl", Ctrl: "Ctrl", Meta: "Win", Alt: "Alt", Shift: "Shift" };
// One table for what the menu shows and what Enter does, so the two cannot drift apart.
const MODE_KEYS: Record<OpenMode, string[]> = { current: ["↵"], tab: [MOD, "↵"], split: [MOD, ALT, "↵"] };
const INSERT_KEYS = [ALT, "↵"];
const KEY_NAMES: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Enter: "↵", " ": "Space" };

function hotkeyKeys(hotkey: Hotkey): string[] {
  const key = KEY_NAMES[hotkey.key] ?? (hotkey.key.length === 1 ? hotkey.key.toUpperCase() : hotkey.key);
  return [...hotkey.modifiers.map((m) => MODIFIER_KEYS[m] ?? m), key];
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic"]);

function iconFor(file: TFile): string {
  if (file.extension === "md") return "file-text";
  if (file.extension === "canvas") return "layout-dashboard";
  if (file.extension === "base") return "table";
  if (file.extension === "pdf") return "file-type";
  if (IMAGE_EXTENSIONS.has(file.extension)) return "image";
  if (["mp3", "m4a", "wav", "ogg", "flac", "webm"].includes(file.extension)) return "audio-lines";
  if (["mp4", "mov", "mkv"].includes(file.extension)) return "film";
  return "file";
}

function renderHighlighted(el: HTMLElement, text: string, ranges: [number, number][]): void {
  for (const segment of highlightSegments(text, ranges)) {
    if (segment.mark) el.createEl("mark", { text: segment.text });
    else el.appendText(segment.text);
  }
}

function itemKey(item: Item): string {
  if (item.type === "command") return `command:${item.command.id}`;
  if (item.type === "create") return `create:${item.name}`;
  if (item.type === "query") return `query:${item.query}`;
  if (item.type === "more") return "more";
  if (item.type === "suggest") return `suggest:${item.kind}:${item.value}`;
  if (item.type === "plugin") return `plugin:${pluginKey(item.plugin)}`;
  if (item.type === "setting") return `setting:${item.page.id}`;
  if (item.type === "provider") return `provider:${item.provider.id}:${item.match.entry.id}`;
  return item.hit ? `hit:${item.file.path}:${item.hit.line}` : `file:${item.file.path}`;
}

function hitLabel(count: number): string {
  return count > MAX_HITS ? `${MAX_HITS}+` : String(count);
}

// A body result with more than one matching line can open its in-note hit list.
function hasMoreHits(item: Item | undefined): item is FileItem {
  return item?.type === "file" && !item.hit && (item.result?.hitCount ?? 0) > 1;
}

function renderKeys(el: HTMLElement, keys: string[]): void {
  for (const key of keys) el.createEl("kbd", { text: key });
}

export class LauncherModal extends Modal {
  private readonly plugin: CrispSearchPlugin;
  private input!: HTMLInputElement;
  private statusEl!: HTMLElement;
  private listEl!: HTMLElement;
  private actionsEl!: HTMLElement;
  private items: Item[] = [];
  private rows: HTMLElement[] = [];
  private selected = 0;
  private actionIndex = 0;
  private actionsOpen = false;
  private pointer = { x: -1, y: -1 };
  private stopProgress: (() => void) | null = null;
  private escapeScope: Scope | null = null;
  private idPrefix = "";
  private refreshPending = false;
  // True while an IME holds uncommitted text (raw pinyin) in the field.
  private composing = false;
  // Whether the panel currently shows the activation prompt instead of search.
  private lockedShown = false;
  // The body result whose hit list is showing, and where the list was when it opened.
  private drill: { item: FileItem; index: number; scrollTop: number } | null = null;
  private readonly fileActions: Action<FileItem>[];
  private readonly commandActions: Action<CommandItem>[];
  private readonly createActions: Action<CreateItem>[];
  private readonly queryActions: Action<QueryItem>[];
  private readonly moreActions: Action<MoreItem>[];
  private readonly suggestActions: Action<SuggestItem>[];
  private scopesEl!: HTMLElement;
  private chipsEl!: HTMLElement;
  // The tab picked for this panel, and the filters shown as chips before the field.
  private tab: PanelScope = "all";
  // Providers registered when the panel opened, and their entries once each has answered.
  private providerList: SearchProvider[] = [];
  private providerIndexes = new Map<string, ProviderIndex>();
  private providerVersion = 0;
  private closed = false;
  private filters: Filter[] = [];
  // Tag, folder and extension counts for suggestions, gathered once per panel.
  private filterValues: Partial<Record<FilterKind, Map<string, number>>> = {};
  // Set when the list is cut and Obsidian's search is off, so the count shows as plain text instead.
  private cutNotice = "";
  // What the shown results were searched with; see update().
  private lastSearch: string | null = null;
  private refreshTimer: number | null = null;
  // A sort picked in the panel lasts until it closes; the setting is the default.
  private sortOverride: SortOrder | null = null;
  private primaryLabel: HTMLElement | null = null;
  // One "⋯" button, moved into whichever row is selected.
  private moreButton: HTMLElement | null = null;
  private commands: Map<string, Command> | null = null;
  private commandIndex: CommandIndex | null = null;
  // Plugins and settings pages with their name matchers, read once per panel and again after a switch.
  // Compact mode: the circle beside the field, its type cards, and whether ↓ asked for the full panel.
  private orbEl: HTMLElement | null = null;
  private trayTimer: number | null = null;
  private trayPinned = false;
  private expanded = false;
  private compactShown = false;
  private hosts: { plugins: Map<string, PluginEntry>; pages: Map<string, SettingPage>; pluginIndex: CommandIndex; pageIndex: CommandIndex } | null =
    null;

  constructor(app: App, plugin: CrispSearchPlugin) {
    super(app);
    this.plugin = plugin;
    this.fileActions = [
      { label: t("打开", "Open"), icon: "file-input", keys: MODE_KEYS.current, run: (item) => void this.openFile(item, "current") },
      { label: t("在新标签页打开", "Open in new tab"), icon: "plus-square", keys: MODE_KEYS.tab, run: (item) => void this.openFile(item, "tab") },
      { label: t("在右侧打开", "Open to the right"), icon: "columns-2", keys: MODE_KEYS.split, run: (item) => void this.openFile(item, "split") },
      { label: t("插入链接", "Insert link"), icon: "link-2", keys: INSERT_KEYS, run: (item) => this.insertLink(item) },
      { label: t("复制链接", "Copy link"), icon: "link", keys: [], run: (item) => this.copyLink(item) },
    ];
    this.commandActions = [
      { label: t("运行", "Run"), icon: "play", keys: ["↵"], run: (item) => this.runCommand(item) },
      { label: t("设置快捷键", "Set hotkey"), icon: "keyboard", keys: [], run: (item) => this.setHotkey(item) },
      { label: t("复制命令 ID", "Copy command ID"), icon: "copy", keys: [], run: (item) => this.copyCommandId(item) },
    ];
    this.createActions = [
      { label: t("新建笔记", "New note"), icon: "file-plus", keys: MODE_KEYS.current, run: (item) => void this.createNote(item, "current") },
      { label: t("在新标签页新建", "Create in new tab"), icon: "plus-square", keys: MODE_KEYS.tab, run: (item) => void this.createNote(item, "tab") },
      { label: t("在右侧新建", "Create to the right"), icon: "columns-2", keys: MODE_KEYS.split, run: (item) => void this.createNote(item, "split") },
    ];
    this.suggestActions = [{ label: t("添加筛选", "Add filter"), icon: "list-filter", keys: ["↵"], run: (item) => this.applySuggestion(item) }];
    this.moreActions = [{ label: t("在 Obsidian 搜索中查看", "View in Obsidian search"), icon: "search", keys: ["↵"], run: () => this.openGlobalSearch() }];
    this.queryActions = [
      { label: t("搜索", "Search"), icon: "search", keys: ["↵"], run: (item) => this.searchAgain(item) },
      { label: t("从最近搜索中移除", "Remove from recent searches"), icon: "x", keys: [], run: (item) => this.forgetQuery(item) },
    ];
  }

  onOpen(): void {
    this.containerEl.addClass("crisp-search-container");
    this.modalEl.addClass("crisp-search-panel");
    this.modalEl.empty();

    const bar = this.modalEl.createDiv("crisp-search-bar");
    // Atom from loading.dev, rendered locally without a React/runtime dependency.
    const atom = bar.createSpan({ cls: "crisp-search-bar-icon crisp-search-atom", attr: { "aria-hidden": "true" } });
    atom.createSpan("crisp-search-atom-shell");
    for (let index = 0; index < 3; index++) {
      const orbit = atom.createSpan("crisp-search-atom-orbit");
      orbit.style.setProperty("--crisp-search-atom-tilt", `${index * 60}deg`);
      const spin = orbit.createSpan("crisp-search-atom-spin");
      spin.style.animationDelay = `${(index - 3) / 3}s`;
      spin.createSpan("crisp-search-atom-ring");
    }
    // The compact field shows a still magnifier instead: the atom's 3D layers leave stale frames in a
    // translucent window when no opaque panel sits behind them.
    setIcon(bar.createSpan({ cls: "crisp-search-bar-icon crisp-search-glass", attr: { "aria-hidden": "true" } }), "search");
    this.chipsEl = bar.createDiv("crisp-search-chips");
    this.idPrefix = `crisp-search-${++instanceCount}`;
    this.input = bar.createEl("input", {
      cls: "crisp-search-input",
      type: "text",
      attr: {
        placeholder: t("搜索笔记、内容和命令，输入 / 筛选", "Search notes, content and commands; type / to filter"),
        spellcheck: "false",
        enterkeyhint: "go",
        role: "combobox",
        "aria-label": t("搜索笔记、内容和命令", "Search notes, content and commands"),
        "aria-expanded": "true",
        "aria-autocomplete": "list",
        "aria-controls": `${this.idPrefix}-list`,
      },
    });
    this.statusEl = bar.createSpan("crisp-search-status");

    this.scopesEl = this.modalEl.createDiv({ cls: "crisp-search-scopes", attr: { role: "tablist" } });
    this.providerList = searchEntitled(this.plugin) ? this.plugin.providers.list() : [];
    // Built after the bar so it sits beside it, and after the providers so their types get cards too.
    if (!Platform.isMobile) this.buildOrb(bar);
    for (const [scope, label] of this.scopeList()) {
      const tab = this.scopesEl.createDiv({ cls: "crisp-search-scope", text: label, attr: { role: "tab", "data-scope": scope } });
      tab.addEventListener("click", () => {
        this.setScope(scope);
        this.input.focus();
      });
    }
    for (const provider of this.providerList) {
      void loadEntries(provider, PROVIDER_TIMEOUT_MS).then((entries) => {
        if (this.closed) return;
        this.providerIndexes.set(provider.id, new ProviderIndex(entries));
        this.providerVersion++;
        this.refreshKeepingSelection();
      });
    }

    this.listEl = this.modalEl.createDiv({ cls: "crisp-search-list", attr: { id: `${this.idPrefix}-list`, role: "listbox" } });

    if (!Platform.isMobile) {
      const tools = this.modalEl.createDiv("crisp-search-footer is-start");
      const menuButton = tools.createDiv({ cls: "crisp-search-footer-icon", attr: { "aria-label": t("排序、索引与设置", "Sort, index and settings"), "data-tooltip-position": "top" } });
      setIcon(menuButton, PANEL_MENU_ICON);
      menuButton.addEventListener("click", () => this.showPanelMenu(menuButton));

      const footer = this.modalEl.createDiv("crisp-search-footer");
      const open = footer.createDiv("crisp-search-footer-action");
      this.primaryLabel = open.createSpan({ text: t("打开", "Open") });
      renderKeys(open, ["↵"]);
      open.addEventListener("click", () => this.runAction(0));
      const more = footer.createDiv("crisp-search-footer-action");
      more.createSpan({ text: t("操作", "Actions") });
      renderKeys(more, [MOD, "K"]);
      more.addEventListener("click", () => this.toggleActions());
    }
    this.actionsEl = this.modalEl.createDiv("crisp-search-actions");

    // Chinese IME: while composing, the field holds raw pinyin and Enter only confirms the candidate.
    // Typing always searches again, leaving a hit list.
    this.input.addEventListener("input", (evt) => {
      if ((evt as InputEvent).isComposing) return;
      this.drill = null;
      this.update();
    });
    this.input.addEventListener("compositionstart", () => (this.composing = true));
    this.input.addEventListener("compositionend", () => {
      this.composing = false;
      this.drill = null;
      this.update();
    });
    this.input.addEventListener("keydown", (evt) => this.onKeyDown(evt));
    this.listEl.addEventListener("mousemove", (evt) => {
      // Chromium replays mousemove when rows re-render under a still pointer; only real movement selects.
      const first = this.pointer.x === -1;
      if (evt.screenX === this.pointer.x && evt.screenY === this.pointer.y) return;
      this.pointer = { x: evt.screenX, y: evt.screenY };
      if (first) return;
      const index = this.rowIndexOf(evt.target);
      if (index !== -1 && index !== this.selected) this.select(index, false);
    });
    this.listEl.addEventListener("contextmenu", (evt) => {
      const index = this.rowIndexOf(evt.target);
      if (index === -1) return;
      evt.preventDefault();
      this.toggleActions(false);
      this.select(index, false);
      this.showItemMenu(this.items[index], (menu) => menu.showAtMouseEvent(evt));
    });
    this.listEl.addEventListener("click", (evt) => {
      const target = evt.target instanceof HTMLElement ? evt.target : null;
      if (target?.closest(".crisp-search-section.is-drill")) {
        this.leaveHits();
        return;
      }
      const index = this.rowIndexOf(evt.target);
      if (index === -1) return;
      if (target?.closest(".crisp-search-item-hits")) {
        this.select(index, false);
        this.enterHits();
        return;
      }
      this.select(index, false);
      this.choose(this.items[index], evt);
    });

    // The modal's own scope closes on Escape before the field sees the key, so a child scope on top
    // takes Escape first: it closes the action menu, and leaves an IME composition to the IME.
    this.escapeScope = new Scope(this.scope);
    this.escapeScope.register([], "Escape", (evt) => {
      if (evt.isComposing) return false;
      if (this.orbEl?.hasClass("is-open")) this.closeTray(true);
      else if (this.actionsOpen) this.toggleActions(false);
      else if (this.drill) this.leaveHits();
      else this.close();
      return false;
    });
    this.app.keymap.pushScope(this.escapeScope);

    this.stopProgress = this.plugin.onProgress(() => this.onIndexProgress());
    this.renderStatus();
    this.update();
    this.input.focus();
  }

  onClose(): void {
    this.closed = true;
    this.stopProgress?.();
    if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (this.trayTimer !== null) window.clearTimeout(this.trayTimer);
    this.trayTimer = null;
    if (this.escapeScope) this.app.keymap.popScope(this.escapeScope);
  }

  // Index changes refresh file results but keep the selection. Indexing reports every few milliseconds, so
  // refreshes are gathered into one per REFRESH_MS; while the action menu is open the refresh waits for it.
  private onIndexProgress(): void {
    if (this.lockedShown !== !searchEntitled(this.plugin)) {
      this.renderStatus();
      this.update();
      return;
    }
    this.renderStatus();
    if (this.refreshTimer !== null) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      // Mid-composition the field holds raw pinyin; compositionend searches with the committed text anyway.
      if (this.composing || !this.input.value.trim() || this.commandMode()) return;
      if (this.actionsOpen) this.refreshPending = true;
      else this.refreshKeepingSelection();
    }, REFRESH_MS);
  }

  private refreshKeepingSelection(): void {
    const selected = this.items[this.selected];
    const scrollTop = this.listEl.scrollTop;
    this.update();
    const index = selected ? this.items.findIndex((item) => itemKey(item) === itemKey(selected)) : -1;
    if (index >= 0) {
      this.listEl.scrollTop = scrollTop;
      this.select(index, false);
    }
  }

  private commandMode(): boolean {
    return COMMAND_PREFIX.test(this.input.value.trimStart());
  }

  private renderStatus(): void {
    const { ready, namesReady, indexed, total, failed } = this.plugin;
    if (!searchEntitled(this.plugin)) this.statusEl.setText("");
    // Names are searchable once the first pass is done; only bodies are still coming.
    else if (!ready) this.statusEl.setText(namesReady ? t(`正文索引中 ${indexed}/${total}`, `Indexing content ${indexed}/${total}`) : t("正在读取文件名…", "Reading file names…"));
    else this.statusEl.setText(failed.length ? t(`${failed.length} 个文件未能索引`, `${failed.length} ${failed.length === 1 ? "file" : "files"} could not be indexed`) : "");
    this.statusEl.setAttr("title", ready && failed.length ? `${failed.slice(0, 20).join("\n")}\n\n${t("运行「重建搜索索引」重试", "Run \"Rebuild search index\" to retry")}` : "");
  }

  private modeFor(evt: MouseEvent | KeyboardEvent): OpenMode {
    if (Keymap.isModEvent(evt) && evt.altKey) return "split";
    if (Keymap.isModEvent(evt)) return "tab";
    return "current";
  }

  private onKeyDown(evt: KeyboardEvent): void {
    if (evt.isComposing || evt.keyCode === 229) return;
    if (this.compactShown) {
      // Nothing is listed yet: ↓ / ↑ open the full panel, Enter and ⌘K have no row to act on.
      if (evt.key === "ArrowDown" || evt.key === "ArrowUp") {
        evt.preventDefault();
        this.expanded = true;
        this.update();
        return;
      }
      if (evt.key === "Enter" || (evt.key.toLowerCase() === "k" && Keymap.isModEvent(evt))) {
        evt.preventDefault();
        return;
      }
      if (evt.key === "Tab" && !Keymap.isModEvent(evt) && !evt.altKey) this.peekTray();
    }
    // Caps Lock turns the key into "K".
    if (evt.key.toLowerCase() === "k" && Keymap.isModEvent(evt)) {
      evt.preventDefault();
      this.toggleActions();
      return;
    }
    if (this.actionsOpen) {
      if (evt.key === "ArrowDown" || evt.key === "ArrowUp") {
        evt.preventDefault();
        const step = evt.key === "ArrowDown" ? 1 : -1;
        const count = this.actionsFor(this.items[this.selected]).length;
        this.actionIndex = (this.actionIndex + step + count) % count;
        this.renderActions();
      } else if (evt.key === "ArrowRight" && hasMoreHits(this.items[this.selected])) {
        // The menu lists → next to the hit list, so → opens it here too.
        evt.preventDefault();
        this.enterHits();
      } else if (evt.key === "Enter") {
        evt.preventDefault();
        // A modified Enter means the action it is shown next to, whichever row is highlighted.
        const item = this.items[this.selected];
        if (item && (this.modeFor(evt) !== "current" || this.wantsInsert(evt, item))) this.choose(item, evt);
        else this.runAction(this.actionIndex);
      }
      return;
    }
    // Tab and ⇧Tab move between the type tabs.
    if (evt.key === "Tab" && !Keymap.isModEvent(evt) && !evt.altKey) {
      evt.preventDefault();
      const scopes = this.scopeList();
      const at = scopes.findIndex(([scope]) => scope === this.activeScope());
      this.setScope(scopes[(at + (evt.shiftKey ? scopes.length - 1 : 1)) % scopes.length][0]);
      return;
    }
    const caret = this.input.selectionStart ?? 0;
    const collapsed = caret === this.input.selectionEnd;
    // Backspace at the start of the field takes back the last filter chip.
    if (evt.key === "Backspace" && collapsed && caret === 0 && this.filters.length) {
      evt.preventDefault();
      this.filters.pop();
      this.update();
      return;
    }
    // "/" where a word starts opens the filter menu; inside a word such as "raw/inbox" it is typed as usual.
    const wordStart = caret === 0 || /\s/.test(this.input.value[caret - 1]);
    if (evt.key === "/" && collapsed && wordStart && !Keymap.isModEvent(evt) && !evt.altKey && !this.commandScope() && !this.drill) {
      evt.preventDefault();
      this.showFilterMenu();
      return;
    }
    // → at the end of the field opens a body result's hit list; ← goes back from it.
    const atEnd = this.input.selectionStart === this.input.value.length && this.input.selectionEnd === this.input.value.length;
    if (evt.key === "ArrowRight" && atEnd && !evt.shiftKey && hasMoreHits(this.items[this.selected])) {
      evt.preventDefault();
      this.enterHits();
      return;
    }
    if (evt.key === "ArrowLeft" && this.drill && !evt.shiftKey) {
      evt.preventDefault();
      this.leaveHits();
      return;
    }
    if (evt.key === "ArrowDown" || (evt.ctrlKey && evt.key === "n")) {
      evt.preventDefault();
      this.select(Math.min(this.selected + 1, this.items.length - 1));
    } else if (evt.key === "ArrowUp" || (evt.ctrlKey && evt.key === "p")) {
      evt.preventDefault();
      this.select(Math.max(this.selected - 1, 0));
    } else if (evt.key === "Enter") {
      evt.preventDefault();
      // ⇧↵ creates the note from any row, the way Obsidian's quick switcher does.
      const item = evt.shiftKey ? this.items.find((other) => other.type === "create") : this.items[this.selected];
      if (item) this.choose(item, evt);
    }
  }

  // ⌥↵ / ⌥-click on a note inserts a link to it; everything else follows the open mode.
  private wantsInsert(evt: MouseEvent | KeyboardEvent, item: Item): item is FileItem {
    return evt.altKey && !Keymap.isModEvent(evt) && item.type === "file";
  }

  private choose(item: Item, evt: MouseEvent | KeyboardEvent): void {
    if (this.wantsInsert(evt, item)) this.insertLink(item);
    else this.activate(item, this.modeFor(evt));
  }

  private rowIndexOf(target: EventTarget | null): number {
    const row = target instanceof HTMLElement ? target.closest<HTMLElement>(".crisp-search-item") : null;
    return row ? Number(row.dataset.index) : -1;
  }

  // Searches again and redraws, unless nothing that decides the results has changed since the last search:
  // a trailing space, an IME's extra input event or an index report that touched nothing.
  private update(): void {
    this.takeFilters();
    const raw = this.input.value.trimStart();
    const commandMode = this.commandScope();
    const typed = (COMMAND_PREFIX.test(raw) ? raw.slice(1) : raw).trim();
    // Outside commands the field holds search words, and perhaps a filter still being typed at its end.
    const parsed = commandMode ? null : splitQuery(this.input.value);
    const suggestions = parsed?.pending && !this.drill ? this.suggestionItems(parsed.pending) : [];
    // A filter token with no matching value is searched as the text it is.
    const query = parsed ? (parsed.pending && !suggestions.length ? typed : parsed.text) : typed;
    this.renderScopes();
    this.renderCompact();
    const filtered = this.filters.length > 0;
    const key =
      query || filtered || suggestions.length
        ? [commandMode, this.input.value.trim(), this.tab, JSON.stringify(this.filters), this.drill ? itemKey(this.drill.item) : "",
            this.sortOrder, searchEntitled(this.plugin), this.plugin.engine.version, this.providerVersion].join("\u0000")
        : scopeProvider(this.tab) !== null
          ? [this.tab, searchEntitled(this.plugin), this.providerVersion].join("\u0000")
          : null;
    if (key !== null && key === this.lastSearch) return;
    this.lastSearch = key;
    this.refreshPending = false;
    this.cutNotice = "";
    this.toggleActions(false);
    if (!searchEntitled(this.plugin)) {
      this.renderLocked();
      return;
    }
    this.lockedShown = false;
    this.modalEl.removeClass("is-locked");
    if (this.drill) this.items = this.hitItems(this.drill.item, query);
    else if (commandMode) this.items = [...this.hostItems(query, HOST_LIMIT), ...this.commandItems(query, Infinity)];
    else if (scopeProvider(this.tab) !== null) this.items = this.providerItems(scopeProvider(this.tab)!, query, PROVIDER_LIMIT);
    else if (suggestions.length) this.items = suggestions;
    else this.items = query || filtered ? this.searchItems(query) : this.recentItems();
    this.selected = 0;
    this.render(query, commandMode);
  }

  // Searching is for activated copies: the panel shows how to activate instead of results.
  private renderLocked(): void {
    this.lockedShown = true;
    this.modalEl.addClass("is-locked");
    this.drill = null;
    this.items = [];
    this.rows = [];
    this.selected = 0;
    this.listEl.empty();
    this.input.removeAttribute("aria-activedescendant");
    const locked = this.listEl.createDiv("crisp-search-locked");
    locked.createDiv({ text: t("Crisp Search 需要激活后才能搜索", "Crisp Search needs to be activated to search") });
    const button = locked.createEl("button", { cls: "crisp-search-locked-button", text: t("输入授权码", "Enter license key") });
    button.addEventListener("click", () => {
      this.close();
      this.plugin.openSettings();
    });
  }

  private hitItems(parent: FileItem, query: string): Item[] {
    const hits = this.plugin.engine.hits(parent.file.path, query);
    return hits.map((hit) => ({ type: "file", section: parent.file.basename, file: parent.file, result: parent.result, hit }));
  }

  private enterHits(): void {
    const item = this.items[this.selected];
    if (!hasMoreHits(item)) return;
    this.drill = { item, index: this.selected, scrollTop: this.listEl.scrollTop };
    this.update();
  }

  private leaveHits(): void {
    const drill = this.drill;
    if (!drill) return;
    this.drill = null;
    this.update();
    const index = this.items.findIndex((item) => itemKey(item) === itemKey(drill.item));
    if (index === -1) return;
    this.listEl.scrollTop = drill.scrollTop;
    this.select(index);
  }

  private recentItems(): Item[] {
    const items: Item[] = [];
    for (const path of this.app.workspace.getLastOpenFiles()) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || this.plugin.isIgnored(file.path)) continue;
      // The attachment tab lists recent attachments, the note and content tabs recent notes.
      if (this.tab !== "all" && (this.tab === "attachments") === isNote(file.extension)) continue;
      items.push({ type: "file", section: t("最近", "Recent"), file });
      if (items.length >= RECENT_LIMIT) break;
    }
    if (this.tab !== "all") return items;
    for (const query of this.plugin.recentQueries.slice(0, RECENT_QUERY_SHOWN)) {
      items.push({ type: "query", section: t("最近搜索", "Recent searches"), query });
    }
    return items;
  }

  private get sortOrder(): SortOrder {
    return this.sortOverride ?? this.plugin.settings.sortOrder;
  }

  private searchItems(query: string): Item[] {
    const learned: FileItem[] = [];
    const titles: FileItem[] = [];
    const bodies: Item[] = [];
    const folders: Item[] = [];
    const stat = (path: string) => {
      const file = this.app.vault.getAbstractFileByPath(path);
      return file instanceof TFile ? file.stat : undefined;
    };
    const engine = this.plugin.engine;
    // Exclusions apply as soon as they change, before the index has caught up; filters narrow it further.
    const keep = (path: string) => {
      if (this.plugin.isIgnored(path)) return false;
      const doc = this.filters.length ? engine.doc(path) : undefined;
      return !doc || matchesFilters(doc, this.filters);
    };
    // Provider tabs never reach the file search; see update().
    const scope = this.tab as SearchScope;
    const usage = this.plugin.settings.learnUsage && (this.sortOrder === "recent" || this.sortOrder === "relevance")
      ? this.plugin.usage
      : null;
    const first = query && usage ? usage.learned(query) : [];
    const boost = usage ? (path: string) => usage.boost(query, path) : undefined;
    // Filters with no words list files, in the chosen time or name order, or newest first.
    const listOrder: SortOrder = ["modified", "created", "name"].includes(this.sortOrder) ? this.sortOrder : "modified";
    const page = query
      ? engine.searchPage(query, { order: resultOrder(this.sortOrder, stat, Date.now(), boost), first, keep, accept: (r) => scopeAccepts(scope, r.kind, r.extension) })
      : engine.listPage({
          order: resultOrder(listOrder, stat),
          keep,
          accept: (r) => scope === "all" || (scope === "attachments") !== isNote(r.extension),
        });
    for (const result of page.results) {
      const file = this.app.vault.getAbstractFileByPath(result.path);
      if (!(file instanceof TFile)) continue;
      if (first.includes(result.path)) learned.push({ type: "file", section: t("常用", "Frequent"), file, result });
      else if (result.kind === "title") titles.push({ type: "file", section: t("笔记", "Notes"), file, result });
      else if (result.kind === "folder") folders.push({ type: "file", section: t("所在文件夹", "Folders"), file, result });
      else bodies.push({ type: "file", section: t("内容", "Content"), file, result });
    }
    const mixed = scope === "all" && query && !this.filters.length;
    const commands = mixed
      ? [...this.commandItems(query, MIXED_COMMAND_LIMIT), ...this.hostItems(query, MIXED_HOST_LIMIT), ...this.mixedProviderItems(query)]
      : [];
    const items: Item[] = [...learned, ...titles, ...commands, ...bodies, ...folders];
    if (page.total > page.results.length) {
      const shown = page.results.length;
      if (this.globalSearch()) items.push({ type: "more", section: "", shown, total: page.total });
      else this.cutNotice = t(`共 ${page.total.toLocaleString()} 条结果，这里显示前 ${shown} 条`, `${page.total.toLocaleString()} results, showing the first ${shown}`);
    }
    // A note already named this way is the result to open, not one to create again.
    const name = scope === "all" || scope === "notes" ? newNoteName(query, this.app.vault.getFiles()) : "";
    if (name) items.push({ type: "create", section: "", name });
    return items;
  }

  // Only commands that can run right now, judged once per panel: the active note does not change while it is open.
  private availableCommands(): Map<string, Command> {
    if (this.commands) return this.commands;
    const context = this.app.workspace.activeEditor;
    const available = new Map<string, Command>();
    for (const command of this.plugin.listCommands()) {
      if (command.id.startsWith(`${this.plugin.manifest.id}:open`)) continue;
      if (isCommandAvailable(command, context)) available.set(command.id, command);
    }
    this.commands = available;
    return available;
  }

  private hostEntries(): NonNullable<LauncherModal["hosts"]> {
    if (this.hosts) return this.hosts;
    const plugins = new Map(listPlugins(this.app).map((plugin) => [pluginKey(plugin), plugin]));
    const pages = new Map(listSettingPages(this.app).map((page) => [page.id, page]));
    this.hosts = {
      plugins,
      pages,
      pluginIndex: new CommandIndex([...plugins].map(([id, plugin]) => ({ id, name: plugin.name }))),
      pageIndex: new CommandIndex([...pages.values()].map(({ id, name }) => ({ id, name }))),
    };
    return this.hosts;
  }

  // The file tabs, then one tab per provider that was registered when the panel opened.
  private scopeList(): [PanelScope, string][] {
    return [...SCOPES, ...this.providerList.map((p): [PanelScope, string] => [providerScope(p.id), p.label])];
  }

  // One provider's entries matching the words; with no words, its own order. Empty until it has answered.
  private providerItems(id: string, query: string, limit: number, mixed = false): Item[] {
    const provider = this.providerList.find((p) => p.id === id);
    const index = this.providerIndexes.get(id);
    if (!provider || !index) return [];
    const matches = index.search(query);
    return (mixed ? mixedMatches(matches, limit) : matches.slice(0, limit))
      .map((match): Item => ({ type: "provider", section: provider.label, provider, match }));
  }

  // A few open ones from each provider among note results; a provider can opt out with mixed: false.
  private mixedProviderItems(query: string): Item[] {
    return this.providerList
      .filter((provider) => provider.mixed !== false)
      .flatMap((provider) => this.providerItems(provider.id, query, MIXED_PROVIDER_LIMIT, true));
  }

  // Plugins, then settings pages, matching the words; none for an empty field, which lists commands.
  private hostItems(query: string, limit: number): Item[] {
    if (!query) return [];
    const { plugins, pages, pluginIndex, pageIndex } = this.hostEntries();
    const items: Item[] = [];
    for (const match of pluginIndex.search(query).slice(0, limit)) {
      items.push({ type: "plugin", section: t("插件", "Plugins"), plugin: plugins.get(match.id)!, match });
    }
    for (const match of pageIndex.search(query).slice(0, limit)) {
      items.push({ type: "setting", section: t("设置", "Settings"), page: pages.get(match.id)!, match });
    }
    return items;
  }

  private commandItems(query: string, limit: number): Item[] {
    const commands = this.availableCommands();
    this.commandIndex ??= new CommandIndex([...commands.values()].map(({ id, name }) => ({ id, name })));
    const recent = this.plugin.recentCommands;
    const items: Item[] = [];
    // An empty list starts with the commands pinned in Obsidian's command palette, then recent ones.
    const pinned = query ? [] : pinnedCommandIds(this.app).filter((id) => commands.has(id));
    for (const id of pinned) {
      const command = commands.get(id)!;
      items.push({ type: "command", section: t("置顶", "Pinned"), command, match: { id, name: command.name, score: 0, ranges: [] } });
    }
    for (const match of this.commandIndex.search(query, recent)) {
      if (items.length >= limit) break;
      if (pinned.includes(match.id)) continue;
      const section = !query && recent.includes(match.id) ? t("最近使用", "Recently used") : t("命令", "Commands");
      items.push({ type: "command", section, command: commands.get(match.id)!, match });
    }
    return items;
  }

  private render(query: string, commandMode: boolean): void {
    this.listEl.empty();
    this.rows = [];
    this.input.removeAttribute("aria-activedescendant");
    this.listEl.scrollTop = 0;
    // Nothing found still offers the query as a new note, below the message.
    if (this.items.every((item) => item.type === "create")) {
      // An emptied hit list keeps its header, so there is still a way back.
      if (this.drill) this.renderSection(this.drill.item.file.basename);
      const providerTab = scopeProvider(this.tab);
      if (query || commandMode || this.drill || this.filters.length || providerTab !== null) {
        const text = providerTab !== null
          ? this.providerIndexes.has(providerTab) ? t("没有结果", "No results") : t("正在读取…", "Reading…")
          : commandMode || this.plugin.ready ? t("没有结果", "No results") : t("正在建立索引…", "Building index…");
        this.listEl.createDiv({ cls: "crisp-search-empty", text });
      }
      if (this.items.length === 0) return;
    }
    let section = "";
    this.items.forEach((item, index) => {
      if (item.section !== section) {
        section = item.section;
        if (section) this.renderSection(section);
      }
      const row =
        item.type === "command"
          ? this.renderCommandRow(item, index)
          : item.type === "create"
            ? this.renderCreateRow(item, index)
            : item.type === "query"
              ? this.renderQueryRow(item, index)
              : item.type === "more"
                ? this.renderMoreRow(item, index)
                : item.type === "suggest"
                  ? this.renderSuggestRow(item, index)
                  : item.type === "plugin"
                    ? this.renderPluginRow(item, index)
                    : item.type === "setting"
                      ? this.renderSettingRow(item, index)
                      : item.type === "provider"
                        ? this.renderProviderRow(item, index)
            : item.hit
            ? this.renderHitRow(item, item.hit, index)
            : this.renderFileRow(item, index, query);
      this.rows.push(row);
    });
    if (this.cutNotice) this.listEl.createDiv({ cls: "crisp-search-cut", text: this.cutNotice });
    this.select(0);
  }

  private renderSection(text: string): void {
    const header = this.listEl.createDiv({ cls: "crisp-search-section", text });
    if (!this.drill) return;
    header.addClass("is-drill");
    setIcon(header.createSpan({ cls: "crisp-search-section-back", attr: { "aria-label": t("返回", "Back") } }), "chevron-left");
    header.prepend(header.lastChild!);
  }

  private createRow(index: number, icon: string): HTMLElement {
    const row = this.listEl.createDiv({
      cls: "crisp-search-item",
      attr: { id: `${this.idPrefix}-option-${index}`, role: "option", "aria-selected": "false", "data-index": String(index) },
    });
    setIcon(row.createDiv("crisp-search-item-icon"), icon);
    return row;
  }

  private renderCommandRow(item: CommandItem, index: number): HTMLElement {
    const row = this.createRow(index, item.command.icon ?? "terminal-square");
    const title = row.createDiv("crisp-search-item-text").createSpan("crisp-search-item-title");
    renderHighlighted(title, item.match.name, item.match.ranges);
    const hotkey = this.plugin.hotkeysFor(item.command.id)[0];
    if (hotkey) renderKeys(row.createDiv("crisp-search-item-hotkey"), hotkeyKeys(hotkey));
    return row;
  }

  private renderFileRow(item: FileItem, index: number, query: string): HTMLElement {
    const { file, result } = item;
    const row = this.createRow(index, iconFor(file));
    const text = row.createDiv("crisp-search-item-text");
    const title = text.createSpan("crisp-search-item-title");
    renderHighlighted(title, file.basename, query ? highlightRanges(file.basename, query) : []);
    if (result?.excerpt?.text) {
      renderHighlighted(text.createSpan("crisp-search-item-subtitle"), result.excerpt.text, result.excerpt.ranges);
    }
    // The last two folders plus a non-Markdown extension tell same-named files apart.
    const folders = file.parent && !file.parent.isRoot() ? file.parent.path.split("/").slice(-2).join("/") : "";
    const accessory = [file.extension === "md" ? "" : file.extension.toUpperCase(), folders].filter(Boolean).join(" · ");
    if (accessory) row.createDiv({ cls: "crisp-search-item-accessory", text: accessory, attr: { title: file.path } });
    if (hasMoreHits(item)) {
      const hits = row.createDiv({ cls: "crisp-search-item-hits", attr: { "aria-label": t("查看全部命中", "Show all matches") } });
      hits.createSpan({ text: t(`${hitLabel(result!.hitCount!)} 行`, `${hitLabel(result!.hitCount!)} ${result!.hitCount === 1 ? "line" : "lines"}`) });
      setIcon(hits.createSpan("crisp-search-item-hits-icon"), "chevron-right");
    }
    return row;
  }

  private renderPluginRow(item: PluginItem, index: number): HTMLElement {
    const { plugin } = item;
    const row = this.createRow(index, "plug");
    const text = row.createDiv("crisp-search-item-text");
    renderHighlighted(text.createSpan("crisp-search-item-title"), item.match.name, item.match.ranges);
    if (plugin.description) text.createSpan({ cls: "crisp-search-item-subtitle", text: plugin.description });
    const state = [plugin.core ? t("核心插件", "Core plugin") : "", plugin.enabled ? "" : t("已停用", "Disabled")].filter(Boolean).join(" · ");
    if (state) row.createDiv({ cls: "crisp-search-item-accessory", text: state });
    return row;
  }

  private renderSettingRow(item: SettingItem, index: number): HTMLElement {
    const row = this.createRow(index, "settings");
    renderHighlighted(row.createDiv("crisp-search-item-text").createSpan("crisp-search-item-title"), item.match.name, item.match.ranges);
    row.createDiv({ cls: "crisp-search-item-accessory", text: t("设置", "Settings") });
    return row;
  }

  private renderProviderRow(item: ProviderItem, index: number): HTMLElement {
    const { entry, ranges } = item.match;
    const row = this.createRow(index, entry.icon ?? item.provider.icon ?? "circle-dot");
    if (entry.done) row.addClass("is-done");
    const text = row.createDiv("crisp-search-item-text");
    renderHighlighted(text.createSpan("crisp-search-item-title"), entry.title, ranges);
    if (entry.subtitle) text.createSpan({ cls: "crisp-search-item-subtitle", text: entry.subtitle });
    if (entry.accessory) row.createDiv({ cls: "crisp-search-item-accessory", text: entry.accessory });
    return row;
  }

  private renderSuggestRow(item: SuggestItem, index: number): HTMLElement {
    const row = this.createRow(index, FILTER_ICONS[item.kind]);
    const text = item.kind === "tag" ? `#${item.value}` : item.value;
    row.createDiv("crisp-search-item-text").createSpan({ cls: "crisp-search-item-title", text });
    const count = this.filterValues[item.kind]?.get(item.value);
    if (count) row.createDiv({ cls: "crisp-search-item-accessory", text: t(`${count.toLocaleString()} 个文件`, `${count.toLocaleString()} ${count === 1 ? "file" : "files"}`) });
    return row;
  }

  private renderMoreRow(item: MoreItem, index: number): HTMLElement {
    const row = this.createRow(index, "search");
    row.addClass("is-more");
    row.createDiv("crisp-search-item-text").createSpan({
      cls: "crisp-search-item-title",
      text: t(`共 ${item.total.toLocaleString()} 条结果，这里显示前 ${item.shown} 条`, `${item.total.toLocaleString()} results, showing the first ${item.shown}`),
    });
    row.createDiv({ cls: "crisp-search-item-accessory", text: t("在 Obsidian 搜索中查看", "View in Obsidian search") });
    return row;
  }

  private renderQueryRow(item: QueryItem, index: number): HTMLElement {
    const row = this.createRow(index, "history");
    row.createDiv("crisp-search-item-text").createSpan({ cls: "crisp-search-item-title", text: item.query });
    return row;
  }

  private renderCreateRow(item: CreateItem, index: number): HTMLElement {
    const row = this.createRow(index, "file-plus");
    const title = row.createDiv("crisp-search-item-text").createSpan("crisp-search-item-title");
    title.appendText(t("新建笔记「", "New note \""));
    title.createSpan({ cls: "crisp-search-item-strong", text: item.name });
    title.appendText(t("」", "\""));
    renderKeys(row.createDiv("crisp-search-item-hotkey"), [MODIFIER_KEYS.Shift, "↵"]);
    return row;
  }

  private renderHitRow(item: FileItem, hit: Excerpt, index: number): HTMLElement {
    const row = this.createRow(index, "text");
    const title = row.createDiv("crisp-search-item-text").createSpan("crisp-search-item-title crisp-search-item-hit");
    renderHighlighted(title, hit.text, hit.ranges);
    row.createDiv({ cls: "crisp-search-item-accessory", text: t(`第 ${hit.line + 1} 行`, `Line ${hit.line + 1}`) });
    return row;
  }

  private select(index: number, scroll = true): void {
    const previous = this.rows[this.selected];
    previous?.removeClass("is-selected");
    previous?.setAttr("aria-selected", "false");
    this.selected = index;
    const row = this.rows[index];
    if (!row) {
      this.input.removeAttribute("aria-activedescendant");
      return;
    }
    row.addClass("is-selected");
    row.setAttr("aria-selected", "true");
    this.input.setAttr("aria-activedescendant", row.id);
    if (scroll) row.scrollIntoView({ block: "nearest" });
    const type = this.items[index].type;
    const labels: Record<Item["type"], string> = {
      command: t("运行", "Run"), create: t("新建", "Create"), query: t("搜索", "Search"), file: t("打开", "Open"), more: t("查看", "View"), suggest: t("添加", "Add"), setting: t("打开", "Open"), plugin: "", provider: t("打开", "Open"),
    };
    this.primaryLabel?.setText(labels[type] || (this.actionsFor(this.items[index])[0]?.label ?? t("打开", "Open")));
    this.placeMoreButton(row, this.items[index]);
  }

  // Rows with more than one action show "⋯" while selected; it opens the same menu as a right-click.
  private placeMoreButton(row: HTMLElement, item: Item): void {
    if (Platform.isMobile) return;
    if (this.actionsFor(item).length < 2) {
      this.moreButton?.detach();
      return;
    }
    if (!this.moreButton) {
      const button = createDiv({ cls: "crisp-search-item-more", attr: { "aria-label": t("更多操作", "More actions"), "data-tooltip-position": "top" } });
      setIcon(button, "more-horizontal");
      // Keeps focus in the field, and keeps the click from also choosing the row.
      button.addEventListener("mousedown", (evt) => evt.preventDefault());
      button.addEventListener("click", (evt) => {
        evt.stopPropagation();
        const current = this.items[this.selected];
        if (!current) return;
        this.toggleActions(false);
        const rect = button.getBoundingClientRect();
        this.showItemMenu(current, (menu) => menu.showAtPosition({ x: rect.right, y: rect.bottom + 4, left: true }, button.doc));
      });
      this.moreButton = button;
    }
    row.appendChild(this.moreButton);
  }

  private toggleActions(open = !this.actionsOpen): void {
    if (open && !this.items[this.selected]) return;
    this.actionsOpen = open;
    this.actionIndex = 0;
    this.actionsEl.toggleClass("is-open", open);
    if (open) this.renderActions();
    else if (this.refreshPending) {
      this.refreshPending = false;
      this.refreshKeepingSelection();
    }
  }

  private actionsFor(item: Item | undefined): Action[] {
    if (!item) return [];
    if (item.type === "command") return this.commandActions as Action[];
    if (item.type === "create") return this.createActions as Action[];
    if (item.type === "query") return this.queryActions as Action[];
    if (item.type === "more") return this.moreActions as Action[];
    if (item.type === "suggest") return this.suggestActions as Action[];
    if (item.type === "setting") return [{ label: t("打开", "Open"), icon: "settings", keys: ["↵"], run: () => this.openPage(item.page.id) }];
    if (item.type === "plugin") return this.pluginActions(item) as Action[];
    if (item.type === "provider") return [{ label: t("打开", "Open"), icon: item.provider.icon ?? "arrow-up-right", keys: ["↵"], run: () => this.openProviderItem(item) }];
    // Inserting needs a note open in an editor behind the panel.
    const fileActions = this.app.workspace.activeEditor?.editor
      ? this.fileActions
      : this.fileActions.filter((action) => action.keys !== INSERT_KEYS);
    const more: Action<FileItem> = { label: t("更多操作…", "More actions…"), icon: "more-horizontal", keys: [], more: true, run: () => this.showMenuAtRow() };
    if (!hasMoreHits(item)) return [...fileActions, more] as Action[];
    const hits: Action<FileItem> = {
      label: item.result!.hitCount! > MAX_HITS ? t(`查看前 ${MAX_HITS} 行命中`, `Show first ${MAX_HITS} matching lines`) : t(`查看全部 ${item.result!.hitCount} 行命中`, `Show all ${item.result!.hitCount} matching lines`),
      icon: "list",
      keys: ["→"],
      run: () => this.enterHits(),
    };
    return [...fileActions, hits, more] as Action[];
  }

  // Right-click menu: this panel's own actions first, then the note menu Obsidian and other plugins build
  // for any file (reveal in Finder, copy path, bookmark, move…), the same one the file list shows.
  private showItemMenu(item: Item, show: (menu: Menu) => void): void {
    const menu = new Menu();
    for (const action of this.actionsFor(item)) {
      if (action.more) continue;
      // Obsidian orders menu items by section; "title" comes before its own open/copy/system groups.
      menu.addItem((menuItem) =>
        menuItem.setTitle(action.label).setIcon(action.icon).setSection("title").onClick(() => action.run(item)),
      );
    }
    if (item.type === "file") {
      menu.addSeparator();
      this.app.workspace.trigger("file-menu", menu, item.file, "crisp-search", null);
      // Obsidian's own entries that open the note would leave the panel over it; close it when one does.
      const ref = this.app.workspace.on("file-open", () => this.close());
      menu.onHide(() => this.app.workspace.offref(ref));
    }
    show(menu);
  }

  private showMenuAtRow(): void {
    const item = this.items[this.selected];
    const row = this.rows[this.selected];
    if (!item || !row) return;
    this.toggleActions(false);
    const rect = row.getBoundingClientRect();
    this.showItemMenu(item, (menu) => menu.showAtPosition({ x: rect.right - 16, y: rect.bottom }, row.doc));
  }

  private renderActions(): void {
    this.actionsEl.empty();
    this.actionsFor(this.items[this.selected]).forEach((action, index) => {
      const row = this.actionsEl.createDiv({ cls: "crisp-search-action" });
      row.toggleClass("is-selected", index === this.actionIndex);
      setIcon(row.createSpan("crisp-search-action-icon"), action.icon);
      row.createSpan({ cls: "crisp-search-action-label", text: action.label });
      renderKeys(row.createSpan("crisp-search-action-keys"), action.keys);
      row.addEventListener("mousemove", () => {
        if (this.actionIndex === index) return;
        this.actionIndex = index;
        this.renderActions();
      });
      row.addEventListener("click", () => this.runAction(index));
    });
  }

  private runAction(index: number): void {
    const item = this.items[this.selected];
    if (item) this.actionsFor(item)[index]?.run(item);
  }

  private activate(item: Item, mode: OpenMode): void {
    if (item.type === "command") this.runCommand(item);
    else if (item.type === "create") void this.createNote(item, mode);
    else if (item.type === "query") this.searchAgain(item);
    else if (item.type === "more") this.openGlobalSearch();
    else if (item.type === "suggest") this.applySuggestion(item);
    else if (item.type === "setting") this.openPage(item.page.id);
    else if (item.type === "plugin") this.pluginActions(item)[0]?.run(item);
    else if (item.type === "provider") this.openProviderItem(item);
    else void this.openFile(item, mode);
  }

  // The provider opens its own item (a task in Tempo, a memo in Pulse); a failure there is reported, not thrown.
  private openProviderItem(item: ProviderItem): void {
    this.close();
    void Promise.resolve()
      .then(() => item.provider.open(item.match.entry.id))
      .catch((error) => new Notice(t(`无法打开这条${item.provider.label}：${error instanceof Error ? error.message : String(error)}`, `Couldn't open this ${item.provider.label}: ${error instanceof Error ? error.message : String(error)}`)));
  }

  // The sort picked here applies to this panel only; the default lives in the settings.
  private showPanelMenu(anchor: HTMLElement): void {
    const { ready, namesReady, indexed, total } = this.plugin;
    const menu = new Menu();
    for (const [order, label] of Object.entries(SORT_ORDERS) as [SortOrder, string][]) {
      menu.addItem((menuItem) =>
        menuItem
          .setTitle(label)
          .setChecked(order === this.sortOrder)
          .onClick(() => {
            this.sortOverride = order;
            this.update();
          }),
      );
    }
    menu.addSeparator();
    menu.addItem((menuItem) =>
      menuItem
        .setTitle(
          ready
            ? t(`已索引 ${this.plugin.engine.paths().length.toLocaleString()} 个文件`, `${this.plugin.engine.paths().length.toLocaleString()} files indexed`)
            : namesReady
              ? t(`正文索引中 ${indexed}/${total}`, `Indexing content ${indexed}/${total}`)
              : t("正在读取文件名…", "Reading file names…"),
        )
        .setIcon("database")
        .setDisabled(true),
    );
    menu.addItem((menuItem) =>
      menuItem
        .setTitle(t("重建索引", "Rebuild index"))
        .setIcon("refresh-cw")
        .onClick(() => void this.plugin.rebuildIndex()),
    );
    menu.addSeparator();
    menu.addItem((menuItem) =>
      menuItem
        .setTitle(t("简约模式", "Compact mode"))
        .setChecked(this.plugin.settings.compactPanel)
        .onClick(() => {
          this.plugin.settings.compactPanel = !this.plugin.settings.compactPanel;
          void this.plugin.saveSettings();
        }),
    );
    menu.addItem((menuItem) =>
      menuItem
        .setTitle(t("插件设置", "Plugin settings"))
        .setIcon("settings")
        .onClick(() => {
          this.close();
          this.plugin.openSettings();
        }),
    );
    this.showMenuBelow(menu, anchor);
  }

  private showMenuBelow(menu: Menu, anchor: HTMLElement): void {
    this.toggleActions(false);
    menu.onHide(() => this.input.focus());
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, anchor.doc);
  }

  private async newNoteParent(): Promise<TFolder> {
    const path = this.plugin.settings.newNoteFolder;
    if (path) {
      const folder = this.app.vault.getAbstractFileByPath(path);
      if (folder instanceof TFolder) return folder;
      if (!folder) {
        await this.app.vault.createFolder(path);
        const created = this.app.vault.getAbstractFileByPath(path);
        if (created instanceof TFolder) return created;
      }
    }
    return this.app.fileManager.getNewFileParent(this.app.workspace.getActiveFile()?.path ?? "");
  }

  // A note of that name already in the folder is opened instead of being created twice.
  private async createNote(item: CreateItem, mode: OpenMode): Promise<void> {
    if (!item.confirmed && this.showSimilarNotes(item)) return;
    this.rememberQuery();
    this.close();
    try {
      const parent = await this.newNoteParent();
      const path = normalizePath(parent.isRoot() ? `${item.name}.md` : `${parent.path}/${item.name}.md`);
      const existing = this.app.vault.getAbstractFileByPath(path);
      const file = existing instanceof TFile ? existing : await this.app.vault.create(path, "");
      const workspace = this.app.workspace;
      const leaf = mode === "split" ? workspace.getLeaf("split", "vertical") : workspace.getLeaf(mode === "tab" ? "tab" : false);
      await leaf.openFile(file, { active: true });
    } catch (error) {
      console.error("Crisp Search: could not create note", error);
      new Notice(t(`新建笔记失败：${error instanceof Error ? error.message : String(error)}`, `Couldn't create note: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  // Notes this one might duplicate come up first: ↵ opens one, ⇧↵ creates anyway, typing goes back to the results.
  private showSimilarNotes(item: CreateItem): boolean {
    const similar = this.plugin.engine.similarNotes(item.name, (path) => !this.plugin.isIgnored(path));
    const items: Item[] = [];
    for (const path of similar) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) items.push({ type: "file", section: t("已有相近的笔记", "Similar notes"), file });
    }
    if (!items.length) return false;
    this.items = [...items, { ...item, confirmed: true }];
    this.selected = 0;
    this.toggleActions(false);
    this.render(this.input.value.trim(), false);
    return true;
  }

  // Checked again at run time; only a command the host accepted goes into recent use.
  private runCommand(item: CommandItem): void {
    const runnable = isCommandAvailable(item.command, this.app.workspace.activeEditor);
    this.close();
    if (!runnable || !this.plugin.executeCommand(item.command.id)) {
      new Notice(t("这个命令现在无法运行", "This command can't run right now"));
      return;
    }
    this.plugin.recordCommand(item.command.id);
  }

  private setHotkey(item: CommandItem): void {
    this.close();
    if (!openHotkeysFor(this.app, item.command.name)) new Notice(t("无法打开快捷键设置", "Couldn't open hotkey settings"));
  }

  private copyCommandId(item: CommandItem): void {
    void navigator.clipboard.writeText(item.command.id).then(
      () => new Notice(t("已复制命令 ID", "Command ID copied")),
      () => new Notice(t("复制失败", "Copy failed")),
    );
    this.close();
  }

  private async openFile(item: FileItem, mode: OpenMode): Promise<void> {
    this.rememberQuery();
    if (item.result && !this.commandScope()) this.plugin.recordOpen(splitQuery(this.input.value).text, item.file.path);
    this.close();
    const workspace = this.app.workspace;
    const leaf = mode === "split" ? workspace.getLeaf("split", "vertical") : workspace.getLeaf(mode === "tab" ? "tab" : false);
    const line = item.hit?.line ?? item.result?.line;
    await leaf.openFile(item.file, { active: true, eState: line !== undefined ? { line } : undefined });
  }

  // Only a search that led somewhere is remembered; command searches are not.
  private rememberQuery(): void {
    if (this.commandScope()) return;
    // Kept as typed text, filters first, so choosing it again brings the chips back.
    const text = [...this.filters.map(filterToken), this.input.value.trim()].filter(Boolean).join(" ");
    if (text) this.plugin.recordQuery(text);
  }

  // Obsidian's core search, when it is turned on; it has no public API.
  private globalSearch(): { openGlobalSearch(query: string): void } | null {
    const internal = (this.app as unknown as {
      internalPlugins?: { getPluginById(id: string): { enabled: boolean; instance?: { openGlobalSearch?: (query: string) => void } } | null };
    }).internalPlugins;
    const plugin = internal?.getPluginById("global-search");
    const instance = plugin?.enabled ? plugin.instance : undefined;
    return instance?.openGlobalSearch ? (instance as { openGlobalSearch(query: string): void }) : null;
  }

  // Obsidian's search takes tags and folders in its own syntax; it has no extension filter.
  private openGlobalSearch(): void {
    const outside = this.filters.flatMap((filter) =>
      filter.kind === "tag" ? [`tag:#${filter.value}`] : filter.kind === "path" ? [`path:"${filter.value}"`] : [],
    );
    const query = [...outside, this.input.value.trim()].filter(Boolean).join(" ");
    this.rememberQuery();
    this.close();
    this.globalSearch()?.openGlobalSearch(query);
  }

  private searchAgain(item: QueryItem): void {
    // A trailing space finishes any filter token, so a remembered "#读书 预算" comes back as a chip.
    this.input.value = `${item.query} `;
    this.drill = null;
    this.update();
    this.input.focus();
    const end = this.input.value.length;
    this.input.setSelectionRange(end, end);
  }

  // The first action is what Enter does: settings when the plugin has a page, else its commands, else switch it on.
  private pluginActions(item: PluginItem): Action<PluginItem>[] {
    const { plugin } = item;
    const actions: Action<PluginItem>[] = [];
    if (plugin.hasSettings) actions.push({ label: t("打开设置", "Open settings"), icon: "settings", keys: ["↵"], run: () => this.openPage(plugin.id) });
    if (plugin.enabled) actions.push({ label: t("查看命令", "Show commands"), icon: "terminal-square", keys: [], run: () => this.showPluginCommands(plugin) });
    // Switching this panel's own plugin off from inside it would close it mid-action.
    if (plugin.id !== this.plugin.manifest.id || plugin.core) {
      actions.push(
        plugin.enabled
          ? { label: t("停用插件", "Disable plugin"), icon: "power", keys: [], run: () => void this.switchPlugin(plugin, false) }
          : { label: t("启用插件", "Enable plugin"), icon: "power", keys: [], run: () => void this.switchPlugin(plugin, true) },
      );
    }
    if (actions[0]) actions[0] = { ...actions[0], keys: ["↵"] };
    return actions;
  }

  private openPage(id: string): void {
    this.close();
    if (!openSettingPage(this.app, id)) new Notice(t("无法打开这个设置页", "Couldn't open this settings page"));
  }

  // Commands carry their plugin's name in front, so the command list searched by that name shows them.
  private showPluginCommands(plugin: PluginEntry): void {
    this.input.value = plugin.name;
    this.tab = "commands";
    this.filters = [];
    this.drill = null;
    this.update();
    this.input.focus();
  }

  private async switchPlugin(plugin: PluginEntry, on: boolean): Promise<void> {
    const done = await setPluginEnabled(this.app, plugin, on);
    new Notice(done
        ? t(`已${on ? "启用" : "停用"} ${plugin.name}`, `${plugin.name} ${on ? "enabled" : "disabled"}`)
        : t(`无法${on ? "启用" : "停用"} ${plugin.name}`, `Couldn't ${on ? "enable" : "disable"} ${plugin.name}`));
    // Its commands and settings page come and go with it.
    this.hosts = null;
    this.commands = null;
    this.commandIndex = null;
    this.lastSearch = null;
    this.refreshKeepingSelection();
  }

  private commandScope(): boolean {
    return this.tab === "commands" || COMMAND_PREFIX.test(this.input.value.trimStart());
  }

  // The tab shown as current: typing ">" lists commands whichever tab was picked.
  private activeScope(): PanelScope {
    return COMMAND_PREFIX.test(this.input.value.trimStart()) ? "commands" : this.tab;
  }

  private setScope(scope: PanelScope): void {
    // Leaving the command list drops the ">" that put the panel there.
    if (scope !== "commands") this.input.value = this.input.value.trimStart().replace(COMMAND_PREFIX, "");
    this.tab = scope;
    this.drill = null;
    this.update();
  }

  // The circle beside the compact field; hovering or clicking it fans out one card per type but "全部".
  private buildOrb(bar: HTMLElement): void {
    const wrap = createDiv("crisp-search-orb-wrap");
    bar.after(wrap);
    this.orbEl = wrap;
    const orb = wrap.createDiv({ cls: "crisp-search-orb", attr: { role: "button", "aria-label": t("搜索类型", "Search type"), "aria-haspopup": "true" } });
    setIcon(orb, SCOPE_ORB_ICON);
    const tray = wrap.createDiv({ cls: "crisp-search-tray", attr: { role: "menu" } });
    this.scopeList()
      .filter(([scope]) => scope !== "all")
      .forEach(([scope, label], index) => {
        const card = tray.createDiv({ cls: "crisp-search-card", text: label, attr: { role: "menuitemradio", "data-scope": scope } });
        card.style.setProperty("--crisp-search-card-i", String(index));
        card.style.setProperty("--crisp-search-card-tilt", `${CARD_TILTS[index % CARD_TILTS.length]}deg`);
        card.addEventListener("click", () => {
          // Picking the type already in use goes back to all of them.
          this.setScope(this.tab === scope ? "all" : scope);
          this.closeTray(true);
        });
      });
    // The field keeps the caret while the circle and cards are used.
    wrap.addEventListener("mousedown", (evt) => evt.preventDefault());
    wrap.addEventListener("mouseenter", () => this.openTray());
    wrap.addEventListener("mouseleave", () => {
      if (!this.trayPinned) this.closeTray();
    });
    orb.addEventListener("click", () => {
      const pin = !this.trayPinned;
      if (pin) this.openTray();
      else this.closeTray(true);
      this.trayPinned = pin;
    });
  }

  private openTray(): void {
    if (this.trayTimer !== null) window.clearTimeout(this.trayTimer);
    this.trayTimer = null;
    this.orbEl?.addClass("is-open");
  }

  private closeTray(now = false): void {
    if (this.trayTimer !== null) window.clearTimeout(this.trayTimer);
    this.trayTimer = null;
    this.trayPinned = false;
    if (now) this.orbEl?.removeClass("is-open");
    else this.trayTimer = window.setTimeout(() => {
      this.trayTimer = null;
      this.orbEl?.removeClass("is-open");
    }, TRAY_CLOSE_MS);
  }

  // Tab switched the type: show the cards for a moment so the change is seen.
  private peekTray(): void {
    if (this.trayPinned) return;
    this.openTray();
    this.trayTimer = window.setTimeout(() => {
      this.trayTimer = null;
      if (!this.trayPinned && !this.orbEl?.matches(":hover")) this.orbEl?.removeClass("is-open");
    }, TRAY_PEEK_MS);
  }

  // The full panel unrolls down from the field. Run through the Web Animations API, not a CSS animation
  // class: swapping the panel's animation-name restarts the theme's own modal entrance (Still's still-rise
  // fades the panel in again), which shows as a flash. The clip reaches past the sides so the shadow stays.
  private unroll(): void {
    if (activeWindow.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const radius = getComputedStyle(this.modalEl).getPropertyValue("--crisp-search-radius").trim() || "26px";
    const bar = this.modalEl.querySelector<HTMLElement>(".crisp-search-bar")?.offsetHeight ?? 66;
    this.modalEl.animate(
      [
        { clipPath: `inset(-64px -64px calc(100% - ${bar}px) -64px round ${radius})` },
        { clipPath: `inset(-64px -64px -128px -64px round ${radius})` },
      ],
      { duration: UNROLL_MS, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
  }

  // Compact while the field is empty: no words, filters or hit list, and ↓ has not asked for the list.
  private renderCompact(): void {
    if (!this.orbEl) return;
    const compact =
      this.plugin.settings.compactPanel && searchEntitled(this.plugin) && !this.expanded && !this.drill && !this.filters.length && !this.input.value.trim();
    if (compact !== this.compactShown) {
      this.compactShown = compact;
      this.modalEl.toggleClass("is-compact", compact);
      this.input.setAttr("aria-expanded", String(!compact));
      if (!compact) {
        this.closeTray(true);
        this.unroll();
      }
    }
    if (!compact) {
      this.input.placeholder = t("搜索笔记、内容和命令，输入 / 筛选", "Search notes, content and commands; type / to filter");
      return;
    }
    const label = this.scopeList().find(([scope]) => scope === this.tab)?.[1];
    this.input.placeholder = this.tab === "all" || !label ? t("搜索笔记、内容和命令…", "Search notes, content and commands…") : t(`搜索${label}…`, `Search ${label.toLowerCase()}…`);
    this.orbEl.toggleClass("is-filtered", this.tab !== "all");
    for (const card of Array.from(this.orbEl.querySelectorAll<HTMLElement>(".crisp-search-card"))) {
      const on = card.dataset.scope === this.tab;
      card.toggleClass("is-active", on);
      card.setAttr("aria-checked", String(on));
    }
  }

  private renderScopes(): void {
    const active = this.activeScope();
    for (const tab of Array.from(this.scopesEl.children) as HTMLElement[]) {
      const on = tab.dataset.scope === active;
      tab.toggleClass("is-active", on);
      tab.setAttr("aria-selected", String(on));
    }
    this.chipsEl.empty();
    this.filters.forEach((filter, index) => {
      const chip = this.chipsEl.createSpan({ cls: "crisp-search-chip", text: filterLabel(filter) });
      const remove = chip.createSpan({ cls: "crisp-search-chip-remove", attr: { "aria-label": t("移除筛选", "Remove filter") } });
      setIcon(remove, "x");
      remove.addEventListener("click", () => {
        this.filters.splice(index, 1);
        this.update();
        this.input.focus();
      });
    });
  }

  // Finished filter tokens in the field ("#读书 ", "path:raw ") turn into chips; the rest of the text stays.
  private takeFilters(): void {
    if (this.commandScope() || this.composing) return;
    const value = this.input.value;
    const { filters } = splitQuery(value);
    if (!filters.length) return;
    for (const filter of filters) this.addFilter(filter);
    const open = !/\s$/.test(value);
    const tokens = value.split(/\s+/).filter(Boolean);
    const kept = tokens.filter((token, index) => (open && index === tokens.length - 1) || !splitQuery(`${token} `).filters.length);
    this.input.value = kept.join(" ") + (open || !kept.length ? "" : " ");
    const end = this.input.value.length;
    this.input.setSelectionRange(end, end);
  }

  private addFilter(filter: Filter): void {
    const same = (other: Filter) => other.kind === filter.kind && searchText(other.value) === searchText(filter.value);
    if (!this.filters.some(same)) this.filters.push(filter);
  }

  private showFilterMenu(): void {
    const menu = new Menu();
    for (const { kind, label, prefix } of FILTER_KINDS) {
      menu.addItem((menuItem) =>
        menuItem
          .setTitle(label)
          .setIcon(FILTER_ICONS[kind])
          .onClick(() => {
            const caret = this.input.selectionStart ?? this.input.value.length;
            const value = this.input.value;
            this.input.value = value.slice(0, caret) + prefix + value.slice(caret);
            this.input.setSelectionRange(caret + prefix.length, caret + prefix.length);
            this.update();
          }),
      );
    }
    menu.onHide(() => this.input.focus());
    const rect = this.input.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 6 }, this.input.doc);
  }

  private valuesFor(kind: FilterKind): Map<string, number> {
    const cached = this.filterValues[kind];
    if (cached) return cached;
    const counts = new Map<string, number>();
    const bump = (value: string) => counts.set(value, (counts.get(value) ?? 0) + 1);
    if (kind === "tag") {
      const tags = (this.app.metadataCache as unknown as { getTags?: () => Record<string, number> }).getTags?.() ?? {};
      for (const [tag, count] of Object.entries(tags)) counts.set(tag.replace(/^#/, ""), count);
    } else {
      for (const file of this.app.vault.getFiles()) {
        if (this.plugin.isIgnored(file.path)) continue;
        if (kind === "ext") bump(file.extension.toLowerCase());
        // A file counts toward every folder above it.
        else for (let folder = file.parent; folder && !folder.isRoot(); folder = folder.parent) bump(folder.path);
      }
    }
    this.filterValues[kind] = counts;
    return counts;
  }

  private suggestionItems(pending: Filter): SuggestItem[] {
    const section = FILTER_KINDS.find((k) => k.kind === pending.kind)!.label;
    const values = suggestValues(pending.value, this.valuesFor(pending.kind));
    return values.map((value) => ({ type: "suggest", section, kind: pending.kind, value }));
  }

  // Replaces the token being typed with a chip.
  private applySuggestion(item: SuggestItem): void {
    this.addFilter({ kind: item.kind, value: item.value });
    const tokens = this.input.value.replace(/\s+$/, "").split(/\s+/);
    tokens.pop();
    this.input.value = tokens.join(" ") + (tokens.length ? " " : "");
    this.update();
    this.input.focus();
  }

  private forgetQuery(item: QueryItem): void {
    this.plugin.forgetQuery(item.query);
    this.update();
  }

  // Into the note that was being edited when the panel opened; selected text becomes the link's display text.
  private insertLink(item: FileItem): void {
    const context = this.app.workspace.activeEditor;
    const editor = context?.editor;
    this.rememberQuery();
    this.close();
    if (!editor) {
      new Notice(t("没有正在编辑的笔记，无法插入链接", "No note is being edited, so the link can't be inserted"));
      return;
    }
    const selection = editor.getSelection();
    const link = this.app.fileManager.generateMarkdownLink(item.file, context.file?.path ?? "", "", selection || undefined);
    editor.replaceSelection(link);
    editor.focus();
  }

  private copyLink(item: FileItem): void {
    const link = this.app.fileManager.generateMarkdownLink(item.file, "");
    void navigator.clipboard.writeText(link).then(
      () => new Notice(t("已复制链接", "Link copied")),
      () => new Notice(t("复制失败", "Copy failed")),
    );
    this.close();
  }
}
