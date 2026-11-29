# squeeze-png

A lossless PNG re-encoder for 1280x720 RGBA screenshots. It reads each
`/input/<id>/image.png` and writes the same pixels back as `/output/<id>/image.png`
in as few bytes as it can.

## How it works

1. **Decode** the stored input PNG to raw RGBA (own decoder: chunk parsing,
   inflate, all five PNG filters, every colour type the contest allows).
2. **Analyse** the picture: is every pixel opaque? Is every pixel grey? How
   many distinct colours are there? Is there a single fully-transparent value
   no opaque pixel shares?
3. **Pick the cheapest colour form**: a palette (colour type 3, transparent
   entries first so tRNS stays short) when the picture has at most 256 colours,
   ordered by frequency or by luminance; grey / grey+alpha when the picture is
   grey; RGB / RGBA otherwise, dropping the alpha channel for a tRNS key when
   the picture allows it.
4. **Choose a filter for every row** by weighing candidates for real: fixed
   filters, the minimum-sum heuristic, the fewest-distinct-pairs heuristic,
   and brute force, where each row's five filters are each compressed by zlib
   with the previous 32 KiB of filtered data as the dictionary and the smallest
   kept. Every form/filter combination is then screened by a full zlib pass
   and the two smallest are kept as finalists.
5. **Write the winner** re-compressed at zlib level 9, trying several memory
   levels and strategies (default and filtered-data) and keeping the smallest
   stream, as a single-IDAT PNG with only IHDR, PLTE, tRNS, IDAT and IEND.

## Properties

- Lossless: every pixel's RGBA decodes exactly, including the colour of fully
  transparent pixels.
- Deterministic: no clock, no randomness, no environment input — the same
  input always produces byte-identical output.
- Node 22, standard library only (`node:fs`, `node:path`, `node:zlib`).
- One run answers the whole set of 8 instances well inside the 60-second wall.

## Run

```sh
node main.ts
# locally on the kit's practice set:
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice-set result

All 8 instances pixel-identical; total 557,224 bytes (house baseline
fixed-paeth 1.0.0: 708,151 bytes), mean ≈ 705.7 of 1,000 points per instance,
about 23 s wall for the set.
