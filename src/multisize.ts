import {AnimationController} from './animation';
import {CFrameData, Frame} from './data';
import {encodeCframe, parseCframe} from './parser';
import {RenderConfig, renderTextToCanvas, renderToCanvas} from './render';

export type SizeVariant = {
    columns: number;
    rows: number[];
};

export type MultiSizeManifest = {
    format: 'cascii-multisize';
    schema_version: number;
    frame_count: number;
    fps: number;
    default_columns: number;
    column_map?: number[];
    font_ratio: number;
    luminance: number;
    ascii_chars: string;
    text: boolean;
    color: boolean;
    audio: string | null;
    outputs: string[];
    variants: SizeVariant[];
};

export type SizeFrame = {
    columns: number;
    index: number;
    frame: Frame;
};

export type StoredSizeFrame = {
    text: string;
    cframe: number[] | null;
};

export type JsonSizeVariant = {
    columns: number;
    frames: StoredSizeFrame[];
};

export type MultiSizeJson = {
    manifest: MultiSizeManifest;
    variants: JsonSizeVariant[];
};

export interface MultiSizeSource {
    readonly manifest: MultiSizeManifest;
    readWindow(start: number, count: number): Promise<SizeFrame[]>;
}

export interface ByteSource {
    readonly byteLength?: number;
    read(start: number, length: number): Promise<Uint8Array>;
}

export type AssetEntry = {
    columns: number;
    frame: number;
    offset: number;
    length: number;
    color: boolean;
};

export type AdaptivePlayerOptions = {
    lookahead?: number;
    maxCachedFrames?: number;
    maxCachedBytes?: number;
};

const decoder = new TextDecoder('utf-8', {fatal: true});
const MAX_METADATA_BYTES = 16 * 1024 * 1024;

function integer(value: unknown, minimum: number, maximum: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function validateMultiSizeManifest(value: MultiSizeManifest): void {
    if (!value || value.format !== 'cascii-multisize' || ![1, 2].includes(value.schema_version)) {
        throw new Error('Unsupported multi-size manifest');
    }
    if (!integer(value.frame_count, 1, 1_000_000) || !integer(value.fps, 1, 1000) || !Number.isFinite(value.font_ratio) || value.font_ratio <= 0 || typeof value.text !== 'boolean' || typeof value.color !== 'boolean' || !(value.text || value.color)) {
        throw new Error('Invalid multi-size timing or rendering metadata');
    }
    if (typeof value.ascii_chars !== 'string' || !/^[\x20-\x7e]+$/.test(value.ascii_chars) || !integer(value.luminance, 0, 255) || !(value.audio === null || value.audio === 'audio.mp3')) {
        throw new Error('Invalid multi-size conversion metadata');
    }
    if (!Array.isArray(value.variants) || value.variants.length === 0 || value.variants.length > 256) {
        throw new Error('Invalid multi-size variants');
    }
    if (!Array.isArray(value.outputs) || value.outputs.length === 0 || new Set(value.outputs).size !== value.outputs.length || !value.outputs.every(path => ['variants/', 'frames.bin', 'frames.json', 'frames.csv'].includes(path))) {
        throw new Error('Invalid asset output locations');
    }
    if ((value.column_map !== undefined) !== (value.schema_version === 2) || (value.column_map !== undefined && (!Array.isArray(value.column_map) || value.column_map.length !== value.frame_count || !value.column_map.every(columns => value.variants.some(variant => variant.columns === columns))))) {
        throw new Error('Invalid per-frame column map');
    }
    let previous = 0;
    for (const variant of value.variants) {
        if (!variant || !integer(variant.columns, 1, 4096) || variant.columns <= previous || !Array.isArray(variant.rows) || variant.rows.length !== value.frame_count || !variant.rows.every(rows => integer(rows, 1, 16_777_216) && rows * variant.columns <= 16_777_216)) {
            throw new Error('Invalid multi-size dimensions or variant ordering');
        }
        previous = variant.columns;
    }
    if (!value.variants.some(variant => variant.columns === value.default_columns)) {
        throw new Error('Default size is missing');
    }
}

function decodeFrame(bytes: Uint8Array, columns: number, rows: number, color: boolean): Frame {
    if (!color) {
        const text = decoder.decode(bytes);
        validateText(text, columns, rows);
        return Frame.textOnly(text);
    }
    const cells = columns * rows;
    const base = 8 + cells * 4;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < base || view.getUint32(0, true) !== columns || view.getUint32(4, true) !== rows || !(bytes.length === base || (bytes.length === base + 1 + cells * 3 && bytes[base] === 1))) {
        throw new Error('Cframe does not match multi-size metadata');
    }
    const cframe = parseCframe(bytes);
    const text = cframe.toText();
    validateText(text, columns, rows);
    return Frame.withColor(text, cframe);
}

