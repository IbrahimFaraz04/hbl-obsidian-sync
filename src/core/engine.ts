import { DEFAULT_PRINCIPLES_ROOT, DEFAULT_ROOT, datedFolder, frontmatterId, frontmatterType, isInside, overlaps, reseal, safeRoot, safeSegment, untouched } from "./paths";

/**
 * The sync engine, independent of Obsidian so it can be tested against the real server code.
 * Human Behaviour Lab is the source of truth; notes flow one way into the vault. A note you edited in Obsidian
 * is never overwritten: it becomes a conflict for you to resolve. Nothing is ever deleted without your approval.
 */
export type HttpResponse = { status: number; json: unknown };
export interface Http { request(r: { method: "GET" | "POST"; url: string; headers: Record<string, string>; body?: string }): Promise<HttpResponse> }
export interface VaultPort {
  exists(path: string): boolean;
  read(path: string): Promise<string | null>;
  create(path: string, data: string): Promise<void>;
  modify(path: string, data: string): Promise<void>;
  ensureFolder(path: string): Promise<void>;
  /** Markdown files under a folder, recursively. */
  list(folder: string): string[];
  rename(from: string, to: string): Promise<void>;
  /** Remove the observation id from a kept copy's frontmatter, so it is never mistaken for the synced note. */
  markAsCopy(path: string, uid: string): Promise<void>;
  trash(path: string): Promise<void>;
}
export interface SecretPort { get(): string | null; set(value: string | null): void }

/** The two content types, and the destination each must go to. Checked again here, whatever the server says. */
export const CONTENT_TYPES = { "field-observation": "field-observations", "personal-principle": "personal-principles" } as const;
export type ContentType = keyof typeof CONTENT_TYPES;
export const TYPE_LABEL: Record<ContentType, string> = { "field-observation": "Field observation", "personal-principle": "Personal principle" };

export type Job = {
  uid: string; version: number; kind: "upsert" | "delete"; title: string; lastPath: string | null;
  contentType?: ContentType; destination?: string; related?: { uid: string; title: string }[];
  note?: { markdown: string; hash: string; fileName: string; observedAt: string; format: number };
};
export type Conflict = { uid: string; version: number; title: string; path: string; incoming: string; at: string; type?: ContentType };
export type Deletion = { uid: string; version: number; title: string; path: string; at: string; type?: ContentType };
/** For principles: the server's note (with link placeholders) and the observations not yet in the vault. */
export type NoteRecord = { path: string; version: number; type?: ContentType; template?: string; pending?: string[] };
export type Counts = { pending: number; leased: number; failed: number; conflict: number; done: number; total: number };
export type SyncStatus = "not_connected" | "idle" | "syncing" | "ok" | "offline" | "signed_out" | "error";

export type State = {
  serverUrl: string; root: string; principlesRoot: string; auto: boolean; intervalMinutes: number;
  device: { id: number; name: string; platform: string; pairedAt: string } | null;
  notes: Record<string, NoteRecord>;
  conflicts: Conflict[]; deletions: Deletion[];
  lastSyncAt: string | null; lastAttemptAt: string | null; lastError: string | null; status: SyncStatus; counts: Counts | null;
};
export const defaultState = (): State => ({
  serverUrl: "", root: DEFAULT_ROOT, principlesRoot: DEFAULT_PRINCIPLES_ROOT, auto: true, intervalMinutes: 5,
  device: null, notes: {}, conflicts: [], deletions: [], lastSyncAt: null, lastAttemptAt: null, lastError: null, status: "not_connected", counts: null,
});

export class AuthError extends Error {}
export class NetworkError extends Error {}

/** Server URLs must be HTTPS (plain HTTP only for this computer, for development). */
export function normaliseServer(url: string): string | null {
  try {
    const u = new URL(url.trim());
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
    if (u.username || u.password) return null;
    return `${u.protocol}//${u.host}`;
  } catch { return null; }
}

