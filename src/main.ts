import { App, Events, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, TFolder, normalizePath, requestUrl } from "obsidian";
import { SyncEngine, TYPE_LABEL, defaultState, normaliseServer, type Http, type SecretPort, type State, type VaultPort } from "./core/engine";
import { DEFAULT_PRINCIPLES_ROOT, safeRoot } from "./core/paths";

/** The code from whatever was pasted: spaces, lower case, surrounding words or a missing hyphen are fine. */
function extractCode(input: string): string | null {
  const up = input.toUpperCase().replace(/[\u2010-\u2015\u2212]/g, "-");
  const m = /(?:^|[^A-Z0-9])([A-HJKMNP-TV-Z2-9]{5})[\s-]?([A-HJKMNP-TV-Z2-9]{5})(?![A-Z0-9])/.exec(` ${up}`);
  return m ? `${m[1]}-${m[2]}` : null;
}

/**
 * Human Behaviour Lab Sync: your field observations arrive in the vault as one Markdown note each.
 * Uses only Obsidian's own APIs (Vault, FileManager, requestUrl, SecretStorage), so it runs on Android, iOS and desktop.
 * Mobile systems suspend Obsidian in the background, so syncing happens when it starts, when you return to it,
 * when the connection comes back, on a timer while it is open, and on demand. Pending notes wait safely on the server.
 */
type Saved = State & { refreshFallback?: string | null };
const SECRET_PREFIX = "hbl-sync-refresh";

export default class HblSyncPlugin extends Plugin {
  data!: Saved;
  engine!: SyncEngine;
  private statusEl: HTMLElement | null = null;

