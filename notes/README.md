# Typlite Engineering Notes

Typst engineering notebook for **Typlite** — living state, architecture documentation, design & taste decisions, and chronological daily logs (`days/YYYY-MM-DD.typ`).

Because this folder is a standard self-contained Typst project (zero external `@preview` packages required), you can open it **directly inside Typlite itself** for live editing and preview:

```powershell
C:\Users\vanand37\Documents\personal_projects\typlite\dist\typlite.exe C:\Users\vanand37\Documents\personal_projects\typlite\notes
```

## Layout

| Path | Purpose |
|---|---|
| `main.typ` | Combined notebook entry point (title page, contents, state, architecture, decisions, daily logs) |
| `lib.typ` | Editorial theme and Typst helpers (`observation`, `decision`, `change`, `note`, `codebox`, `metrics`) |
| `state.typ` | Living summary of current capabilities, measured benchmarks, and open backlog |
| `architecture.typ` | System overview: Rust backend, compiler worker, HTTP/WS API, custom editor, lazy preview, build pipeline |
| `decisions.typ` | Running log of taste & design decisions with alternatives considered and rationale |
| `days/YYYY-MM-DD.typ` | Chronological engineering logs (what broke, what changed, verification numbers) |
| `_days.typ` | Auto-generated chronological include list (rewritten by `build.ps1`) |
| `build.ps1` | Rebuilds `notes/build/typlite-notes.pdf` (and per-day PDFs) stamped with the git commit SHA |
| `build/` | Gitignored PDF outputs |

## Building locally

```powershell
cd notes
.\build.ps1          # builds build/typlite-notes.pdf and per-day PDFs
.\build.ps1 -Open    # builds and opens the combined PDF
```