export class SyncEngine {
  private access: { token: string; exp: number } | null = null;
  private running: Promise<void> | null = null;
  /** id → path for notes in each destination folder, built once per sync when needed. */
  private index = new Map<string, Map<string, string>>();
  constructor(public state: State, private http: Http, private vault: VaultPort, private secret: SecretPort, private save: () => Promise<void>, private now = () => new Date()) {}

  get connected() { return !!this.state.device && !!this.secret.get(); }

  // ── Connection ────────────────────────────────────────────────────────────
  async pair(serverUrl: string, code: string, deviceName: string, platform: string) {
    const server = normaliseServer(serverUrl);
    if (!server) throw new Error("Use the full https:// address of your Human Behaviour Lab.");
    const r = await this.call("POST", `${server}/api/obsidian/pair`, { code, deviceName, platform }, false);
    if (r.status !== 201) throw new Error(errorText(r, "Pairing failed."));
    const t = r.json as { deviceId: number; accessToken: string; accessExpiresAt: string; refreshToken: string };
    this.state.serverUrl = server;
    this.state.device = { id: t.deviceId, name: deviceName, platform, pairedAt: this.now().toISOString() };
    this.secret.set(t.refreshToken);
    this.access = { token: t.accessToken, exp: Date.parse(t.accessExpiresAt) };
    this.state.status = "idle"; this.state.lastError = null;
    await this.save();
  }

  /** Forget this device's credentials locally (the notes in the vault stay). */
  async disconnect() {
    this.secret.set(null); this.access = null;
    this.state.device = null; this.state.status = "not_connected"; this.state.counts = null;
    await this.save();
  }

  /** Revoke the credentials on the server, then forget them here. */
  async revoke() {
    try { await this.authed("POST", "/api/obsidian/revoke", {}); } catch (e) { if (!(e instanceof AuthError)) throw e; }
    await this.disconnect();
  }

  // ── Sync ──────────────────────────────────────────────────────────────────
  /** One sync at a time; a second call while one runs waits for it instead of starting another. */
  sync(): Promise<void> {
    if (!this.running) this.running = this.runSync().finally(() => { this.running = null; });
    return this.running;
  }

  private async runSync() {
    if (!this.connected) { this.state.status = "not_connected"; return; }
    this.state.status = "syncing"; this.state.lastAttemptAt = this.now().toISOString(); this.index.clear();
    try {
      for (let round = 0; round < 20; round++) {
        const r = await this.authed("POST", "/api/obsidian/jobs?limit=20", {});
        const jobs = (r.json as { jobs: Job[] }).jobs ?? [];
        if (!jobs.length) break;
        const acks: { uid: string; version: number; result: string; path: string | null }[] = [];
        for (const job of jobs) {
          try { acks.push(await this.process(job)); }
          catch (e) {
            if (e instanceof AuthError || e instanceof NetworkError) throw e;
            await this.authed("POST", "/api/obsidian/fail", { uid: job.uid, version: job.version, error: String((e as Error).message ?? e).slice(0, 200) }).catch(() => {});
          }
        }
        if (acks.length) await this.authed("POST", "/api/obsidian/ack", { acks });
        await this.save(); // record progress after every batch, so an interruption loses nothing
      }
      await this.resolvePendingLinks();
      await this.refreshStatus();
      this.state.status = "ok"; this.state.lastError = null; this.state.lastSyncAt = this.now().toISOString();
    } catch (e) {
      if (e instanceof AuthError) { this.state.status = "signed_out"; this.state.lastError = e.message; this.access = null; }
      else if (e instanceof NetworkError) { this.state.status = "offline"; this.state.lastError = "Cannot reach Human Behaviour Lab. Pending notes wait on the server until the next sync."; }
      else { this.state.status = "error"; this.state.lastError = String((e as Error).message ?? e).slice(0, 300); }
    } finally { await this.save(); }
  }

  async refreshStatus() {
    const r = await this.authed("GET", "/api/obsidian/status");
    this.state.counts = (r.json as { counts: Counts }).counts;
  }