  async onload() {
    this.data = Object.assign(defaultState(), (await this.loadData()) ?? {});
    if (this.data.status === "syncing") this.data.status = this.data.device ? "idle" : "not_connected"; // interrupted last time
    this.engine = new SyncEngine(this.data, this.http(), this.vaultPort(), this.secretPort(), () => this.persist());

    this.addRibbonIcon("refresh-cw", "Sync Human Behaviour Lab", () => this.syncNow(true));
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.syncNow(true) });
    this.addCommand({ id: "retry-failed", name: "Retry failed observations", callback: () => this.run(async () => { await this.engine.retryFailed(); new Notice(this.summary()); }) });
    this.addCommand({ id: "show-status", name: "Show sync status", callback: () => new Notice(this.summary(), 8000) });
    this.addSettingTab(new HblSettingTab(this.app, this));
    if (!Platform.isMobile) { this.statusEl = this.addStatusBarItem(); this.renderStatus(); }

    // When to sync: on start, on return to the app, when back online, and on a timer while active.
    this.app.workspace.onLayoutReady(() => window.setTimeout(() => this.syncIfDue(true), 2500));
    this.registerDomEvent(document, "visibilitychange", () => { if (document.visibilityState === "visible") this.syncIfDue(false); });
    this.registerDomEvent(window, "focus", () => this.syncIfDue(false));
    this.registerDomEvent(window, "online", () => this.syncIfDue(true));
    this.registerInterval(window.setInterval(() => this.syncIfDue(false, true), 60_000));
  }

  /** Automatic triggers: skipped when auto-sync is off, not connected, or a sync ran moments ago. */
  private syncIfDue(force: boolean, timer = false) {
    if (!this.data.auto || !this.engine.connected || document.visibilityState === "hidden") return;
    const last = this.data.lastAttemptAt ? Date.parse(this.data.lastAttemptAt) : 0;
    const gap = timer ? Math.max(1, this.data.intervalMinutes) * 60_000 : force ? 5_000 : 30_000;
    if (Date.now() - last < gap) return;
    void this.engine.sync().then(() => this.refreshUi());
  }

  async syncNow(notify: boolean) {
    if (!this.engine.connected) { new Notice("Human Behaviour Lab: connect this device in the plugin settings first."); return; }
    await this.engine.sync();
    this.refreshUi();
    if (notify) new Notice(this.summary());
  }

  async run(fn: () => Promise<void>) {
    try { await fn(); } catch (e) { new Notice(`Human Behaviour Lab: ${(e as Error).message}`, 8000); }
    this.refreshUi();
  }

  summary(): string {
    const d = this.data, c = d.counts;
    const head = { not_connected: "Not connected", idle: "Connected", syncing: "Syncing…", ok: "Up to date", offline: "Offline: will sync when reconnected", signed_out: "Signed out: pair again", error: "Sync problem" }[d.status];
    const parts = [`Human Behaviour Lab: ${head}`];
    if (c) parts.push(`${c.pending + c.leased} waiting, ${c.failed} failed`);
    if (d.conflicts.length) parts.push(`${d.conflicts.length} edited note${d.conflicts.length > 1 ? "s" : ""} need a decision`);
    if (d.deletions.length) parts.push(`${d.deletions.length} deleted in the app`);
    if (d.status === "error" && d.lastError) parts.push(d.lastError);
    return parts.join(" · ");
  }

  refreshUi() { this.renderStatus(); this.app.workspace.trigger("hbl-sync:changed"); }
  private renderStatus() {
    if (!this.statusEl) return;
    const n = (this.data.counts?.pending ?? 0) + (this.data.counts?.leased ?? 0);
    this.statusEl.setText(this.data.status === "not_connected" ? "" : `HBL ${this.data.status === "ok" ? "✓" : this.data.status === "syncing" ? "…" : this.data.status === "offline" ? "offline" : "!"}${n ? ` ${n}` : ""}`);
    this.statusEl.setAttr("aria-label", this.summary());
  }

  async persist() { await this.saveData(this.data); }

  // ── Adapters ──────────────────────────────────────────────────────────────
  private http(): Http {
    return {
      async request({ method, url, headers, body }) {
        // requestUrl sets Content-Type from contentType; sending it twice can confuse some platforms.
        const { "content-type": ct, ...rest } = headers;
        const r = await requestUrl({ url, method, headers: rest, body, contentType: ct, throw: false });
        let json: unknown = null;
        try { json = r.json; } catch { json = null; }
        return { status: r.status, json };
      },
    };
  }

  /** Refresh credentials live in Obsidian's secret storage (kept on this device), when this Obsidian version has it. */
  private secretPort(): SecretPort {
    const store = (this.app as unknown as { secretStorage?: { getSecret(id: string): string | null; setSecret(id: string, v: string): void } }).secretStorage;
    const id = `${SECRET_PREFIX}-${this.app.vault.getName().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "vault"}`;
    return {
      get: () => (store ? store.getSecret(id) || null : this.data.refreshFallback ?? null),
      set: (v) => { if (store) store.setSecret(id, v ?? ""); else this.data.refreshFallback = v; },
    };
  }
  get secureStorage() { return !!(this.app as unknown as { secretStorage?: unknown }).secretStorage; }

  private vaultPort(): VaultPort {
    const vault = this.app.vault, fm = this.app.fileManager;
    const file = (p: string) => { const f = vault.getAbstractFileByPath(normalizePath(p)); return f instanceof TFile ? f : null; };
    return {
      exists: (p) => !!vault.getAbstractFileByPath(normalizePath(p)),
      read: async (p) => { const f = file(p); return f ? vault.read(f) : null; },
      create: async (p, data) => { await vault.create(normalizePath(p), data); },
      modify: async (p, data) => { const f = file(p); if (!f) throw new Error("The note disappeared before it could be updated."); await vault.modify(f, data); },
      ensureFolder: async (p) => {
        let cur = "";
        for (const seg of normalizePath(p).split("/")) {
          cur = cur ? `${cur}/${seg}` : seg;
          const f = vault.getAbstractFileByPath(cur);
          if (f instanceof TFolder) continue;
          if (f) throw new Error(`“${cur}” is a file, not a folder.`);
          try { await vault.createFolder(cur); } catch { if (!(vault.getAbstractFileByPath(cur) instanceof TFolder)) throw new Error(`Could not create the folder “${cur}”.`); }
        }
      },
      list: (folder) => vault.getMarkdownFiles().filter((f) => f.path.startsWith(normalizePath(folder) + "/")).map((f) => f.path),
      rename: async (from, to) => { const f = file(from); if (!f) throw new Error("The note to keep could not be found."); await fm.renameFile(f, normalizePath(to)); },
      markAsCopy: async (p, uid) => { const f = file(p); if (f) await fm.processFrontMatter(f, (x: Record<string, unknown>) => { x.hbl_copy_of = uid; delete x.id; delete x.hbl_content_hash; }); },
      trash: async (p) => { const f = file(p); if (f) await fm.trashFile(f); },
    };
  }
}

