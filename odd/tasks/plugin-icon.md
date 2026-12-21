# Ship the pi-gentle-weave plugin icon

Feature: `plugin-icon`. Branch `feat/plugin-icon`, base `main`.

## Specs

- **S1** — Produce the plugin icon at `docs/public/brand/icon-256.png` (256 px PNG, Gentle family palette: neon pink on the dark plate) so Gentle Hub reads it as the listing icon, and put it at the top of `README.md` as a centered header. User: "quiero genera un icono para este plugin p
<!-- Gentle Hub listing icon: <img src="docs/public/brand/icon-256.png" alt="kunshi"> -->
<h1 align="center">
  <img src="docs/public/brand/logo-light.svg#gh-light-mode-only" alt="kunshi" width="320">
  <img src="docs/public/brand/logo-dark.svg#gh-dark-mode-only" alt="kunshi" width="320">
</h1>

iria al inicio del readme creo para que lo tome gentle hub."
- **S2** — The mark tells what the plugin adds to Gentle Shell, designed after reading this project and `/home/jona/dev/upstream/gentle-shell`. User: "pero primnero revisa todo el proyecto para entenderlo y disenar un logo apropiado, esto este disenado para gentle shell puedes revisarlo igual para ver que le ofrece /home/jona/dev/upstream/gentle-shell , que le agrega a gentle shell"
- **S3** — Ship the chosen direction: the interlaced loop (trefoil knot, one continuous neon thread woven over/under itself three times). User: selected "01 — Interlaced loop (nudo tejido)".

- **S4** — Store the three terminal captures under `assets/screenshots/` (as HD as the source allows) and use each in its feature document and/or the README. User: "agrega a assets aca esas captura, podrias hacer mejorarlas o generalas mas hd. Y usalas en sus respectibvas feactures o hasta en el readme."
- **S5** — Add the generated demo video to the repository and reference it at the top of the README after the logo and first paragraph, where it best explains what the plugin is. User: "/home/jona/dev/apps/OpenMontage/projects/pi-gentle-weave-video/weave/renders/weave.mp4 tambien genere ese video, agregalo igual, diria que en el reademe al inicio tras el logo o primer parrafo? donde calze mejor, explica que es el plugin"
- **S6** — Put the README logo on the left of the title, applying the review comment visible in the `/files` capture. User: "pon el logo a la izquierda" (comment on `README.md` in the `/files` screenshot).
- **S7** — The README embeds the demo as an autoplaying animated GIF like gentle-shell and gentle-ai do, not as a poster image; the full-resolution MP4 stays linked. User: "no entendi [Image#4] pusiste una imagen en vez del video directo? gentle ai tiene video en su readme se puede /home/jona/dev/upstream/gentle-ai".
- **S8** — Add the `/workspace` panel capture alongside the others, in `assets/screenshots/`, the README and the workspace-panels feature doc. User: "[Image#5] falto esa screenshot de panel workspace igual".

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Write `docs/public/brand/icon.svg` and render `docs/public/brand/icon-256.png` (256x256) | S1-S3 | inline | 2a6ea01 |
| T2 | Center the icon at the top of `README.md` with the Gentle Hub listing comment | S1 | inline | 2a6ea01 |
| T3 | Add `assets/screenshots/` (odd-panel.jpg, files-panel.png, pr-strategy-panel.png) and `assets/video/` (weave-demo.mp4, weave-demo-poster.png) | S4-S5 | inline | this commit |
| T4 | README header with the logo left of the title, demo video block after the intro, `/odd` capture in the panels section | S1, S5, S6 | inline | this commit |
| T5 | Use the captures in `docs/features/workspace-panels/README.md` and `docs/features/pr-publishing/README.md` | S4 | inline | this commit |
| T6 | Replace the poster with `assets/video/weave-demo.gif` (900x506, 8 fps) embedded directly in the README, keep the MP4 linked | S7 | inline | this commit |
| T7 | Add `assets/screenshots/workspace-panel.png` and use it in the README and workspace-panels doc | S8 | inline | this commit |

## Log

- **L1** (user): "quiero genera un icono para este plugin p

<!-- Gentle Hub listing icon: <img src="docs/public/brand/icon-256.png" alt="kunshi"> -->
<h1 align="center">
  <img src="docs/public/brand/logo-light.svg#gh-light-mode-only" alt="kunshi" width="320">
  <img src="docs/public/brand/logo-dark.svg#gh-dark-mode-only" alt="kunshi" width="320">
</h1>

iria al inicio del readme creo para que lo tome gentle hub.

