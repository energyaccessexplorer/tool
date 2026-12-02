// Reads the bands a dataset needs out of a band-planar GeoTIFF with one range
// request each, after one for the header. Paver writes every band as a
// contiguous run, so a band is a single span of the file and adjacent bands
// merge into one.

export type Span = {
	offset: number,
	length: number,
};

export type Directory = {
	readonly SamplesPerPixel?: number,
	readonly PlanarConfiguration?: number,
	readonly StripOffsets?: ArrayLike<number>,
	readonly StripByteCounts?: ArrayLike<number>,
	readonly TileOffsets?: ArrayLike<number>,
	readonly TileByteCounts?: ArrayLike<number>,
};

// Holds the IFD and its arrays for every raster paver publishes.
export const HEADER_LENGTH = 65536;

// The spans holding the samples' blocks, adjacent ones merged. Null when a
// sample's blocks are not one run of the file: pixel-interleaved files, and
// planes whose strips alternate between bands. Those are read whole.
export function band_spans(directory: Directory, samples: readonly number[]): Span[] | null {
	const count = directory.SamplesPerPixel ?? 1;
	const planar = count === 1 || directory.PlanarConfiguration === 2;

	const offsets = directory.StripOffsets ?? directory.TileOffsets;
	const lengths = directory.StripByteCounts ?? directory.TileByteCounts;

	if (!planar || !offsets || !lengths || offsets.length % count !== 0) return null;

	const blocks = offsets.length / count;
	const spans: Span[] = [];

	for (const s of [...new Set(samples)]) {
		if (s < 0 || s >= count) return null;

		const first = s * blocks;
		const offset = offsets[first]!;
		let end = offset;

		for (let i = first; i < first + blocks; i++) {
			if (offsets[i] !== end) return null;
			end += lengths[i]!;
		}

		spans.push({ offset, "length": end - offset });
	}

	spans.sort((a, b) => a.offset - b.offset);

	return spans.reduce<Span[]>((merged, span) => {
		const last = merged.at(-1);

		if (last && last.offset + last.length === span.offset) last.length += span.length;
		else merged.push({ ...span });

		return merged;
	}, []);
}

type Loaded = {
	offset: number,
	data: ArrayBuffer,
};

// The source geotiff.js reads a file through. Slices inside a loaded span
// come from memory; every other slice is fetched with its own range request.
export class SpanSource {
	readonly url: string;
	readonly loaded: Loaded[];

	constructor(url: string, loaded: Loaded[]) {
		this.url = url;
		this.loaded = loaded;
	}

	async load(span: Span, signal?: AbortSignal): Promise<void> {
		if (this.covering(span)) return;

		const r = await fetch(this.url, {
			"headers": { "Range": `bytes=${span.offset}-${span.offset + span.length - 1}` },
			...(signal ? { signal } : {}),
		});

		if (r.status !== 206) {
			await r.body?.cancel();
			throw new Error(`range ${span.offset}+${span.length} of ${this.url} gave ${r.status}`);
		}

		this.loaded.push({ "offset": span.offset, "data": await r.arrayBuffer() });
	}

	async fetch(slices: readonly Span[], signal?: AbortSignal): Promise<ArrayBuffer[]> {
		return Promise.all(slices.map(async slice => {
			if (!this.covering(slice)) await this.load(slice, signal);

			const { offset, data } = this.covering(slice)!;
			const start = slice.offset - offset;

			return data.slice(start, start + slice.length);
		}));
	}

	covering(slice: Span): Loaded | undefined {
		return this.loaded.find(({ offset, data }) =>
			slice.offset >= offset && slice.offset + slice.length <= offset + data.byteLength);
	}
}

export type Opened =
	{ whole: ArrayBuffer } |
	{ source: SpanSource };

// Asks for the header. A server that ignores Range answers with the whole
// file, and a file shorter than the header comes whole too.
export async function open_ranged(url: string, signal?: AbortSignal): Promise<Opened> {
	const r = await fetch(url, {
		"headers": { "Range": `bytes=0-${HEADER_LENGTH - 1}` },
		...(signal ? { signal } : {}),
	});

	if (r.status !== 200 && r.status !== 206) {
		await r.body?.cancel();
		throw new Error(`${url} gave ${r.status}`);
	}

	const data = await r.arrayBuffer();

	if (r.status === 200 || data.byteLength < HEADER_LENGTH) return { "whole": data };

	return { "source": new SpanSource(url, [{ "offset": 0, data }]) };
}
