# `/odd` panel: move workspace origin from list rows into the preview header and narrow the list

Feature: `odd-panel-origin-in-preview`. Branch `skills-panel-ux-pass` (delivered alongside the skills/workspace UX pass), base `main` (`0ec42ee`).

## Specs

- **S1** — In the `/odd` panel document list, rows show only the document name; the worktree/branch origin label (`main`, `skills-panel-ux-pass`, …) is removed from the list row. User: "[Image#17] del mismo modo cambiamos panel odd para que ella rama donde se trabajo no salga en el listado"
- **S2** — The focused document preview header shows the origin next to `tasks n/n · specs n · log n` as `workspace: <rama>` (for example `tasks 5/5 · specs 5 · log 4 · workspace: skills-panel-ux-pass`; `workspace: main` for documents on main). User: "sino que salga ahi junto a taks n/n specs n/n workspace: <rama>"
- **S3** — With the origin column gone, the document list pane narrows so the preview pane gets more width, keeping the existing responsive/minimum widths, search row and header layout working. User: "y ahicamos un poco el listado espacio ancho, ahjora que no ira ahi workspace, para que preview quede mas ancha"

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Map `/odd` list row/origin label rendering, preview header stats, pane width computation and related tests | S1-S3 | explorer | this branch |
| T2 | Remove origin label from list rows, add `workspace: <rama>` to the preview header stats, narrow list/widen preview; tests + docs | S1-S3 | worker | this branch |

## Log

- **L1** (user): "[Image#17] del mismo modo cambiamos panel odd para que ella rama donde se trabajo no salga en el listado sino que salga ahi junto a taks n/n specs n/n workspace: <rama>\ny ahicamos un poco el listado espacio ancho, ahjora que no ira ahi workspace, para que preview quede mas ancha"
- **L2** (explorer map): origin label comes from `docEntry.origin || docEntry.checkout` (`lib/odd-panel/odd-view.ts:599-605`; sources `lib/odd-panel/odd-group.ts:143,220-227,492,763` + `extensions/odd.ts:337-432` registry display_name) and is right-aligned in list rows by `rowCells:597-610` + `withCheckout:626-628` + render loop `:1023-1034` (also consumed by `listCosts:819-824`). Preview stats header is `statsHeader(stats)` (`:709-719`) = `tasks X · specs N · log N`, rendered on the search row right of the `│` divider (`:955-957,996-1000` via `withRight`). Add `workspace: <label>` to `statsHeader` using the focused doc's `origin || checkout` (registry display_name wins over branch, main gives `main`, closed gives `<display> (closed)`, empty omitted), using label/value palette roles. `rowCells` should stop reserving/printing meta; keep `origin`/`checkout` on entries (`odd-listing.ts:155,342`) and duplicate-name labels intact. Pane widths: `lib/shared/view-layout.ts:31` `READER_LIST_SHARE=0.3` is used only in `odd-view.ts:78` and `:938`; add a local `ODD_LIST_SHARE = 0.22` and use it at both call sites (do not change shared constant); floors protect narrow terminals (120 col inner 116 list 35→26 preview 78→87; 80 col list 23→17 preview 50→56). Tests impacted: `tests/odd-panel/odd-panel.test.ts:146-150,175-176` meta assertions become empty-meta + header `workspace: ...` assertions; `:331,373,457` stats substrings stay valid with workspace appended after `log N`; extend one to full `… · workspace: main`.
- **L3** (evidence): implemented in `6a3323d`: list rows render only the document label (no right-aligned origin meta; duplicate-name `name (checkout)` labels intact), preview stats header appends ` · workspace: <label>` (`origin || checkout`, omitted when empty), and a local `ODD_LIST_SHARE = 0.22` narrows the list/widens the preview without touching shared `READER_LIST_SHARE`. Focused `tests/odd-panel tests/pi/odd*.test.ts`: 3 files / 30 tests passed; full suite 144 files / 1536 tests passed; typecheck clean; lint 0 errors.