  /** Ask the server to retry everything that failed, then sync. */
  async retryFailed() {
    await this.authed("POST", "/api/obsidian/retry", {});
    await this.sync();
  }

  // ── One job ───────────────────────────────────────────────────────────────
  private root(type: ContentType = "field-observation") {
    return type === "personal-principle" ? safeRoot(this.state.principlesRoot ?? DEFAULT_PRINCIPLES_ROOT, DEFAULT_PRINCIPLES_ROOT) : safeRoot(this.state.root, DEFAULT_ROOT);
  }
  /** The folders must be separate, or a note of one type could land among the other's. */
  foldersValid() { return !overlaps(this.root("field-observation"), this.root("personal-principle")); }

  /** Where this item's note already is, if anywhere: our record, the server's, or a scan of its own folder by id and type. */
  private async locate(uid: string, lastPath: string | null, type: ContentType): Promise<string | null> {
    const root = this.root(type);
    const ours = (md: string | null) => md != null && frontmatterId(md) === uid && (frontmatterType(md) ?? "field-observation") === type;
    for (const p of [this.state.notes[uid]?.path, lastPath]) {
      if (p && isInside(root, p) && this.vault.exists(p) && ours(await this.vault.read(p))) return p;
    }
    // Not where we expected it (first sync on this device, or the plugin's records were lost): find it by id.
    let idx = this.index.get(root);
    if (!idx) {
      idx = new Map();
      for (const p of this.vault.list(root)) { const md = await this.vault.read(p); const id = md != null ? frontmatterId(md) : null; if (id && !idx.has(id) && (frontmatterType(md!) ?? "field-observation") === type) idx.set(id, p); }
      this.index.set(root, idx);
    }
    const p = idx.get(uid);
    return p && this.vault.exists(p) ? p : null;
  }

  /** The vault path of an observation's note, if it is here (for links from principles). */
  private async observationPath(uid: string): Promise<string | null> {
    const known = this.state.notes[uid];
    if (known && (known.type ?? "field-observation") === "field-observation" && this.vault.exists(known.path)) return known.path;
    return this.locate(uid, null, "field-observation");
  }