pero primnero revisa todo el proyecto para entenderlo y disenar un logo apropiado, esto este disenado para gentle shell puedes revisarlo igual para ver que le ofrece /home/jona/dev/upstream/gentle-shell , que le agrega a gentle shell"
- **L2** (design direction): three artboards in `design/brand-icon/` (01-interlaced-loop, 02-weave-lattice, 03-interlocked-links); user chose "01 — Interlaced loop (nudo tejido)".
- **L3** (design + evidence): `design/brand-icon/` (3 artboards: 01-interlaced-loop, 02-weave-lattice, 03-interlocked-links) is linked to this feature; 01-interlaced-loop.html is the chosen artboard and the other two stay as alternatives. T1: `docs/public/brand/icon.svg` (knot mark, id-scoped glow/palette) rendered with `rsvg-convert -w 256 -h 256` to `docs/public/brand/icon-256.png` (256x256, srgba, transparent corners, 43,583 bytes). T2: `README.md` opens with the `<p align="center">` icon (148 px) and `<h1 align="center">pi-gentle-weave</h1>`, preceded by the Gentle Hub listing comment naming `docs/public/brand/icon-256.png`. No test suite applies to a mark asset; visual proof is the artboard render at 256/128/64/48/32/24/16 px on dark and light surfaces. Changes are uncommitted in worktree `plugin-icon-c660` on `feat/plugin-icon`.
- **L4** (user): "[Image#1] [Image#2] [Image#3]

agrega a assets aca esas captura, podrias hacer mejorarlas o generalas mas hd. Y usalas en sus respectibvas feactures o hasta en el readme.

/home/jona/dev/apps/OpenMontage/projects/pi-gentle-weave-video/weave/renders/weave.mp4 tambien genere ese video, agregalo igual, diria que en el reademe al inicio tras el logo o primer parrafo? donde calze mejor, explica que es el plugin"
- **L5** (evidence): T3 stores the three captures under `assets/screenshots/` (odd-panel.jpg 2000x1256 from the original JPEG bytes, files-panel.png 1919x1203, pr-strategy-panel.png 1806x277) and the 1920x1080 87.5 s H.264/AAC video as `assets/video/weave-demo.mp4` plus `weave-demo-poster.png` (frame at 00:18, 1280x720). The captures are native real captures, not upscaled: the 2000 px JPEG source was already above the displayed size and upscaling terminal text adds no information. T4 README opens with the icon left of the title, then the poster linked to the MP4 with a one-line explanation, and the `/odd` capture under the panels section. T5 the `/odd` and `/files` captures sit in `docs/features/workspace-panels/README.md` and the `/pr-strategy` capture in `docs/features/pr-publishing/README.md`. Every image path resolved against the repository root.
- **L6** (user): "no entendi [Image#4] pusiste una imagen en vez del video directo? gentle ai tiene video en su readme se puede /home/jona/dev/upstream/gentle-ai"
- **L7** (user): "[Image#5] falto esa screenshot de panel workspace igual"
- **L8** (evidence): gentle-shell (`docs/assets/brand/gentle-shell-banner.gif`, 900x506, 140 frames, 3.2 MB) and gentle-ai (`docs/assets/brand/gentle-ai-banner.gif`, 900x506, 120 frames, 3.3 MB) embed an autoplaying GIF, not an MP4. T6 converts the demo with `ffmpeg fps=8,scale=900:-1,lanczos,palettegen(max_colors=128,stats_mode=diff)+paletteuse(bayer_scale=5)` into `assets/video/weave-demo.gif` (900x506, 700 frames, 3.79 MB, frame at 00:18 verified) and the README now embeds it directly with the family's `<img width="100%" src="...gif">` tag; `assets/video/weave-demo.mp4` stays as the linked 1920x1080 source and the poster PNG is removed. T7 adds `assets/screenshots/workspace-panel.png` (1597x896) to the README panels section and to the Screens section of `docs/features/workspace-panels/README.md`.
- **L9** (user): "bien, mejor saquemos el video y dejemos el gid

gif"
- **L10** (evidence): Removed `assets/video/weave-demo.mp4`; the README embeds only `assets/video/weave-demo.gif` (3.79 MB) and no longer links a full-resolution MP4. `assets/video/` now holds the GIF alone.
- **L11** (user): "▶ 88-second demo — the four decisions the plugin makes for every change: where it runs, what it can touch, how it is reviewed and how it ships.

que es eso, lo arreglaste bien?"
- **L12** (evidence): That line was the caption from the poster-plus-link version; after the MP4 link was removed the "▶" play marker and the "demo" framing were leftovers. Replaced with one italic sentence under the GIF that names the video as an 88-second Spanish demo of the four questions.
- **L13** (user): "lo sacaria de hecho"
- **L14** (evidence): Removed the caption line under the GIF; the README now shows the autoplaying `assets/video/weave-demo.gif` directly after the intro paragraph with no text between it and the Status blockquote.
- **L15** (user): "[Image#1] [Image#2] [Image#3] [Image#4] rempalza las imagenes por esas, las anteriores se veia el fondo de pantalla"
- **L16** (evidence): Replaced the four captures in `assets/screenshots/` with the clean ones (the old captures let the desktop wallpaper show through): files-panel.png 1927x1204, pr-strategy-panel.png 1792x261, workspace-panel.png 1574x887, odd-panel.jpg 2000x1249. File names stay the same, so every README and feature-doc reference still resolves.
- **L17** (evidence): Slice boundary: 1,270 authored changed lines in 2 commits (2a6ea01 brand icon, design artboards and README header; this commit holds the demo GIF, screenshots, feature docs and this record) — 1,173 of those lines are the three design artboards. Published as a single PR: 2 commits is below the >2-commit chain candidacy rule.
