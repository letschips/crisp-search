import { AbstractInputSuggest, App, Notice, PluginSettingTab, Setting, TFolder, normalizePath, setIcon } from "obsidian";
import { CRISP_SEARCH_ICON } from "./icon";
import type CrispSearchPlugin from "./main";
import { SORT_ORDERS, isSortOrder } from "./sort";
import { searchEntitled } from "./entitlement";
import { t } from "./i18n";

const AUTHOR_URL = "https://xhslink.cn/m/3MwtKu4822b";

class FolderSuggest extends AbstractInputSuggest<TFolder> {
  constructor(
    app: App,
    private readonly input: HTMLInputElement,
  ) {
    super(app, input);
  }

  getSuggestions(query: string): TFolder[] {
    const lower = query.toLowerCase();
    return this.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder && !file.isRoot() && file.path.toLowerCase().includes(lower))
      .slice(0, 50);
  }

  renderSuggestion(folder: TFolder, el: HTMLElement): void {
    el.setText(folder.path);
  }

  selectSuggestion(folder: TFolder): void {
    this.setValue(folder.path);
    this.input.dispatchEvent(new Event("input"));
    this.close();
  }
}

export class CrispSearchSettingTab extends PluginSettingTab {
  private licenseDraft = "";
  private checking = false;

  constructor(
    app: App,
    private readonly plugin: CrispSearchPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const brandHeader = containerEl.createDiv({ cls: "crisp-brand-header" });
    setIcon(brandHeader.createDiv({ cls: "crisp-brand-logo" }), CRISP_SEARCH_ICON);
    brandHeader.createEl("h2", { text: "Crisp Search" });
    containerEl.createEl("p", { text: t("想找的，一搜就到", "Find what you need in one search"), cls: "crisp-brand-slogan" });
    this.renderLicense(containerEl);
    this.renderSearch(containerEl);
    this.renderAbout(containerEl);
  }

