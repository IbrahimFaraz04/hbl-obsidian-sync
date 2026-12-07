# Human Behaviour Lab Sync (Obsidian plugin)

Brings your Human Behaviour Lab **field observations** and **personal principles** into your Obsidian vault, one
Markdown note each, in two separate folders. Built for Obsidian on iPhone first; also works on Android and desktop.

This repository contains only the plugin's code. It holds no data, no credentials and nothing from the app.

## Install on iPhone (no computer needed)

1. In Obsidian on the iPhone: **Settings → Community plugins** → turn on community plugins → **Browse** → search
   **BRAT** → Install → Enable.
2. **Settings → BRAT → Add beta plugin** → enter `IbrahimFaraz04/hbl-obsidian-sync` → Add plugin.
3. **Settings → Community plugins** → enable **Human Behaviour Lab Sync**.
4. In Human Behaviour Lab (Safari): **Settings → Obsidian → Create pairing code**.
5. In Obsidian: **Settings → Human Behaviour Lab Sync** → the app's https:// address, the code, a device name → **Connect**.

BRAT keeps the plugin updated from this repository's releases.

## How it works

- The app keeps a durable, versioned queue. The plugin collects due items over HTTPS with its own device credentials and writes them with Obsidian's Vault API. Only after a note is written does it acknowledge the item.
- It syncs when Obsidian opens, when you return to it, when you're back online, every few minutes while it's open, and on **Sync now**. iOS pauses Obsidian in the background, and nothing is lost while it's paused.
- Field observations go to `Human Behaviour Lab/01 - Field Observations/YEAR/MONTH/` and personal principles to `Human Behaviour Lab/02 - Personal Principles/`. Both folders can be changed, but they must stay separate.
- A note you edit in Obsidian is never overwritten: you choose what happens. Nothing is deleted without your approval. Archived principles stay, marked `status: archived`.
- It uses no Node.js or Electron APIs: only `requestUrl`, `Vault`, `FileManager`, `SecretStorage`, `Platform`.

## Build

```
npm ci && node esbuild.config.mjs   # dist/main.js, manifest.json, styles.css
```
Releases are built by GitHub Actions when a version tag is pushed (`git tag 1.1.0 && git push --tags`).
