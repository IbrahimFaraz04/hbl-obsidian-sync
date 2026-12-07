import { sha256Hex } from "./sha256";

/**
 * Everything the plugin writes stays inside the destination folder. Paths from the server are never trusted:
 * the plugin builds every path itself from sanitised segments and checks the result before writing.
 */
export const HASH_KEY = "hbl_content_hash";
export const DEFAULT_ROOT = "Human Behaviour Lab/01 - Field Observations";
export const DEFAULT_PRINCIPLES_ROOT = "Human Behaviour Lab/02 - Personal Principles";

/** One safe path segment: no separators, no control characters, no characters Windows, iOS or Android reject. */
export function safeSegment(s: string, fallback: string): string {
  let x = s.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim();
  x = x.replace(/^[.\s]+|[.\s]+$/g, "");
  if ([...x].length > 80) x = [...x].slice(0, 80).join("").trim();
  if (!x || x === "." || x === ".." || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(x)) x = fallback;
  return x;
}

/** The destination folder from settings: relative, no "..", no hidden config folder, each segment sanitised. */
export function safeRoot(root: string, fallback = DEFAULT_ROOT): string {
  const parts = root.replace(/\\/g, "/").split("/").map((p) => p.trim()).filter((p) => p && p !== ".");
  if (!parts.length || parts.some((p) => p === "..")) return fallback;
  const clean = parts.map((p, i) => safeSegment(p, i === 0 ? "Human Behaviour Lab" : "Notes"));
  if (clean[0].startsWith(".")) return fallback;
  return clean.join("/");
}

/** Two destination folders must be separate: neither the same nor one inside the other. */
export function overlaps(a: string, b: string) { return a === b || a.startsWith(b + "/") || b.startsWith(a + "/"); }

/** The content type a note declares in its frontmatter. */
export function frontmatterType(md: string): string | null {
  if (!md.startsWith("---\n")) return null;
  const end = md.indexOf("\n---\n", 4);
  const m = /^content_type: "([a-z-]+)"$/m.exec(end < 0 ? "" : md.slice(0, end));
  return m ? m[1] : null;
}

/** Replace the hash line with the hash of the note as it now stands (after the plugin resolved links in it). */
export function reseal(md: string): string {
  const body = withoutHashLine(md);
  const h = sha256Hex(body);
  const end = body.indexOf("\n---\n", 4);
  return end < 0 ? md : `${body.slice(0, end)}\n${HASH_KEY}: "${h}"${body.slice(end)}`;
}

export function isInside(root: string, path: string): boolean {
  const r = root;
  return path.startsWith(r + "/") && !path.split("/").some((p) => p === ".." || p === "." || p === "");
}

/** Year and month folders from the observation's date, in this device's own time zone. */
export function datedFolder(root: string, observedAt: string): string {
  const d = new Date(observedAt);
  if (Number.isNaN(d.getTime())) return `${safeRoot(root)}/Undated`;
  return `${safeRoot(root)}/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Remove the hash line from the frontmatter only; the server computed the hash the same way. */
export function withoutHashLine(md: string): string {
  if (!md.startsWith("---\n")) return md;
  const end = md.indexOf("\n---\n", 4);
  if (end < 0) return md;
  return md.slice(0, end).split("\n").filter((l) => !l.startsWith(`${HASH_KEY}:`)).join("\n") + md.slice(end);
}
/** The hash a note claims for itself, if any. */
export function embeddedHash(md: string): string | null {
  if (!md.startsWith("---\n")) return null;
  const end = md.indexOf("\n---\n", 4);
  const fm = end < 0 ? "" : md.slice(0, end);
  const m = new RegExp(`^${HASH_KEY}: "([0-9a-f]{64})"$`, "m").exec(fm);
  return m ? m[1] : null;
}
/** Unchanged since the plugin wrote it: the note still matches the hash it carries. */
export function untouched(md: string): boolean {
  const h = embeddedHash(md.replace(/\r\n/g, "\n"));
  return !!h && sha256Hex(withoutHashLine(md.replace(/\r\n/g, "\n"))) === h;
}
/** The observation id in a note's frontmatter (for finding notes again if the plugin's own records are lost). */
export function frontmatterId(md: string): string | null {
  if (!md.startsWith("---\n")) return null;
  const end = md.indexOf("\n---\n", 4);
  const m = /^id: "([0-9a-f-]{36})"$/m.exec(end < 0 ? "" : md.slice(0, end));
  return m ? m[1] : null;
}
