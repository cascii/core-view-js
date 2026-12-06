import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {AdaptiveFramePlayer, BinaryMultiSizeSource, ByteSource, CsvMultiSizeSource, HttpByteSource, JsonMultiSizeSource, MemoryByteSource, MultiSizeJson, MultiSizeSource, SizeFrame} from '../src/multisize';
import {LoopMode} from '../src/animation';

type ByteRead = {start: number; length: number};
type Deferred<T> = {promise: Promise<T>; resolve: (value: T) => void; reject: (reason: Error) => void};

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((done, fail) => {resolve = done; reject = fail;});
    return {promise, resolve, reject};
}

function fixture(): MultiSizeJson {
    return JSON.parse(readFileSync(new URL('./fixtures/multisize.json', import.meta.url), 'utf8')) as MultiSizeJson;
}

function binary(): Uint8Array {
    return new Uint8Array(readFileSync(new URL('./fixtures/multisize.bin', import.meta.url)));
}

class RecordingBytes implements ByteSource {
    readonly reads: ByteRead[] = [];
    readonly byteLength: number;

    constructor(private readonly bytes: Uint8Array) {
        this.byteLength = bytes.length;
    }

    async read(start: number, length: number): Promise<Uint8Array> {
        this.reads.push({start, length});
        return new MemoryByteSource(this.bytes).read(start, length);
    }
}

class ControlledSource implements MultiSizeSource {
    readonly manifest = fixture().manifest;
    readonly pending = deferred<SizeFrame[]>();
    readonly backing = new JsonMultiSizeSource(fixture());
    calls = 0;

    async readWindow(start: number, count: number): Promise<SizeFrame[]> {
        this.calls++;
        if (this.calls === 1) {
            return this.pending.promise;
        }
        return this.backing.readWindow(start, count);
    }
}