function validateText(text: string, columns: number, rows: number): void {
    const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
    if (lines.length !== rows || !lines.every(line => line.length === columns && /^[\x20-\x7e]*$/.test(line))) {
        throw new Error('Text frame does not match multi-size metadata');
    }
}

function validateWindow(manifest: MultiSizeManifest, start: number, count: number): number {
    if (!integer(start, 0, manifest.frame_count - 1) || !integer(count, 1, manifest.frame_count)) {
        throw new Error('Invalid playback window');
    }
    return Math.min(manifest.frame_count, start + count);
}

export class MemoryByteSource implements ByteSource {
    constructor(private readonly bytes: Uint8Array) {}
    get byteLength(): number { return this.bytes.length; }

    async read(start: number, length: number): Promise<Uint8Array> {
        if (!integer(start, 0, this.bytes.length) || !integer(length, 0, this.bytes.length - start)) {
            throw new Error('Truncated binary asset');
        }
        return this.bytes.subarray(start, start + length);
    }
}

/** HTTP servers without Range support are handled by retaining their full 200 response. */
export class HttpByteSource implements ByteSource {
    private complete: Uint8Array | null = null;
    private total: number | undefined;
    get byteLength(): number | undefined { return this.total; }

    constructor(private readonly url: string, private readonly fetcher: typeof fetch = fetch) {}

    async read(start: number, length: number): Promise<Uint8Array> {
        if (!integer(start, 0, Number.MAX_SAFE_INTEGER) || !integer(length, 1, Number.MAX_SAFE_INTEGER - start)) {
            throw new Error('Invalid byte range');
        }
        if (this.complete) {
            return new MemoryByteSource(this.complete).read(start, length);
        }
        const end = start + length - 1;
        const response = await this.fetcher.call(globalThis, this.url, {headers: {Range: 'bytes=' + start + '-' + end}});
        if (!(response.status === 200 || response.status === 206)) {
            throw new Error('Asset request failed: ' + response.status);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (response.status === 200) {
            this.complete = bytes;
            this.total = bytes.length;
            return new MemoryByteSource(bytes).read(start, length);
        }
        const contentRange = response.headers.get('Content-Range');
        const match = contentRange?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        if (!match || Number(match[1]) !== start || Number(match[2]) !== end || bytes.length !== length || Number(match[3]) <= end) {
            throw new Error('Server returned an invalid byte range');
        }
        const total = Number(match[3]);
        if (!Number.isSafeInteger(total) || (this.total !== undefined && this.total !== total)) {
            throw new Error('Asset length changed during loading');
        }
        this.total = total;
        return bytes;
    }
}

export class BinaryMultiSizeSource implements MultiSizeSource {
    private constructor(public readonly manifest: MultiSizeManifest, private readonly bytes: ByteSource, private readonly entries: AssetEntry[], private readonly payloadStart: number) {}

