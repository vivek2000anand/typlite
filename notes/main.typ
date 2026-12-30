// Combined Typlite Engineering Notes.
//
// Build locally (or open this folder in Typlite itself):
//   typst compile main.typ build/typlite-notes.pdf
//   .\build.ps1

#import "lib.typ": *
#show: conf

#titlepage()

#pagebreak()
#contents()

#let commit = sys.inputs.at("commit", default: none)
#set page(numbering: "1", footer: context {
  set text(size: 8pt, fill: luma(145))
  grid(
    columns: (1fr, auto, 1fr),
    align(left)[#if commit != none { raw("rev " + commit) }],
    align(center)[#counter(page).display("1")],
    align(right)[Typlite Notes],
  )
})
#counter(page).update(1)

#include "state.typ"
#pagebreak()
#include "architecture.typ"
#pagebreak()
#include "decisions.typ"
#pagebreak()
#include "_days.typ"