class Confirm extends Modal {
  constructor(app: App, private text: string, private yes: string, private onYes: () => void) { super(app); }
  onOpen() {
    this.contentEl.createEl("p", { text: this.text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText(this.yes).setWarning().onClick(() => { this.close(); this.onYes(); }));
  }
  onClose() { this.contentEl.empty(); }
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

class HblSettingTab extends PluginSettingTab {
  private form = { server: "", code: "", name: "" };
  constructor(app: App, private plugin: HblSyncPlugin) {
    super(app, plugin);
    // Refresh after a sync, but never while you are typing in a field here.
    plugin.registerEvent((app.workspace as unknown as Events).on("hbl-sync:changed", () => { if (this.containerEl.isShown() && !this.containerEl.contains(document.activeElement)) this.display(); }));
  }

  display() {
    const { containerEl: el } = this; const p = this.plugin, d = p.data, e = p.engine;
    el.empty();
    el.addClass("hbl-sync-settings");
    el.createEl("h2", { text: "Human Behaviour Lab" });
    el.createEl("p", { cls: "hbl-muted", text: "Your field observations and personal principles arrive here as one Markdown note each, in separate folders. Human Behaviour Lab stays the source of truth; notes you edit here are never overwritten." });

    // Connection
    const card = el.createDiv({ cls: "hbl-card" });
    const badge = card.createDiv({ cls: `hbl-status hbl-status-${d.status}` });
    badge.setText(p.summary().replace(/^Human Behaviour Lab: /, ""));
    if (e.connected && d.device) {
      new Setting(card).setName("This device").setDesc(`${d.device.name}${d.device.platform ? ` · ${d.device.platform}` : ""} · connected ${when(d.device.pairedAt)}`);
      new Setting(card).setName("Server").setDesc(d.serverUrl);
      new Setting(card).setName("Last successful sync").setDesc(when(d.lastSyncAt));
      new Setting(card).setName("Waiting on the server").setDesc(d.counts ? `${d.counts.pending + d.counts.leased} pending · ${d.counts.failed} failed · ${d.counts.done} synced` : "Unknown until the next sync.");
      if (d.lastError && d.status !== "ok") card.createEl("p", { cls: "hbl-error", text: d.lastError });
      new Setting(card)
        .addButton((b) => b.setButtonText("Sync now").setCta().onClick(async () => { b.setDisabled(true); await p.syncNow(true); }))
        .addButton((b) => b.setButtonText("Retry failed").onClick(() => p.run(() => e.retryFailed())));
      new Setting(card).setName("Disconnect this device").setDesc("Forget the credentials here. Notes already in the vault stay.")
        .addButton((b) => b.setButtonText("Disconnect").onClick(() => p.run(() => e.disconnect())));
      new Setting(card).setName("Revoke this device").setDesc("Also invalidate its credentials on the server, so they can never be used again.")
        .addButton((b) => b.setButtonText("Revoke").setWarning().onClick(() => new Confirm(this.app, "Revoke this device's credentials? You can pair it again with a new code.", "Revoke", () => p.run(() => e.revoke())).open()));
    } else {
      card.createEl("p", { cls: "hbl-muted", text: "In Human Behaviour Lab, open Settings → Obsidian and choose “Create pairing code”. Enter the address and the code here." });
      new Setting(card).setName("Human Behaviour Lab address").setDesc("For example https://your-app.vercel.app")
        .addText((t) => { t.setPlaceholder("https://human-behaviour-lab.vercel.app").setValue(this.form.server || d.serverUrl).onChange((v) => (this.form.server = v)); t.inputEl.setAttr("inputmode", "url"); t.inputEl.setAttr("autocapitalize", "off"); t.inputEl.setAttr("autocorrect", "off"); t.inputEl.setAttr("spellcheck", "false"); });
      new Setting(card).setName("Pairing code").setDesc("Ten characters, valid for ten minutes, usable once.")
        .addText((t) => { t.setPlaceholder("ABCDE-FGHJK").setValue(this.form.code).onChange((v) => (this.form.code = v)); t.inputEl.setAttr("autocapitalize", "characters"); t.inputEl.setAttr("autocorrect", "off"); t.inputEl.setAttr("spellcheck", "false"); });
      new Setting(card).setName("Device name").setDesc("Shown in Human Behaviour Lab so you can tell your devices apart.")
        .addText((t) => t.setPlaceholder(defaultName()).setValue(this.form.name).onChange((v) => (this.form.name = v)));
      new Setting(card).addButton((b) => b.setButtonText("Connect").setCta().onClick(() => p.run(async () => {
        const server = (this.form.server || d.serverUrl).trim();
        if (!normaliseServer(server)) throw new Error("Enter the https:// address of your Human Behaviour Lab, for example https://human-behaviour-lab.vercel.app");
        const code = extractCode(this.form.code);
        if (!code) throw new Error("Paste the pairing code from Human Behaviour Lab (10 letters and digits, like ABCDE-FGHJK).");
        await e.pair(server, code, (this.form.name || defaultName()).trim() || defaultName(), platformName());
        this.form.code = "";
        new Notice("Connected. Syncing your observations…");
        await p.syncNow(true);
      })));
      if (!p.secureStorage) card.createEl("p", { cls: "hbl-muted", text: "This Obsidian version has no secret storage, so the device credential is kept in this plugin's data file. Update Obsidian for device-only storage." });
    }

    // Where and when
    el.createEl("h3", { text: "Notes" });
    new Setting(el).setName("Field observations folder").setDesc(`One note per observation, in year and month folders. Now: ${safeRoot(d.root)}`)
      .addText((t) => t.setValue(d.root).onChange(async (v) => { d.root = v; await p.persist(); }).inputEl.addEventListener("blur", () => { d.root = safeRoot(d.root); void p.persist(); this.display(); }));
    new Setting(el).setName("Personal principles folder").setDesc(`One note per principle. Must be separate from the observations folder. Now: ${safeRoot(d.principlesRoot ?? DEFAULT_PRINCIPLES_ROOT, DEFAULT_PRINCIPLES_ROOT)}`)
      .addText((t) => t.setValue(d.principlesRoot ?? DEFAULT_PRINCIPLES_ROOT).onChange(async (v) => { d.principlesRoot = v; await p.persist(); }).inputEl.addEventListener("blur", () => { d.principlesRoot = safeRoot(d.principlesRoot, DEFAULT_PRINCIPLES_ROOT); void p.persist(); this.display(); }));
    if (!e.foldersValid()) el.createEl("p", { cls: "hbl-error", text: "These two folders overlap. Choose separate folders; syncing waits until they are." });
    new Setting(el).setName("Sync automatically").setDesc("When Obsidian opens, when you return to it, when you are back online, and on a timer while it is open.")
      .addToggle((t) => t.setValue(d.auto).onChange(async (v) => { d.auto = v; await p.persist(); }));
    new Setting(el).setName("Sync interval while open").setDesc(`Every ${d.intervalMinutes} minute${d.intervalMinutes === 1 ? "" : "s"}. Phones pause apps in the background; nothing is lost while paused.`)
      .addSlider((s) => s.setLimits(1, 60, 1).setValue(d.intervalMinutes).setDynamicTooltip().onChange(async (v) => { d.intervalMinutes = v; await p.persist(); }));

    // Decisions
    if (d.conflicts.length) {
      el.createEl("h3", { text: "Edited in Obsidian" });
      el.createEl("p", { cls: "hbl-muted", text: "These notes changed here and in Human Behaviour Lab. Your edits were kept. Choose what to do with each newer version." });
      for (const c of d.conflicts) new Setting(el).setName(c.title).setDesc(`${TYPE_LABEL[c.type ?? "field-observation"]} · ${c.path} · newer version ${c.version}`)
        .addButton((b) => b.setButtonText("Open").onClick(() => { void this.app.workspace.openLinkText(c.path, "", false); }))
        .addButton((b) => b.setButtonText("Keep mine").onClick(() => p.run(() => e.keepLocal(c.uid))))
        .addButton((b) => b.setButtonText("Use app version").setTooltip("Your edited note is kept beside it as “(my edits …)”").onClick(() => p.run(() => e.replaceWithIncoming(c.uid))));
    }
    if (d.deletions.length) {
      el.createEl("h3", { text: "Deleted in Human Behaviour Lab" });
      el.createEl("p", { cls: "hbl-muted", text: "Nothing is removed from your vault without your approval." });
      for (const x of d.deletions) new Setting(el).setName(x.title).setDesc(`${TYPE_LABEL[x.type ?? "field-observation"]} · ${x.path}`)
        .addButton((b) => b.setButtonText("Keep note").onClick(() => p.run(() => e.keepDeleted(x.uid))))
        .addButton((b) => b.setButtonText("Move to trash").setWarning().onClick(() => new Confirm(this.app, `Move “${x.title}” to the trash?`, "Move to trash", () => p.run(() => e.approveDeletion(x.uid))).open()));
    }
  }
}

function platformName() { return Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "Obsidian"; }
function defaultName() { return `Obsidian on ${platformName()}`; }