    static async open(bytes: ByteSource): Promise<BinaryMultiSizeSource> {
        const header = await bytes.read(0, 16);
        const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
        if (decoder.decode(header.subarray(0, 4)) !== 'CSMV' || ![1, 2].includes(view.getUint32(4, true))) {
            throw new Error('Unsupported multi-size binary header');
        }
        const jsonLength = view.getUint32(8, true);
        const count = view.getUint32(12, true);
        if (jsonLength === 0 || jsonLength > MAX_METADATA_BYTES) {
            throw new Error('Excessive manifest length');
        }
        const metadata = await bytes.read(16, jsonLength);
        const manifest = JSON.parse(decoder.decode(metadata)) as MultiSizeManifest;
        validateMultiSizeManifest(manifest);
        if (manifest.schema_version !== view.getUint32(4, true)) {
            throw new Error('Binary header/schema version mismatch');
        }
        if (count !== manifest.frame_count * manifest.variants.length) {
            throw new Error('Asset index count mismatch');
        }
        const index = await bytes.read(16 + jsonLength, count * 24);
        const indexView = new DataView(index.buffer, index.byteOffset, index.byteLength);
        const entries: AssetEntry[] = [];
        let expectedOffset = 0;
        for (let i = 0; i < count; i++) {
            const position = i * 24;
            const columns = indexView.getUint32(position, true);
            const frame = indexView.getUint32(position + 4, true);
            const offset = Number(indexView.getBigUint64(position + 8, true));
            const length = indexView.getUint32(position + 16, true);
            const kind = indexView.getUint32(position + 20, true);
            if (columns !== manifest.variants[i % manifest.variants.length].columns || frame !== Math.floor(i / manifest.variants.length) || !Number.isSafeInteger(offset) || offset !== expectedOffset || length === 0 || kind !== Number(manifest.color) || !Number.isSafeInteger(offset + length)) {
                throw new Error('Invalid asset index entry');
            }
            entries.push({columns, frame, offset, length, color: kind === 1});
            expectedOffset = offset + length;
        }
        const payloadStart = 16 + jsonLength + count * 24;
        if (bytes.byteLength !== undefined && bytes.byteLength !== payloadStart + expectedOffset) {
            throw new Error('Truncated or trailing binary asset data');
        }
        return new BinaryMultiSizeSource(manifest, bytes, entries, payloadStart);
    }

    async readWindow(start: number, count: number): Promise<SizeFrame[]> {
        const end = validateWindow(this.manifest, start, count);
        const widthCount = this.manifest.variants.length;
        const entries = this.entries.slice(start * widthCount, end * widthCount);
        const first = entries[0];
        const last = entries[entries.length - 1];
        const bytes = await this.bytes.read(this.payloadStart + first.offset, last.offset + last.length - first.offset);
        return entries.map(entry => {
            const variant = this.manifest.variants.find(variant => variant.columns === entry.columns)!;
            const offset = entry.offset - first.offset;
            return {columns: entry.columns, index: entry.frame, frame: decodeFrame(bytes.subarray(offset, offset + entry.length), entry.columns, variant.rows[entry.frame], entry.color)};
        });
    }
}

export class JsonMultiSizeSource implements MultiSizeSource {
    readonly manifest: MultiSizeManifest;

    constructor(private readonly asset: MultiSizeJson) {
        this.manifest = asset.manifest;
        validateMultiSizeManifest(this.manifest);
        if (!Array.isArray(asset.variants) || asset.variants.length !== this.manifest.variants.length) {
            throw new Error('JSON variant count mismatch');
        }
        for (let i = 0; i < asset.variants.length; i++) {
            const variant = asset.variants[i];
            if (variant.columns !== this.manifest.variants[i].columns || !Array.isArray(variant.frames) || variant.frames.length !== this.manifest.frame_count) {
                throw new Error('JSON variant/frame mismatch');
            }
        }
    }

    async readWindow(start: number, count: number): Promise<SizeFrame[]> {
        const end = validateWindow(this.manifest, start, count);
        const result: SizeFrame[] = [];
        for (let index = start; index < end; index++) {
            for (let i = 0; i < this.asset.variants.length; i++) {
                const variant = this.asset.variants[i];
                const stored = variant.frames[index];
                const rows = this.manifest.variants[i].rows[index];
                if (typeof stored.text !== 'string' || (stored.cframe !== null) !== this.manifest.color || (stored.cframe !== null && (!Array.isArray(stored.cframe) || !stored.cframe.every(byte => integer(byte, 0, 255))))) {
                    throw new Error('Invalid JSON frame');
                }
                const frame = stored.cframe ? decodeFrame(new Uint8Array(stored.cframe), variant.columns, rows, true) : Frame.textOnly(stored.text);
                validateText(stored.text, variant.columns, rows);
                if (frame.content !== stored.text) {
                    throw new Error('JSON text and color glyphs disagree');
                }
                result.push({columns: variant.columns, index, frame});
            }
        }
        return result;
    }
}

export class DirectoryMultiSizeSource implements MultiSizeSource {
    constructor(public readonly manifest: MultiSizeManifest, private readonly baseUrl: string, private readonly fetcher: typeof fetch = fetch) {
        validateMultiSizeManifest(manifest);
    }

