# png-squeeze

Lossless PNG re-encoder for the make.fun competition
[png-squeeze-01-run-20261127](https://make.fun/c/png-squeeze-01-run-20261127):
squeeze 1280×720 screenshots into the smallest PNG.

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/satsuki-sys/png-squeeze/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/satsuki-sys/png-squeeze/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

## How it works

`main.ts` (Node 22, built-ins only) answers the whole set of 8 screenshots
in one run:

- **Colour-type reduction** — each image is analysed for opacity, greyness
  and its colour census. A flat image (≤256 colours) becomes a palette
  image with one of three palette orderings (by count, by luminance, or a
  greedy nearest-neighbour walk so neighbouring indices hold neighbouring
  colours); a grey image becomes colour type 0 (or 4 with alpha); a
  single transparent colour shared by every transparent pixel moves to a
  `tRNS` key instead of an alpha channel; the rest stay RGB or RGBA.
- **Per-row filters** — the five PNG filters are tried per row under three
  cheap rules (one filter for all rows, smallest signed sum, fewest new
  byte pairs) and the expensive per-row brute-force rule (each row tried
  under zlib level 1 with the previous 32 KiB as dictionary) is run only
  on the winning form. Forms and filters are ranked by zlib level 6.
- **Optimal-parsing DEFLATE** — the winner's filtered stream is compressed
  by a zopfli-style encoder written from the DEFLATE format: bounded
  hash-chain matching (longest and nearest match per position), a
  shortest-path parse under iterated Huffman cost tables (two starting
  points — fixed costs and a byte-histogram seed — so the parse does not
  settle in a match-biased or literal-biased basin), and greedy block
  splitting into 64 KiB blocks with per-block fixed-vs-dynamic Huffman
  choice. The stream is also compressed with zlib level 9 and the shorter
  of the two is written, so a pathological input never does worse than
  zlib's own best effort.

The work per image is fixed by the data, never by the clock, so two runs
write byte-identical files. Practice score on the kit's practice set:
**751,201** (house baseline fixed-paeth: 420,399), in about 42 s of wall
for the set of 8 on one CPU.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/image.png` for each instance and writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png`. Defaults are `/input` and `/output`.

## License

MIT — see [LICENSE](LICENSE).
