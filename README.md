# @cascii/core-view

TypeScript library for loading, animating, and rendering ASCII art frames. Provides the core engine behind cascii viewers — handling frame parsing, playback control, font sizing, and canvas rendering.

## Install

```bash
npm install @cascii/core-view
```

## Quick start

```ts
import {FramePlayer, LoopMode} from '@cascii/core-view';

const player = new FramePlayer(30);
player.getController().setLoopMode(LoopMode.Loop);

// Load frames from URLs
await player.loadFromUrls(['/frames/frame_001.txt', '/frames/frame_002.txt']);

// Auto-fit font size to a container
player.fitToContainer(containerWidth, containerHeight);

// Play and tick
player.play();
setInterval(() => {
  if (player.tick()) {
    const text = player.currentText();
    // render text to DOM or canvas
  }
}, player.intervalMs());
```

## Modules

### Data types (`data.ts`)

- **`Frame`** — A single frame with text content and optional color data (`.cframe`)
- **`CFrameData`** — Parsed `.cframe` binary with characters, foreground RGB, and optional per-cell background RGB
- **`PackedCFrameBlob`** — Packed multi-frame foreground/background data with lazy frame decoding
- **`FrameFile`** — File metadata with path, name, and extracted frame index

### Animation (`animation.ts`)

- **`AnimationController`** — Playback state machine with play/pause/stop, loop modes (`Once`, `Loop`), range playback, seeking, and frame stepping
- **`AnimationState`** — `Stopped`, `Playing`, `Finished`

### Parser (`parser.ts`)

- **`parseCframe(data: Uint8Array)`** — Parse foreground-only or background-extended `.cframe` data
- **`parseCframeText(data: Uint8Array)`** — Extract plain text from `.cframe` data
- **`parsePackedCframes(data: Uint8Array)`** — Parse foreground-only, flagged-background, and legacy-background packed animations
- **`encodeCframe(frame)`** — Validate and encode a frame, including its optional background extension
- **`splitCframeExtension(data)`** — Split the legacy frame body from a trailing extension for byte-level editing

### Color (`color.ts`)

- **`parseColor(s: string)`** — Parse named colors (14 built-in) and hex (`#RGB`, `#RRGGBB`)
- **`FrameColors`** — Foreground/background color pair with CSS output

### Sizing (`sizing.ts`)

- **`FontSizing`** — Calculate optimal font size to fit N columns x M rows into a container, with configurable char-width and line-height ratios
- **`calculateFontSizeFromMeasuredSize(...)`** — Scale from host-measured glyph/block dimensions
- **`charPosition(col, row, fontSize)`** — Pixel position of a character in the grid

### Rendering (`render.ts`)

- **`renderCframe(cframe, config)`** — Batch foreground glyphs and per-cell backgrounds into optimized draw commands
- **`renderCframeWithMetrics(cframe, charWidth, lineHeight)`** — Generate commands using host-measured glyph metrics
- **`renderToCanvas` / `renderToOffscreenCanvas`** — Draw foreground colors, cell backgrounds, and optional text strokes to HTML canvas
- **`renderTextToCanvas`** — Draw plain text frames to canvas
- **`FrameCanvasCache`** — Cache pre-rendered canvases with full render-configuration invalidation

`RenderConfig.textStrokeWidth` enables stroked/bolder glyph rendering. `RenderConfig.backgroundColor`
sets the whole-canvas background; it is composited before any per-cell backgrounds stored in the frame.

### Loader (`loader.ts`)

Two-phase loading for progressive display:

1. **Text phase** — Load `.txt` frames (fast, enables immediate playback)
2. **Color phase** — Load `.cframe` binaries (background, enables colored rendering)

- **`FrameDataProvider`** — Interface for platform-agnostic I/O (`getFrameFiles`, `readFrameText`, `readCframeBytes`)
- **`LoadingProgress`** / **`FrameLoaderState`** — Track loading state and progress

Text reads are issued in ordered concurrent batches. Background color loading and pre-caching yield
between frames so browser input and animation remain responsive.

### Player (`player.ts`)

- **`FramePlayer`** — High-level orchestrator combining animation, sizing, rendering, and caching
  - `load(provider, directory)` — Load via a `FrameDataProvider`
  - `loadFromUrls(urls)` — Load directly from URL list
  - `fitToContainer(width, height)` — Auto-size font to fit container
  - `tickAndRender(canvas)` — Combined tick + canvas render
  - `preCacheAll()` — Pre-render all colored frames to offscreen canvases
  - `refreshRenderKey()` — Refresh cached DPR/config state after direct config changes or monitor moves

### Details (`details.ts`)

- **`parseDetailsToml(s: string)`** — Parse project metadata (fps, colors, dimensions) from TOML
- **`detailsFrameColors(details)`** — Extract foreground/background colors from project details
- Supports the `fit_cell_backgrounds` project flag

## Binary background extensions