    async readWindow(start: number, count: number): Promise<SizeFrame[]> {
        const end = validateWindow(this.manifest, start, count);
        const result: SizeFrame[] = [];
        // Bounded concurrency: at most one size set per frame.
        for (let index = start; index < end; index++) {
            const frames = await Promise.all(this.manifest.variants.map(async variant => {
                const path = 'variants/' + variant.columns + '/frame_' + String(index).padStart(6, '0') + (this.manifest.color ? '.cframe' : '.txt');
                const response = await this.fetcher.call(globalThis, new URL(path, this.baseUrl));
                if (!response.ok) {
                    throw new Error('Frame request failed: ' + response.status);
                }
                return {columns: variant.columns, index, frame: decodeFrame(new Uint8Array(await response.arrayBuffer()), variant.columns, variant.rows[index], this.manifest.color)};
            }));
            result.push(...frames);
        }
        return result;
    }
}

/** Numeric cell CSV is paired with manifest.json to retain timing and styles. */
export class CsvMultiSizeSource extends JsonMultiSizeSource {
    constructor(manifest: MultiSizeManifest, csv: string) {
        validateMultiSizeManifest(manifest);
        const lines = csv.split(/\r?\n/);
        if (lines[lines.length - 1] === '') {
            lines.pop();
        }
        if (lines.shift() !== 'frame,columns,row,column,char_code,red,green,blue,bg_red,bg_green,bg_blue') {
            throw new Error('Invalid cell CSV header');
        }
        const variants: JsonSizeVariant[] = manifest.variants.map(variant => ({columns: variant.columns, frames: []}));
        let position = 0;
        for (let index = 0; index < manifest.frame_count; index++) {
            for (let size = 0; size < manifest.variants.length; size++) {
                const variant = manifest.variants[size];
                const rows = variant.rows[index];
                const cells = rows * variant.columns;
                const chars = new Uint8Array(cells);
                const rgb = new Uint8Array(cells * 3);
                let bg: Uint8Array | null = null;
                let background: boolean | undefined;
                for (let cell = 0; cell < cells; cell++) {
                    const fields = lines[position++]?.split(',');
                    if (!fields || fields.length !== 11) {
                        throw new Error('Truncated or invalid cell CSV');
                    }
                    const number = (field: number): number => {
                        const value = Number(fields[field]);
                        if (!/^\d+$/.test(fields[field]) || !Number.isSafeInteger(value)) {
                            throw new Error('Invalid CSV number');
                        }
                        return value;
                    };
                    if (number(0) !== index || number(1) !== variant.columns || number(2) !== Math.floor(cell / variant.columns) || number(3) !== cell % variant.columns || !integer(number(4), 32, 126)) {
                        throw new Error('CSV cells are missing, repeated or out of order');
                    }
                    chars[cell] = number(4);
                    if (manifest.color) {
                        for (let channel = 0; channel < 3; channel++) {
                            const value = number(5 + channel);
                            if (!integer(value, 0, 255)) {
                                throw new Error('Invalid CSV color');
                            }
                            rgb[cell * 3 + channel] = value;
                        }
                        const present = fields[8] !== '';
                        if (background !== undefined && background !== present) {
                            throw new Error('Inconsistent CSV backgrounds');
                        }
                        background = present;
                        if (present) {
                            bg ??= new Uint8Array(cells * 3);
                            for (let channel = 0; channel < 3; channel++) {
                                const value = number(8 + channel);
                                if (!integer(value, 0, 255)) {
                                    throw new Error('Invalid CSV background');
                                }
                                bg[cell * 3 + channel] = value;
                            }
                        } else if (fields.slice(8).some(field => field !== '')) {
                            throw new Error('Partial CSV background');
                        }
                    } else if (fields.slice(5).some(field => field !== '')) {
                        throw new Error('Unexpected CSV colors');
                    }
                }
                const frame = new CFrameData(variant.columns, rows, chars, rgb, bg);
                variants[size].frames.push({text: frame.toText(), cframe: manifest.color ? Array.from(encodeCframe(frame)) : null});
            }
        }
        if (position !== lines.length) {
            throw new Error('Trailing CSV cells');
        }
        super({manifest, variants});
    }
}

/** One controller and a bounded decoded-frame window shared by all sizes. */
export class AdaptiveFramePlayer {
    readonly animation: AnimationController;
    readonly renderConfig = new RenderConfig();
    private columns: number;
    private readonly cache = new Map<string, Frame>();
    private readonly lookahead: number;
    private readonly capacity: number;
    private readonly byteCapacity: number;
    private cacheBytes = 0;
    private pending: Promise<void> | null = null;
    private selectionGeneration = 0;
    private preloadError: Error | null = null;

