# xnotes Editor for Visual Studio Code

Viewer and lossless custom editor for `.xnote` and `.xnotes` handwritten notes from the [xnotes Android app](https://github.com/shardulvs/xnotes-android) and [Sponka](https://github.com/NeDDy3z/Sponka) (including n-notes additions).

## Origin & Attribution

This codebase is a Visual Studio Code port derived from **[xnotes-obsidian](https://github.com/NeDDy3z/xnotes-obsidian)** (`v0.1.10`, commit [`0223c32`](https://github.com/NeDDy3z/xnotes-obsidian/commit/0223c3293909d531dbc05956424c6bd7f758d48c)), authored by **Erik Vaněk** and licensed under the Apache License, Version 2.0.

This is an **unofficial community extension** and is not affiliated with or endorsed by `shardulvs` (the creator of `xnotes-android`).

The core `.xnote` archive parser, stroke engine, rich-text flow model/layout, and text/page rendering engine originate from `xnotes-obsidian`. This port wraps them in VS Code's `CustomEditorProvider` and Webview APIs, swaps Obsidian's built-in MathJax and PDF.js loaders for bundled KaTeX and `pdfjs-dist`, adapts styling to VS Code theme variables, adds lossless archive round-tripping (preserving unknown manifest fields and untouched ZIP entries), interactive ink & page editing, automatic file-watcher reload, and keyboard shortcuts. See [NOTICE](NOTICE) for full attribution details and a list of modified vs. unmodified files.

## Features

- **Editing (Milestone 1)**:
  - Pressure-aware **Pen** (`Ballpoint`, `Calligraphy`, `Taper`, `Dashed`) with optional **Neon glow**
  - **Highlighter** with adjustable opacity and inverse/lighten mode for dark paper
  - **Whole-stroke Eraser** (respects locked items and Insert-space cuts; stylus tail button supported)
  - **Add / Delete blank pages** with automatic bookmark index shifting
  - Native VS Code **Save**, **Save As**, **Revert**, **Undo/Redo**, and **Hot Exit Backup**
  - Lossless `.xnote` round-tripping compatible with `xnotes-android` and `Sponka`: unknown manifest/page/item fields, `flow.xml`, `markups.xfdf`, `templates/*.xtemplate`, audio, and `assets/source.pdf` are preserved verbatim (`assets/*` stored uncompressed before deflated `flow.xml` and `manifest.json`)
- **Editing (Milestone 2)**:
  - **Partial / Area Eraser**: cuts strokes cleanly at the eraser circle boundary (both dense stylus strokes and sparse 2-point lines)
  - **Select / Transform**: click or marquee box selection, `Shift+click` multi-select, drag to move, 6 resize handles (`Shift` locks aspect ratio), recolor, duplicate, delete, arrow-key nudge
  - **Shapes**: `Line`, `Arrow`, `Rectangle`, `Ellipse`, `Triangle`, `Axes`, `Number line` with dashed, neon, fill, and `Shift` angle/square snapping
  - **Text & LaTeX Boxes**: inline editor with live KaTeX preview, font family (`Sans`/`Serif`/`Mono`/`Hand`), bold/italic/underline/strike, alignment, and double-click to edit existing boxes
  - **Image Insert & Paste**: toolbar file picker or `Ctrl/Cmd+V` clipboard paste with automatic `assets/image-NNN.<ext>` allocation and full Undo/Redo asset syncing
- **Editing (Milestone 3)**:
  - **Flowing Rich Text (`flow.xml`)**: docked Markdown side panel with live debounced page preview, snippet bar, font/size/margin/color defaults, lossless ODF + `xnotes:*` XML serialization (headings, lists, checkboxes, code blocks, pipe tables, quotes/callouts, links, inline & display LaTeX)
  - **Page & Paper Management**: duplicate pages, reorder pages up/down (with bookmark index shifting), and per-page or document-wide paper color, pattern (`none`/`lines`/`grid`/`dots`), spacing, and ruling color/opacity editor
- **Editing (Milestone 4)**:
  - **Study Tape**: draw `Straight`, `Box`, and `Freehand` tape in `Solid`, `Stripes`, `Dots`, or `Grid` patterns; tap/click in Hand mode (or double-click in Select mode) to peel back to a dashed outline or re-cover (view-only, never saved); erases whole matching `xnotes-android`
  - **Embedded Audio Playback**: faithful audio pill rendering with waveform peaks and click-to-play/seek via a lazy-loading bottom transport bar (play/pause, scrub, `1×`–`2×` speed)
  - **Speed Pen**: fifth pen tip capturing sample timestamps and `speed_scale` with adjustable speed sensitivity
  - **Lasso Selection**: freehand polygon selection mode inside Select tool alongside Marquee Box
  - **Bookmarks Manager**: popover to jump to, add, inline-rename, and delete bookmarks with Undo/Redo
  - **New Blank Note command**: `xnotes: New Blank Note` (`xnotes.newNote`) creating valid writer-67 `.xnote` notebooks in A4, A5, Letter, Legal, Slide 16:9, or Slide 4:3
- Pressure-, speed-, direction-, and taper-shaped strokes (`pen`, `dashed`, `calligraphy`, `speed`, `taper`, `highlighter`, neon) and Insert-space cuts
- Shapes (lines, arrows, rectangles, ellipses, triangles, polygons, polylines, curves, functions, splines, coordinate axes, number lines)
- Embedded images (with rotation, flip, orientation, and cropped parts) and filled vector regions
- Tables and text boxes (including `xnotes-doc:` paperclip links)
- n-notes flowing rich text (`flow.xml`): headings, lists, checkboxes, code blocks, tables, links, and inline/display LaTeX
- LaTeX formula typesetting powered by bundled [KaTeX](https://katex.org/)
- PDF background pages powered by bundled [PDF.js](https://mozilla.github.io/pdf.js/)
- Automatic reload when the `.xnote` file changes on disk while clean (warns without overwriting unsaved edits)

## Controls

| Action | Shortcut / Gesture |
| --- | --- |
| Hand / Pan tool | `V` or `1`, or hold `Space` while drawing (tap audio pill to play/seek, tap tape to peel/cover) |
| Select / Transform tool | `A` or `2` (`Shift` multi-select / aspect lock, Arrows nudge, `Ctrl/Cmd+D` duplicate, `Delete` remove) |
| Lasso selection mode | `L` (toggles Lasso / Marquee inside Select) |
| Pen tool | `P` or `3` (`Ball`, `Callig.`, `Taper`, `Dash`, `Speed`) |
| Highlighter tool | `H` or `4` |
| Eraser tool (whole / area) | `E` or `5` (or stylus tail eraser; takes tape whole) |
| Shape tool | `S` or `6` (hold `Shift` to snap angle / square) |
| Text / LaTeX tool | `T` or `7` (double-click text box to edit, `Ctrl/Cmd+Enter` commit, `Esc` cancel) |
| Study Tape tool | `K` or `8` (tap existing tape to peel/cover) |
| Bookmarks popover | `B` |
| Flowing Text panel | `F` (`Ctrl/Cmd+Enter` to apply draft) |
| Paste image | `Ctrl`/`Cmd` + `V` (or toolbar Insert Image button) |
| Undo / Redo | `Ctrl`/`Cmd` + `Z` / `Ctrl`/`Cmd` + `Shift` + `Z` (or `Y`) |
| Save | `Ctrl`/`Cmd` + `S` (native VS Code Save) |
| Zoom in | `+` button, `Ctrl`/`Cmd` + `=` / `+`, or `Ctrl` + scroll / pinch |
| Zoom out | `-` button, `Ctrl`/`Cmd` + `-`, or `Ctrl` + scroll / pinch |
| Fit page width | `Fit` button or `Ctrl`/`Cmd` + `0` |
| Reset zoom to 100% | Click the zoom percentage label |
| Reload note | `Reload` button (also automatic on external change when clean) |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `xnotes.renderScale` | `1` | Extra resolution multiplier (`1`–`3`) on top of display scaling. Higher is crisper but uses more memory. |

## Installation

### From the Visual Studio Code Marketplace

1. Open the **Extensions** view in VS Code (`Ctrl+Shift+X`).
2. Search for **`xnotes Viewer`** (or `joshua-cislini.xnotes-vscode`).
3. Click **Install**.

You can also open Quick Open (`Ctrl+P`) and run:

```text
ext install joshua-cislini.xnotes-vscode
```

Or install from the command line:

```bash
code --install-extension joshua-cislini.xnotes-vscode
```

### From a `.vsix` package

```bash
code --install-extension xnotes-vscode-0.1.10.vsix
```

Or in VS Code: open the **Extensions** view → click `...` → **Install from VSIX...**.

### Building from source

```bash
npm install
npm run build
npm test
npm run package
```

## Development

To debug in VS Code, open this folder and press `F5` (runs **`Run xnotes Extension`** from `.vscode/launch.json`).

Available scripts:

- `npm run typecheck`: typecheck extension host and webview TypeScript configs
- `npm run build`: typecheck and produce minified production bundles in `dist/`
- `npm run watch`: watch and rebuild extension and webview with inline sourcemaps
- `npm test`: run the smoke test suite (`test/smoke.test.mjs`)
- `npm run package`: build and package a `.vsix` with `@vscode/vsce`

## License & Third-Party Notices

Licensed under the **Apache License, Version 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Original Obsidian plugin: [NeDDy3z/xnotes-obsidian](https://github.com/NeDDy3z/xnotes-obsidian) (Apache-2.0, Erik Vaněk).  
Extension icon (`icon.png`): from [shardulvs/xnotes-android](https://github.com/shardulvs/xnotes-android) (MIT License, used with permission; see [NOTICE](NOTICE)).  
Bundles [fflate](https://github.com/101arrowz/fflate) (MIT), [KaTeX](https://katex.org/) (MIT), and [PDF.js](https://mozilla.github.io/pdf.js/) (Apache-2.0).