The legacy single-frame body remains unchanged:

```text
width:u32 + height:u32 + width*height*(char:u8, r:u8, g:u8, b:u8)
```

A background-aware frame appends a one-byte extension flag followed by
`width*height*3` bytes of background RGB. The parser also accepts the earlier
flag-less background payload.

Packed animations use the same foreground body and optional background extension
for every frame. Foreground-only packed blobs remain fully backward compatible.

## Project structure

```
src/
  animation.ts    Animation controller and playback state
  color.ts        Color parsing (named + hex)
  data.ts         Core data types (Frame, CFrameData, FrameFile)
  details.ts      Project metadata parsing
  index.ts        Public API exports
  loader.ts       Two-phase frame loading
  parser.ts       .cframe binary parser
  player.ts       High-level player orchestrator
  render.ts       Batched rendering and canvas output
  sizing.ts       Font sizing calculations
test/
  animation.test.ts
  color.test.ts
  data.test.ts
  details.test.ts
  loader.test.ts
  parser.test.ts
  render.test.ts
  sizing.test.ts
```

## Scripts

```bash
npm run build       # Build ESM + CJS with type declarations
npm test            # Run tests
npm run test:watch  # Run tests in watch mode
```

## License

MIT

## Assets with multiple column counts

Generate an asset with cascii using a list or inclusive range of columns. See
the generator's MULTISIZE.md for the CSMV format. This library reads its directory,
JSON, numeric-cell CSV and indexed binary representations.

~~~ts
import {AdaptiveFramePlayer, BinaryMultiSizeSource, HttpByteSource} from '@cascii/core-view';

const source = await BinaryMultiSizeSource.open(new HttpByteSource('/animation/frames.bin'));
const player = new AdaptiveFramePlayer(source, {
    lookahead: 8,
    maxCachedFrames: 256,
    maxCachedBytes: 32 * 1024 * 1024,
});
await player.prepare();
player.play();

await player.selectColumns(55);
await player.fitToColumns(73);
await player.fitToContainer(600, 400, 8, 14);
await player.render(canvas);
~~~

The animation controller is stable across size changes. Use player.animation for
FPS, seek, loop range and playback state. Call tick at animation.intervalMs(), then
render the current frame. Applications with audio can derive seek position from
their audio clock; size selection never modifies that clock.

A short, bounded window at every size is prefetched. Resident widths switch
immediately; a cold selection keeps the current width until loading succeeds.
The most recent asynchronous resize wins. Background preload failures are exposed
as lastPreloadError, and missing current frames reject rather than drawing an
incorrect size. A cache must fit one logical frame across all widths. When no
size fits a container, the smallest variant is selected; CSS can scale its canvas.

HttpByteSource uses validated Range responses when available. A server returning
200 is supported by retaining its complete response instead. Use MemoryByteSource
for uploaded bytes, JsonMultiSizeSource for frames.json, CsvMultiSizeSource with
both manifest.json and frames.csv, or DirectoryMultiSizeSource with a manifest
and an absolute base URL. Encoded input buffers and metadata are owned by sources;
the cache limits apply to decoded frame buffers.

Run the interactive demo from this checkout:

~~~sh
npm ci --ignore-scripts
npm run build
python3 -m http.server 8878 --bind 127.0.0.1
~~~

Open http://127.0.0.1:8878/examples/multisize.html. Load an exported binary/JSON
asset, or select both CSV and its manifest. Select audio.mp3 alongside the asset
to exercise the shared audio clock. Play, switch widths, or enable Automatic and
resize the stage. The built-in sample is the shared Rust-encoded fixture.

The test suite uses binary, JSON and CSV fixtures produced by the generator's
multisize_fixture example. It covers foreground/background fidelity, corrupt
inputs, Range/full-response loading, latest-request-wins behavior, size changes
while playing and paused, seek races, resource budgets and bounded caching.

The demo also includes a Columns slider. Uniform generated widths use their
actual column counts and interval as the slider's min/max/step (for example,
50–90 by 5); irregular size lists use one stop per available width. Slider and
picker stay synchronized, and manual input turns off automatic sizing. The
preview fits portrait or landscape frames into the stage using the asset's font
ratio, so changing detail does not push a tall video off the page. Audio sidecars
are loaded automatically for URL-based binary assets and start only with Play.

### Per-frame size selections (schema 2)

Multi-size manifests may carry `column_map`, one generated column count per logical frame. Version 2 requires this map; version 1 has no map and continues to use `default_columns`. The CSMV header version must match the manifest schema. All width variants remain in the asset, including those not selected by any frame. JSON and CSV-sidecar manifests use the same map.

Playback follows the saved map by default, including after seeks. A manual size selection overrides the map until `follow_column_map()` (Rust) / `followColumnMap()` (JS) is called. `set_column_map()` / `setColumnMap()` applies a validated live map without changing the animation clock or playback state. Maps must match the frame count and contain only generated widths.