    constructor(public readonly source: MultiSizeSource, options: AdaptivePlayerOptions = {}) {
        validateMultiSizeManifest(source.manifest);
        this.animation = new AnimationController(source.manifest.fps);
        this.animation.setFrameCount(source.manifest.frame_count);
        this.columns = source.manifest.default_columns;
        this.lookahead = options.lookahead ?? 8;
        this.capacity = options.maxCachedFrames ?? 256;
        this.byteCapacity = options.maxCachedBytes ?? 32 * 1024 * 1024;
        if (!integer(this.lookahead, 0, 120) || !integer(this.capacity, source.manifest.variants.length, 65_536) || !integer(this.byteCapacity, 1, Number.MAX_SAFE_INTEGER)) {
            throw new Error('Invalid playback cache limits');
        }
    }

    private followMap = true;
    get selectedColumns(): number { return this.followMap ? (this.source.manifest.column_map?.[this.currentFrame] ?? this.source.manifest.default_columns) : this.columns; }
    followColumnMap(): void { this.selectionGeneration++; this.followMap = true; }
    setColumnMap(map: number[]): void {
        if (map.length !== this.source.manifest.frame_count || !map.every(columns => this.source.manifest.variants.some(variant => variant.columns === columns))) {
            throw new Error('Invalid per-frame column map');
        }
        this.source.manifest.column_map = [...map];
        this.source.manifest.schema_version = 2;
        this.followMap = true;
        this.selectionGeneration++;
    }
    get currentFrame(): number { return this.animation.currentFrame; }
    get cachedFrameCount(): number { return this.cache.size; }
    get cachedBytes(): number { return this.cacheBytes; }
    get lastPreloadError(): Error | null { return this.preloadError; }
    play(): void { this.animation.play(); }
    pause(): void { this.animation.pause(); }
    tick(): boolean { return this.animation.tick(); }
    seek(position: number): void { this.animation.seek(position); }
    isPlaying(): boolean { return this.animation.isPlaying(); }

    async selectColumns(columns: number): Promise<void> {
        if (!this.source.manifest.variants.some(variant => variant.columns === columns)) {
            throw new Error('Requested size is not present');
        }
        const generation = ++this.selectionGeneration;
        await this.prepare();
        if (generation === this.selectionGeneration) {
            this.columns = columns;
            this.followMap = false;
        }
    }

    async fitToColumns(available: number): Promise<number> {
        if (!Number.isFinite(available) || available <= 0) {
            throw new Error('Available columns must be positive');
        }
        const variants = this.source.manifest.variants;
        const columns = [...variants].reverse().find(variant => variant.columns <= available)?.columns ?? variants[0].columns;
        await this.selectColumns(columns);
        return this.columns;
    }

    async fitToContainer(width: number, height: number, cellWidth = 8, cellHeight = 14): Promise<number> {
        if (![width, height, cellWidth, cellHeight].every(value => Number.isFinite(value) && value > 0)) {
            throw new Error('Invalid container or cell dimensions');
        }
        const index = this.currentFrame;
        const variants = this.source.manifest.variants;
        const variant = [...variants].reverse().find(variant => variant.columns * cellWidth <= width && variant.rows[index] * cellHeight <= height) ?? variants[0];
        await this.selectColumns(variant.columns);
        this.renderConfig.fontSize = cellHeight / this.renderConfig.sizing.lineHeightRatio;
        this.renderConfig.sizing.charWidthRatio = cellWidth / this.renderConfig.fontSize;
        return this.columns;
    }

