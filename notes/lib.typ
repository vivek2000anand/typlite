// Shared styling and helpers for Typlite Engineering Notes.
// Self-contained (zero @preview packages) so it compiles offline in <100 ms.

#let accent = rgb("#0f766e")
#let accent-soft = rgb("#eef7f6")
#let ink = rgb("#162026")
#let muted = rgb("#5a6872")
#let border = rgb("#d5dde0")
#let warn-accent = rgb("#b45309")
#let warn-soft = rgb("#fef7ec")
#let code-bg = rgb("#f5f7f8")

#let conf(doc) = {
  set document(title: "Typlite Engineering Notes", author: "Vivek Anand")
  set page(
    paper: "us-letter",
    margin: (x: 0.9in, y: 0.85in),
  )
  set text(
    font: ("Segoe UI", "Calibri", "Libertinus Serif", "New Computer Modern"),
    size: 10pt,
    fill: ink,
  )
  set par(justify: false, leading: 0.65em, spacing: 0.85em)
  set raw(theme: none)

  show heading.where(level: 1): it => {
    v(0.6em, weak: true)
    block(below: 0.55em)[
      #text(size: 16pt, weight: "bold", fill: accent)[#it.body]
      #v(-0.45em)
      #line(length: 100%, stroke: 0.8pt + border)
    ]
  }
  show heading.where(level: 2): it => {
    v(0.75em, weak: true)
    block(below: 0.35em)[
      #text(size: 12pt, weight: "bold", fill: ink)[#it.body]
    ]
  }
  show heading.where(level: 3): it => {
    v(0.5em, weak: true)
    block(below: 0.25em)[
      #text(size: 10.5pt, weight: "semibold", fill: muted)[#it.body]
    ]
  }
  show raw.where(block: false): box.with(
    fill: code-bg,
    inset: (x: 3pt, y: 0pt),
    outset: (y: 2pt),
    radius: 2pt,
  )
  show raw.where(block: true): block.with(
    width: 100%,
    fill: code-bg,
    stroke: (left: 2pt + border),
    inset: (x: 9pt, y: 7pt),
    radius: (right: 3pt),
    breakable: true,
  )
  doc
}

#let titlepage(subtitle: "Local Typst Editor - Engineering Notebook") = {
  v(1.6in)
  text(size: 9.5pt, weight: "semibold", tracking: 0.1em, fill: accent)[ENGINEERING NOTES & ARCHITECTURE]
  v(0.4em)
  text(size: 28pt, weight: "bold", fill: ink)[Typlite]
  v(0.3em)
  text(size: 13pt, fill: muted)[#subtitle]
  v(1.2em)
  line(length: 40%, stroke: 1.5pt + accent)
  v(1.2em)
  text(size: 10pt, fill: muted)[
    Living state, architecture reference, taste & design decisions, and chronological change logs for `typlite` (Rust + Typst 0.15.1, native WebView2 on Windows and local browser mode on macOS and Linux).
  ]
  v(1fr)
  text(size: 9pt, fill: muted)[
    Open this folder directly in Typlite for live preview, or run `notes/build.ps1` to compile stamped PDFs.
  ]
}

#let contents() = {
  heading(level: 1, outlined: false, bookmarked: true)[Contents]
  outline(title: none, depth: 2, indent: 1.2em)
}

#let observation(body) = block(
  width: 100%,
  fill: accent-soft,
  stroke: (left: 2.5pt + accent),
  inset: (x: 10pt, y: 7pt),
  radius: (right: 3pt),
  above: 0.6em,
  below: 0.6em,
)[
  #text(weight: "bold", fill: accent)[Observation: ] #body
]

#let note(body) = block(
  width: 100%,
  fill: warn-soft,
  stroke: (left: 2.5pt + warn-accent),
  inset: (x: 10pt, y: 7pt),
  radius: (right: 3pt),
  above: 0.6em,
  below: 0.6em,
)[
  #text(weight: "bold", fill: warn-accent)[Note: ] #body
]

#let decision(title, choice, alternatives, rationale) = block(
  width: 100%,
  stroke: 0.6pt + border,
  inset: 9pt,
  radius: 4pt,
  above: 0.6em,
  below: 0.7em,
  breakable: false,
)[
  #text(weight: "bold", fill: accent, size: 10.5pt)[#title]
  #v(0.25em)
  *Chosen:* #choice \
  *Alternatives considered:* #alternatives \
  *Why:* #rationale
]

#let codebox(label: none, body) = block(
  width: 100%,
  fill: code-bg,
  stroke: (left: 2.5pt + accent, rest: 0.5pt + border),
  inset: (x: 10pt, y: 7pt),
  radius: 3pt,
  above: 0.5em,
  below: 0.6em,
  breakable: true,
)[
  #if label != none [
    #text(size: 8.5pt, weight: "semibold", fill: muted)[#label]
    #v(0.2em)
  ]
  #set text(size: 8.8pt)
  #body
]

#let metric(label, value, sub: none) = block(
  width: 100%,
  fill: rgb("#fafbfb"),
  stroke: 0.6pt + border,
  inset: 8pt,
  radius: 4pt,
)[
  #text(size: 8pt, weight: "semibold", fill: muted)[#upper(label)] \
  #v(0.15em)
  #text(size: 13pt, weight: "bold", fill: accent)[#value]
  #if sub != none [
    \ #text(size: 8pt, fill: muted)[#sub]
  ]
]

#let metrics(..items) = {
  let list = items.pos()
  grid(
    columns: (1fr,) * list.len(),
    gutter: 8pt,
    ..list,
  )
}