describe('multi-size format conformance', () => {
    it('decodes the Rust golden binary byte-for-byte including optional backgrounds', async () => {
        const source = await BinaryMultiSizeSource.open(new MemoryByteSource(binary()));
        const json = new JsonMultiSizeSource(fixture());
        const frames = await source.readWindow(0, 4);
        const expected = await json.readWindow(0, 4);
        expect(source.manifest).toEqual(json.manifest);
        expect(frames).toEqual(expected);
        expect(frames[0].frame.cframe?.bgRgb).not.toBeNull();
        expect(frames[2].frame.cframe?.bgRgb).toBeNull();
        expect(frames.some(entry => entry.frame.content.includes('"'))).toBe(true);
        expect(frames.some(entry => entry.frame.content.includes(','))).toBe(true);
    });

    it('reads a time window for all sizes in one contiguous payload request', async () => {
        const bytes = new RecordingBytes(binary());
        const source = await BinaryMultiSizeSource.open(bytes);
        const before = bytes.reads.length;
        const frames = await source.readWindow(1, 2);
        expect(bytes.reads.length - before).toBe(1);
        expect(frames.map(frame => [frame.index, frame.columns])).toEqual([[1, 2], [1, 3], [2, 2], [2, 3]]);
        expect(bytes.reads.at(-1)!.length).toBeLessThan(binary().length);
    });

    it('reads the Rust cell CSV without losing commas, quotes or backgrounds', async () => {
        const csv = readFileSync(new URL('./fixtures/multisize.csv', import.meta.url), 'utf8');
        const source = new CsvMultiSizeSource(fixture().manifest, csv);
        expect(await source.readWindow(0, 4)).toEqual(await new JsonMultiSizeSource(fixture()).readWindow(0, 4));
        expect(() => new CsvMultiSizeSource(fixture().manifest, csv.split('\n').slice(0, 3).join('\n'))).toThrow();
        expect(() => new CsvMultiSizeSource(fixture().manifest, csv.replace(',0,0,32,', ',0,1,32,'))).toThrow();
    });

    it('rejects truncated, trailing and corrupt indices before decoding', async () => {
        const bytes = binary();
        for (const end of [0, 4, 15, 16, bytes.length - 1]) {
            await expect(BinaryMultiSizeSource.open(new MemoryByteSource(bytes.subarray(0, end)))).rejects.toThrow();
        }
        const trailing = new Uint8Array(bytes.length + 1);
        trailing.set(bytes);
        await expect(BinaryMultiSizeSource.open(new MemoryByteSource(trailing))).rejects.toThrow();
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const start = 16 + view.getUint32(8, true);
        for (const offset of [4, 8, 12, start, start + 4, start + 8, start + 16, start + 20]) {
            const corrupt = bytes.slice();
            corrupt[offset] ^= 255;
            await expect(BinaryMultiSizeSource.open(new MemoryByteSource(corrupt))).rejects.toThrow();
        }
    });

    it('rejects invalid manifests, JSON payloads and window requests', async () => {
        for (const change of [
            (asset: MultiSizeJson) => {asset.manifest.fps = 0;},
            (asset: MultiSizeJson) => {asset.manifest.default_columns = 99;},
            (asset: MultiSizeJson) => {asset.manifest.variants[1].columns = 2;},
            (asset: MultiSizeJson) => {asset.manifest.variants[0].rows = [];},
            (asset: MultiSizeJson) => {asset.variants[0].frames.pop();},
        ]) {
            const asset = fixture();
            change(asset);
            expect(() => new JsonMultiSizeSource(asset)).toThrow();
        }
        const asset = fixture();
        asset.variants[0].frames[0].text = 'wrong';
        await expect(new JsonMultiSizeSource(asset).readWindow(0, 1)).rejects.toThrow();
        const source = await BinaryMultiSizeSource.open(new MemoryByteSource(binary()));
        await expect(source.readWindow(-1, 1)).rejects.toThrow();
        await expect(source.readWindow(0, 0)).rejects.toThrow();
        await expect(source.readWindow(4, 1)).rejects.toThrow();
    });

    it('handles servers with and without HTTP Range support', async () => {
        for (const ranges of [false, true]) {
            const bytes = binary();
            const requests: string[] = [];
            const fetcher: typeof fetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
                const range = (init?.headers as Record<string, string>).Range;
                requests.push(range);
                if (!ranges) {
                    return new Response(bytes.slice().buffer as ArrayBuffer, {status: 200});
                }
                const [, startText, endText] = range.match(/^bytes=(\d+)-(\d+)$/)!;
                const start = Number(startText);
                const end = Number(endText);
                return new Response(bytes.slice(start, end + 1).buffer as ArrayBuffer, {status: 206, headers: {'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length}});
            };
            const source = await BinaryMultiSizeSource.open(new HttpByteSource('https://example.test/frames.bin', fetcher));
            expect((await source.readWindow(2, 1)).length).toBe(2);
            expect(requests.length).toBe(ranges ? 4 : 1);
        }
    });

    it('binds injected fetch functions to the global receiver used by browser fetch', async () => {
        const bytes = binary();
        const fetcher: typeof fetch = async function(this: unknown): Promise<Response> {
            expect(this).toBe(globalThis);
            return new Response(bytes.slice().buffer as ArrayBuffer);
        };
        await BinaryMultiSizeSource.open(new HttpByteSource('https://example.test/frames.bin', fetcher));
    });

    it('rejects malformed HTTP Range responses', async () => {
        const fetcher: typeof fetch = async (): Promise<Response> => new Response(new ArrayBuffer(16), {status: 206, headers: {'Content-Range': 'bytes 2-17/100'}});
        await expect(BinaryMultiSizeSource.open(new HttpByteSource('https://example.test/frames.bin', fetcher))).rejects.toThrow('invalid byte range');
    });
});

describe('adaptive playback', () => {
    it('switches sizes while playing without changing frame, FPS, range or loop state', async () => {
        const player = new AdaptiveFramePlayer(new JsonMultiSizeSource(fixture()));
        await player.prepare();
        player.animation.setFps(12);
        player.animation.setRange(0.25, 1);
        player.animation.setLoopMode(LoopMode.Once);
        player.seek(0.5);
        player.play();
        const index = player.currentFrame;
        const interval = player.animation.intervalMs();
        await player.selectColumns(2);
        expect(player.currentFrame).toBe(index);
        expect(player.isPlaying()).toBe(true);
        expect(player.animation.intervalMs()).toBe(interval);
        expect(player.animation.range()).toEqual([0.25, 1]);
        expect(player.animation.loopMode).toBe(LoopMode.Once);
        expect((await player.current()).dimensions()[0]).toBe(2);
        await player.selectColumns(3);
        expect(player.currentFrame).toBe(index);
        player.tick();
        expect(player.currentFrame).toBe(index + 1);
        player.pause();
        await player.selectColumns(2);
        expect(player.isPlaying()).toBe(false);
    });

    it('keeps the old size on failed loading and rejects ungenerated sizes', async () => {
        const source = new ControlledSource();
        const player = new AdaptiveFramePlayer(source);
        const selection = player.selectColumns(2);
        source.pending.reject(new Error('offline'));
        await expect(selection).rejects.toThrow('offline');
        expect(player.selectedColumns).toBe(3);
        await expect(player.selectColumns(55)).rejects.toThrow('not present');
    });

    it('makes the latest resize win and follows seeks that happen during I/O', async () => {
        const source = new ControlledSource();
        const player = new AdaptiveFramePlayer(source, {lookahead: 0});
        const first = player.selectColumns(2);
        const last = player.selectColumns(3);
        player.seek(1);
        source.pending.resolve(await source.backing.readWindow(0, 1));
        await Promise.all([first, last]);
        expect(player.selectedColumns).toBe(3);
        expect(player.currentFrame).toBe(3);
        expect((await player.current()).content).toBe(fixture().variants[1].frames[3].text);
    });

    it('chooses the largest fitting size and clamps below the smallest size', async () => {
        const player = new AdaptiveFramePlayer(new JsonMultiSizeSource(fixture()));
        expect(await player.fitToColumns(2.5)).toBe(2);
        expect(await player.fitToColumns(1)).toBe(2);
        expect(await player.fitToContainer(24, 28, 8, 14)).toBe(3);
        expect(await player.fitToContainer(16, 28, 8, 14)).toBe(2);
        await expect(player.fitToColumns(0)).rejects.toThrow();
    });

    it('bounds decoded cache size across repeated seeks and size changes', async () => {
        const player = new AdaptiveFramePlayer(new JsonMultiSizeSource(fixture()), {lookahead: 1, maxCachedFrames: 4, maxCachedBytes: 512});
        for (let i = 0; i < 30; i++) {
            player.seek((i % 4) / 3);
            await player.selectColumns(i % 2 ? 2 : 3);
            expect((await player.current()).dimensions()[0]).toBe(player.selectedColumns);
            expect(player.cachedFrameCount).toBeLessThanOrEqual(4);
            expect(player.cachedBytes).toBeLessThanOrEqual(512);
        }
    });

    it('tops up ahead without blocking playback or a cached size switch', async () => {
        const backing = new JsonMultiSizeSource(fixture());
        const slow = deferred<SizeFrame[]>();
        let requests = 0;
        const source: MultiSizeSource = {
            manifest: backing.manifest,
            readWindow: async (start: number, count: number): Promise<SizeFrame[]> => {
                requests++;
                return requests === 1 ? backing.readWindow(start, count) : slow.promise;
            },
        };
        const player = new AdaptiveFramePlayer(source, {lookahead: 2});
        await player.prepare();
        player.animation.setCurrentFrame(2);
        player.play();
        await player.selectColumns(2);
        expect(player.isPlaying()).toBe(true);
        expect(player.currentFrame).toBe(2);
        expect(player.selectedColumns).toBe(2);
        expect(requests).toBe(2);
        slow.resolve(await backing.readWindow(2, 2));
        await Promise.resolve();
    });

    it('rejects budgets too small for an instant switch and incomplete providers', async () => {
        const player = new AdaptiveFramePlayer(new JsonMultiSizeSource(fixture()), {maxCachedBytes: 1});
        await expect(player.prepare()).rejects.toThrow('budget');
        const source: MultiSizeSource = {manifest: fixture().manifest, readWindow: async (): Promise<SizeFrame[]> => []};
        await expect(new AdaptiveFramePlayer(source).prepare()).rejects.toThrow('incomplete');
    });
});

it('follows a v2 per-frame map through seeks and live edits without changing the clock', async () => {
    const bytes = new Uint8Array(readFileSync(new URL('./fixtures/multisize-v2.bin', import.meta.url)));
    const source = await BinaryMultiSizeSource.open(new MemoryByteSource(bytes));
    const player = new AdaptiveFramePlayer(source);
    expect(player.selectedColumns).toBe(2);
    player.seek(1 / 3);
    expect(player.selectedColumns).toBe(3);
    expect((await player.current()).dimensions()[0]).toBe(3);
    const index = player.currentFrame;
    player.setColumnMap([3, 2, 3, 2]);
    expect(player.currentFrame).toBe(index);
    expect(player.selectedColumns).toBe(2);
    await player.selectColumns(3);
    expect(player.selectedColumns).toBe(3);
    player.followColumnMap();
    expect(player.selectedColumns).toBe(2);
    expect(() => player.setColumnMap([9, 9, 9, 9])).toThrow();
});

it('preserves v2 map semantics for JSON and CSV and rejects missing or unknown map entries', async () => {
    const asset = JSON.parse(readFileSync(new URL('./fixtures/multisize-v2.json', import.meta.url),'utf8')) as MultiSizeJson;
    const csv = readFileSync(new URL('./fixtures/multisize.csv', import.meta.url),'utf8');
    for (const source of [new JsonMultiSizeSource(asset),new CsvMultiSizeSource(asset.manifest,csv)]) {
        const player = new AdaptiveFramePlayer(source);
        expect((await player.current()).dimensions()[0]).toBe(2);
        player.seek(1 / 3);
        expect((await player.current()).dimensions()[0]).toBe(3);
    }
    const invalid = structuredClone(asset);
    invalid.manifest.column_map = [2,3,99,3];
    expect(() => new JsonMultiSizeSource(invalid)).toThrow();
    delete invalid.manifest.column_map;
    expect(() => new JsonMultiSizeSource(invalid)).toThrow();
});

it('following a legacy asset resumes its default width', async () => {
    const player = new AdaptiveFramePlayer(new JsonMultiSizeSource(fixture()));
    await player.selectColumns(2);
    player.followColumnMap();
    expect(player.selectedColumns).toBe(3);
});