    /** Populate every width at the current time; no animation state is changed. */
    async prepare(): Promise<void> {
        const index = this.currentFrame;
        let count = 0;
        let estimatedBytes = 0;
        const limit = Math.min(this.lookahead + 1, this.source.manifest.frame_count - index, Math.floor(this.capacity / this.source.manifest.variants.length));
        while (count < limit) {
            const cost = this.source.manifest.variants.reduce((sum, variant) => sum + variant.rows[index + count] * (variant.columns * (this.source.manifest.color ? 9 : 2) + 2), 0);
            if (estimatedBytes + cost > this.byteCapacity) {
                break;
            }
            estimatedBytes += cost;
            count++;
        }
        if (count === 0) {
            throw new Error('Cache byte budget cannot hold one frame at every size');
        }
        const currentReady = this.source.manifest.variants.every(variant => this.cache.has(this.key(variant.columns, index)));
        const probe = Math.min(this.source.manifest.frame_count - 1, index + Math.floor(count / 2));
        if (currentReady && this.source.manifest.variants.every(variant => this.cache.has(this.key(variant.columns, probe)))) {
            return;
        }
        if (this.pending) {
            if (currentReady) {
                return;
            }
            await this.pending;
            return this.prepare();
        }
        const pending = this.source.readWindow(index, count).then(frames => {
            const expected = new Set<string>();
            for (let frame = index; frame < index + count; frame++) {
                for (const variant of this.source.manifest.variants) {
                    expected.add(this.key(variant.columns, frame));
                }
            }
            if (frames.length !== expected.size || frames.some(entry => !expected.delete(this.key(entry.columns, entry.index))) || expected.size !== 0) {
                throw new Error('Asset source returned an incomplete playback window');
            }
            // Insert distant frames first so the current frame is retained even
            // if a caller supplies a very small cache.
            for (const entry of [...frames].reverse()) {
                const key = this.key(entry.columns, entry.index);
                const previous = this.cache.get(key);
                if (previous) {
                    this.cacheBytes -= this.frameBytes(previous);
                }
                this.cache.delete(key);
                this.cache.set(key, entry.frame);
                this.cacheBytes += this.frameBytes(entry.frame);
                while (this.cache.size > this.capacity || this.cacheBytes > this.byteCapacity) {
                    const oldest = this.cache.keys().next().value!;
                    this.cacheBytes -= this.frameBytes(this.cache.get(oldest)!);
                    this.cache.delete(oldest);
                }
            }
        });
        this.pending = pending;
        if (currentReady) {
            // Top up while rendering the resident frame; slow network I/O must
            // not pause the controller or block a switch to another cached size.
            void pending.catch(error => {
                this.preloadError = error instanceof Error ? error : new Error(String(error));
            }).finally(() => {
                if (this.pending === pending) {
                    this.pending = null;
                }
            });
            return;
        }
        try {
            await pending;
            this.preloadError = null;
        } finally {
            if (this.pending === pending) {
                this.pending = null;
            }
        }
        // A seek/tick may have happened during I/O. Prepare its current time.
        if (this.currentFrame !== index) {
            await this.prepare();
        }
    }

    async current(): Promise<Frame> {
        await this.prepare();
        const key = this.key(this.selectedColumns, this.currentFrame);
        const frame = this.cache.get(key);
        if (!frame) {
            throw new Error('Current frame was not supplied by the asset source');
        }
        this.cache.delete(key);
        this.cache.set(key, frame);
        return frame;
    }

    async render(canvas: HTMLCanvasElement): Promise<void> {
        const generation = this.selectionGeneration;
        const frame = await this.current();
        if (generation !== this.selectionGeneration) {
            return;
        }
        if (frame.cframe) {
            renderToCanvas(frame.cframe, canvas, this.renderConfig);
        } else {
            renderTextToCanvas(canvas, frame.content, this.renderConfig);
        }
    }

    private key(columns: number, index: number): string {
        return columns + ':' + index;
    }

    private frameBytes(frame: Frame): number {
        const color = frame.cframe;
        return frame.content.length * 2 + (color ? color.chars.byteLength + color.rgb.byteLength + (color.bgRgb?.byteLength ?? 0) : 0);
    }
}
