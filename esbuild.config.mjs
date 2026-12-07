import esbuild from "esbuild";
import fs from "node:fs";
// Browser platform, no Node built-ins: the same bundle runs on Android, iOS and desktop.
await esbuild.build({
  entryPoints: ["src/main.ts"], bundle: true, format: "cjs", platform: "browser", target: "es2020",
  external: ["obsidian"], outfile: "dist/main.js", minify: true, sourcemap: false, legalComments: "none", logLevel: "info",
});
fs.copyFileSync("manifest.json", "dist/manifest.json");
fs.copyFileSync("styles.css", "dist/styles.css");