  /** Turn a principle's link placeholders into Obsidian links where the observation's note exists; the rest stay pending. */
  private async linkPrinciple(template: string): Promise<{ markdown: string; pending: string[] }> {
    const pending: string[] = [];
    const lines = await Promise.all(template.split("\n").map(async (line) => {
      const m = /^- <!--hbl-obs:([0-9a-f-]{36})--> (.*)$/.exec(line);
      if (!m) return line;
      const title = m[2].replace(/[[\]|#^]/g, " ").replace(/\s+/g, " ").trim() || "Observation";
      const path = await this.observationPath(m[1]);
      if (path) return `- [[${path.replace(/\.md$/, "")}|${title}]]`;
      pending.push(m[1]);
      return `- ${title} _(link appears when this observation's note arrives)_`;
    }));
    const joined = lines.join("\n");
    return { markdown: pending.length || joined !== template ? reseal(joined) : template, pending };
  }

  /** After a sync: principles waiting for an observation's note get their links once it has arrived (if you haven't edited them). */
  private async resolvePendingLinks() {
    for (const [uid, rec] of Object.entries(this.state.notes)) {
      if (rec.type !== "personal-principle" || !rec.pending?.length || !rec.template) continue;
      const still: string[] = [];
      for (const o of rec.pending) if (!(await this.observationPath(o))) still.push(o);
      if (still.length === rec.pending.length) continue;
      if (!this.vault.exists(rec.path)) continue;
      const cur = await this.vault.read(rec.path);
      if (cur == null || !untouched(cur) || frontmatterId(cur) !== uid) continue;
      const { markdown, pending } = await this.linkPrinciple(rec.template);
      if (markdown !== cur) await this.vault.modify(rec.path, markdown);
      rec.pending = pending;
    }
  }

  private async process(job: Job): Promise<{ uid: string; version: number; result: string; path: string | null }> {
    if (!/^[0-9a-f-]{36}$/.test(job.uid)) throw new Error("Invalid item id.");
    const type: ContentType = job.contentType ?? "field-observation";
    if (!(type in CONTENT_TYPES) || (job.destination !== undefined && job.destination !== CONTENT_TYPES[type])) throw new Error("Refused: the content type and its destination do not match.");
    if (!this.foldersValid()) throw new Error("The observations and principles folders overlap. Choose separate folders in the plugin settings.");
    if (job.kind === "delete") {
      const path = await this.locate(job.uid, job.lastPath, type);
      if (path && !this.state.deletions.some((d) => d.uid === job.uid)) this.state.deletions.push({ uid: job.uid, version: job.version, title: job.title, path, at: this.now().toISOString(), type });
      return { uid: job.uid, version: job.version, result: "deletion_noted", path };
    }
    const note = job.note;
    if (!note || typeof note.markdown !== "string" || note.markdown.length > 2_000_000) throw new Error("The note was missing or too large.");
    if ((frontmatterType(note.markdown) ?? "field-observation") !== type || frontmatterId(note.markdown) !== job.uid) throw new Error("Refused: the note does not match its job.");
    const linked = type === "personal-principle" ? await this.linkPrinciple(note.markdown) : { markdown: note.markdown, pending: [] as string[] };
    const markdown = linked.markdown;
    const root = this.root(type);
    const existing = await this.locate(job.uid, job.lastPath, type);
    if (existing) {
      const cur = (await this.vault.read(existing)) ?? "";
      if (cur === markdown) { this.record(job, existing, type, note.markdown, linked.pending); return { uid: job.uid, version: job.version, result: "unchanged", path: existing }; }
      if (untouched(cur)) { await this.vault.modify(existing, markdown); this.record(job, existing, type, note.markdown, linked.pending); this.dropConflict(job.uid); return { uid: job.uid, version: job.version, result: "written", path: existing }; }
      // Edited in Obsidian: keep the file exactly as it is and hold the new version for you to decide.
      this.dropConflict(job.uid);
      this.state.conflicts.push({ uid: job.uid, version: job.version, title: job.title, path: existing, incoming: markdown, at: this.now().toISOString(), type });
      return { uid: job.uid, version: job.version, result: "conflict", path: existing };
    }
    // Observations go into year/month folders; principles sit directly in their own folder.
    const folder = type === "personal-principle" ? root : datedFolder(root, note.observedAt);
    const base = safeSegment(note.fileName, `${type === "personal-principle" ? "Principle" : "Observation"} ${job.uid.slice(0, 8)}`);
    let path = `${folder}/${base}.md`;
    for (let i = 2; this.vault.exists(path); i++) {
      if (i > 99) throw new Error("Too many notes share this title.");
      path = `${folder}/${base} (${i}).md`;
    }
    if (!isInside(root, path)) throw new Error("Refused to write outside the destination folder.");
    await this.vault.ensureFolder(folder);
    await this.vault.create(path, markdown);
    this.record(job, path, type, note.markdown, linked.pending);
    return { uid: job.uid, version: job.version, result: "written", path };
  }

  private record(job: Job, path: string, type: ContentType, template: string, pending: string[]) {
    this.state.notes[job.uid] = type === "personal-principle" ? { path, version: job.version, type, template, pending } : { path, version: job.version, type };
    this.index.get(this.root(type))?.set(job.uid, path);
  }
  private dropConflict(uid: string) { this.state.conflicts = this.state.conflicts.filter((c) => c.uid !== uid); }

  // ── Your decisions ────────────────────────────────────────────────────────
  /** Keep your edited note; the newer Human Behaviour Lab version is set aside (it is still in the app). */
  async keepLocal(uid: string) {
    const c = this.state.conflicts.find((x) => x.uid === uid);
    if (!c) return;
    await this.authed("POST", "/api/obsidian/resolve", { uid, version: c.version, resolution: "kept_local" });
    this.dropConflict(uid); await this.save();
  }

  /** Use the Human Behaviour Lab version. Your edited note is kept beside it as "(my edits …)", never discarded. */
  async replaceWithIncoming(uid: string) {
    const c = this.state.conflicts.find((x) => x.uid === uid);
    if (!c || !isInside(this.root(c.type ?? "field-observation"), c.path)) return;
    const stem = c.path.replace(/\.md$/, "");
    let copy = `${stem} (my edits ${this.now().toISOString().slice(0, 10)}).md`;
    for (let i = 2; this.vault.exists(copy); i++) copy = `${stem} (my edits ${this.now().toISOString().slice(0, 10)} ${i}).md`;
    await this.vault.rename(c.path, copy);
    await this.vault.markAsCopy(copy, uid);
    await this.vault.create(c.path, c.incoming);
    this.state.notes[uid] = { ...this.state.notes[uid], path: c.path, version: c.version, type: c.type ?? "field-observation" };
    await this.authed("POST", "/api/obsidian/resolve", { uid, version: c.version, resolution: "replaced" });
    this.dropConflict(uid); await this.save();
  }

  /** Deleted in Human Behaviour Lab and you approved removing it here: move the note to the trash. */
  async approveDeletion(uid: string) {
    const d = this.state.deletions.find((x) => x.uid === uid);
    if (!d) return;
    if (isInside(this.root(d.type ?? "field-observation"), d.path) && this.vault.exists(d.path)) {
      const md = await this.vault.read(d.path);
      if (md != null && frontmatterId(md) === uid) await this.vault.trash(d.path);
    }
    this.state.deletions = this.state.deletions.filter((x) => x.uid !== uid);
    delete this.state.notes[uid];
    await this.save();
  }
  async keepDeleted(uid: string) { this.state.deletions = this.state.deletions.filter((x) => x.uid !== uid); delete this.state.notes[uid]; await this.save(); }

  // ── HTTP with tokens ──────────────────────────────────────────────────────
  private async call(method: "GET" | "POST", url: string, body: unknown, auth: boolean): Promise<HttpResponse> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth && this.access) headers.authorization = `Bearer ${this.access.token}`;
    try { return await this.http.request({ method, url, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch { throw new NetworkError("network"); }
  }

  private async ensureAccess(force = false) {
    if (!force && this.access && this.access.exp - Date.now() > 60_000) return;
    const refresh = this.secret.get();
    if (!refresh) throw new AuthError("This device is not connected. Pair it again in the plugin settings.");
    const r = await this.call("POST", `${this.state.serverUrl}/api/obsidian/token`, { refreshToken: refresh }, false);
    if (r.status === 401) { this.secret.set(null); throw new AuthError(errorText(r, "Signed out. Pair this device again.")); }
    if (r.status >= 500 || r.status === 429) throw new NetworkError("unavailable");
    if (r.status !== 200) throw new Error(errorText(r, "Sign-in failed."));
    const t = r.json as { accessToken: string; accessExpiresAt: string; refreshToken: string };
    this.secret.set(t.refreshToken); // rotated: the old one no longer works
    this.access = { token: t.accessToken, exp: Date.parse(t.accessExpiresAt) };
  }

  private async authed(method: "GET" | "POST", path: string, body?: unknown): Promise<HttpResponse> {
    await this.ensureAccess();
    let r = await this.call(method, this.state.serverUrl + path, body, true);
    if (r.status === 401) { await this.ensureAccess(true); r = await this.call(method, this.state.serverUrl + path, body, true); }
    if (r.status === 401) throw new AuthError(errorText(r, "Signed out."));
    if (r.status >= 500 || r.status === 429) throw new NetworkError("unavailable");
    if (r.status >= 400) throw new Error(errorText(r, `Request refused (${r.status}).`));
    return r;
  }
}

function errorText(r: HttpResponse, fallback: string) {
  const e = (r.json as { error?: unknown } | null)?.error;
  return typeof e === "string" ? e.slice(0, 300) : fallback;
}