  private renderLicense(containerEl: HTMLElement): void {
    new Setting(containerEl).setName(t("软件授权与激活", "License")).setHeading();
    const plugin = this.plugin;
    const license = plugin.license;
    const status = new Setting(containerEl).setName(t("激活状态", "License status"));
    if (searchEntitled(plugin)) {
      const payload = license.payload;
      const user = payload?.userName || t("Crisp 用户", "Crisp user");
      const expiry = payload?.expiresAt ? t(`到期时间：${String(payload.expiresAt).split("T")[0]}`, `Expires: ${String(payload.expiresAt).split("T")[0]}`) : t("永久授权", "Permanent license");
      status.setDesc(t(`已激活（授权用户：${user} · ${expiry}）`, `Activated (licensed to ${user} · ${expiry})`));
      if (plugin.licenseUnsaved) {
        new Setting(containerEl)
          .setName(t("授权码未保存", "License key not saved"))
          .setDesc(t("授权码没能写入设置文件：本次可以使用，重启后需要重新激活。", "The license key could not be written to the settings file. It works for now, but you'll need to activate again after a restart."))
          .addButton((button) =>
            button.setButtonText(t("重试保存", "Retry saving")).onClick(async () => {
              const saved = await plugin.retrySaveLicense();
              new Notice(saved ? t("授权码已保存", "License key saved") : t("仍然没能写入设置文件", "Still could not write to the settings file"), saved ? undefined : 0);
              this.display();
            }),
          );
      }
      status.addButton((button) =>
        button
          .setButtonText(t("清除授权", "Clear license"))
          .setWarning()
          .onClick(async () => {
            const saved = await plugin.clearLicense();
            this.licenseDraft = "";
            new Notice(
              saved ? t("已清除授权信息", "License cleared") : t("本次运行已清除授权，但没能写入设置文件：重启后授权会恢复。", "License cleared for this session, but the settings file could not be written. It will come back after a restart."),
              saved ? undefined : 0,
            );
            this.display();
          }),
      );
      return;
    }
    status.setDesc(license.reason ? t(`未激活：${license.reason}`, `Not activated: ${license.reason}`) : t("未激活。激活后才能搜索笔记、内容和命令。", "Not activated. Activate to search notes, content and commands."));
    new Setting(containerEl)
      .setName(t("授权码", "License key"))
      .setDesc(t("支持 Crisp Suite 全家桶授权码。启动时会自动继承库内其他 Crisp 插件的授权。", "Crisp Suite license keys work here. On startup, the license from other Crisp plugins in this vault is picked up automatically."))
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder(t("粘贴 Crisp 授权码…", "Paste your Crisp license key…"))
          .setValue(this.licenseDraft)
          .onChange((value) => {
            this.licenseDraft = value.trim();
          });
      })
      .addButton((button) =>
        button
          .setButtonText(this.checking ? t("验证中…", "Verifying…") : t("激活", "Activate"))
          .setCta()
          .setDisabled(this.checking)
          .onClick(async () => {
            const code = this.licenseDraft || plugin.settings.licenseCode;
            if (!code) {
              new Notice(t("请先输入授权码", "Enter a license key first"));
              return;
            }
            this.checking = true;
            this.display();
            try {
              const { result, applied, saved } = await plugin.activate(code);
              if (!applied) return;
              if (!result.valid) {
                new Notice(t(`激活未通过：${result.reason || "未知原因"}`, `Activation failed: ${result.reason || "unknown reason"}`));
                return;
              }
              this.licenseDraft = "";
              new Notice(
                saved
                  ? t(`Crisp Search 激活成功，欢迎使用，${result.payload?.userName || "Crisp 用户"}`, `Crisp Search activated. Welcome, ${result.payload?.userName || "Crisp user"}`)
                  : t("授权验证通过，但没能写入设置文件：本次可以使用，重启后需要重新激活。", "License verified, but the settings file could not be written. It works for now, but you'll need to activate again after a restart."),
                saved ? 4000 : 0,
              );
            } finally {
              this.checking = false;
              this.display();
            }
          }),
      );
  }

  private renderSearch(containerEl: HTMLElement): void {
    const plugin = this.plugin;
    new Setting(containerEl).setName(t("搜索", "Search")).setHeading();
    new Setting(containerEl)
      .setName(t("简约模式", "Compact mode"))
      .setDesc(t("打开时只有一条搜索框，搜索类型收在右边的圆环里；输入内容或按 ↓ 后展开成完整面板。", "Opens as a single search field, with search types in the circle on the right. Type or press ↓ to expand the full panel."))
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.compactPanel).onChange((value) => {
          plugin.settings.compactPanel = value;
          void plugin.saveSettings();
        }),
      );
    new Setting(containerEl)
      .setName(t("结果排序", "Result order"))
      .setDesc(t("笔记名命中的结果始终排在正文命中之前，排序只调整各组内部的先后。面板左下角的菜单按钮里可以临时切换。", "Note name matches always come before content matches; the order only changes ranking within each group. You can switch it temporarily from the menu button at the bottom left of the panel."))
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(SORT_ORDERS)
          .setValue(plugin.settings.sortOrder)
          .onChange((value) => {
            if (!isSortOrder(value)) return;
            plugin.settings.sortOrder = value;
            void plugin.saveSettings();
          }),
      );
    new Setting(containerEl)
      .setName(t("根据使用习惯排序", "Rank by usage"))
      .setDesc(t("记住打开过的笔记和搜索词，常用的排在前面；同一个词打开同一篇两次后，它会列在最前。只存在这台设备上，不随仓库同步。", "Remembers the notes and queries you open and ranks frequent ones first. After you open the same note twice for a query, it is listed first. Stored on this device only and not synced with the vault."))
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.learnUsage).onChange((value) => {
          plugin.settings.learnUsage = value;
          void plugin.saveSettings();
        }),
      )
      .addButton((button) =>
        button.setButtonText(t("清除", "Clear")).onClick(() => {
          void plugin.clearUsage().then(
            () => new Notice(t("已清除使用记录", "Usage history cleared")),
            () => new Notice(t("清除使用记录失败", "Could not clear usage history")),
          );
        }),
      );
    new Setting(containerEl)
      .setName(t("新建笔记位置", "New note location"))
      .setDesc(t("搜索词作为笔记名新建时放在哪个文件夹。留空则跟随 Obsidian「文件与链接」里的新建笔记位置。", "Folder for notes created from a search term. Leave empty to follow the new note location in Obsidian's Files and links settings."))
      .addText((text) => {
        new FolderSuggest(this.app, text.inputEl);
        text
          .setPlaceholder(t("跟随 Obsidian 设置", "Follow Obsidian settings"))
          .setValue(plugin.settings.newNoteFolder)
          .onChange((value) => {
            const trimmed = value.trim();
            plugin.settings.newNoteFolder = trimmed ? normalizePath(trimmed) : "";
            void plugin.saveSettings();
          });
      });
    new Setting(containerEl)
      .setName(t("排除的文件夹", "Excluded folders"))
      .setDesc(t("每行一个文件夹，其中的文件不进入搜索。Obsidian「文件与链接」里排除的文件本来就不会被搜到。离开输入框后重建索引。", "One folder per line; files in them are left out of search. Files excluded in Obsidian's Files and links settings are never searched anyway. The index is rebuilt when you leave the field."))
      .addTextArea((text) => {
        text.inputEl.rows = 4;
        text.setPlaceholder("Sidecar\nraw/inbox").setValue(plugin.settings.excludedFolders.join("\n"));
        text.inputEl.addEventListener("blur", () => {
          const folders = text.getValue().split("\n");
          const before = plugin.settings.excludedFolders.join("\n");
          void plugin.setExcludedFolders(folders).then(() => {
            if (plugin.settings.excludedFolders.join("\n") !== before) new Notice(t("排除列表已更新，索引已重建", "Exclusion list updated and index rebuilt"));
          });
          text.setValue(plugin.settings.excludedFolders.join("\n"));
        });
      });
    new Setting(containerEl)
      .setName(t("最近搜索", "Recent searches"))
      .setDesc(t("打开过结果的搜索词会出现在空白面板里，最多记 10 条。", "Queries that led to an opened result show up in the empty panel, up to 10."))
      .addButton((button) =>
        button.setButtonText(t("清除", "Clear")).onClick(() => {
          plugin.clearQueries();
          new Notice(t("已清除最近搜索", "Recent searches cleared"));
        }),
      );
  }

  private renderAbout(containerEl: HTMLElement): void {
    const card = containerEl.createDiv({ cls: "crisp-search-about" });
    card.createDiv({ cls: "crisp-search-about__title", text: t(`关于 Crisp Search ${this.plugin.manifest.version}`, `About Crisp Search ${this.plugin.manifest.version}`) });
    card.createDiv({
      cls: "crisp-search-about__description",
      text: t("启动器式的搜索面板：搜笔记、正文和命令，中文与拼音优先。", "A launcher-style search panel for notes, content and commands, with Chinese and pinyin matching."),
    });
    const byline = card.createEl("p", { cls: "crisp-search-about__author" });
    byline.createSpan({ text: t("作者：", "Author: ") });
    const link = byline.createEl("a", { cls: "crisp-search-about__author-link", text: t("小红书 letschips", "letschips on Xiaohongshu"), href: AUTHOR_URL });
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
}
