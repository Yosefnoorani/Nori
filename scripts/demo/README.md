# Regenerating the Verlo demo

The generator renders each frame deterministically in a separate headless Chrome instance. It runs the actual Verlo CLI against a temporary copy of [`invoices.verlo`](invoices.verlo), records the compiler diagnostics, applies `verlo fix`, and records the successful check. Generation fails if the original program does not fail with the expected tenant-isolation error or the corrected program does not pass.

Requirements: Node.js 22 or later, Google Chrome or Chromium, and FFmpeg with libx264. No additional npm dependencies are required. Inter and JetBrains Mono are used when installed, with system font fallbacks.

From the repository root:

```bash
npm run build:core
npm run build -w @verlo/cli
node scripts/demo/generate.mjs
```

This replaces `assets/verlo-demo.mp4` (1280×720, 30 fps) and `assets/verlo-demo.gif` (960×540, 20 fps).

To preview the scene without encoding:

```bash
node scripts/demo/generate.mjs --preview-only --stills /tmp/verlo-demo-stills
```

Options:

- `--out-dir DIR`: write media to another directory.
- `--stills DIR`: also save representative PNG frames.
- `--preview-only`: skip video encoding.
- `CHROME_PATH` and `FFMPEG_PATH`: override executable locations.
- `VERLO_DEMO_CHROME_NO_SANDBOX=1`: disable the Chrome sandbox in environments where it cannot start otherwise.
