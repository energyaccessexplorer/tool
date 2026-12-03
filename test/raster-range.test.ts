import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { band_spans, open_ranged, SpanSource, HEADER_LENGTH, type Opened } from '../src/raster-range.ts';

// Three band planes of four strips each, laid out band after band.
const planar = {
	"SamplesPerPixel":     3,
	"PlanarConfiguration": 2,
	"StripOffsets":        [100, 110, 120, 130, 140, 145, 150, 155, 160, 170, 180, 190],
	"StripByteCounts":     [10, 10, 10, 10, 5, 5, 5, 5, 10, 10, 10, 10],
};

type Request = { url: string, range: string | undefined };

function ranged(o: Opened): SpanSource {
	if (!('source' in o)) throw new Error('read the whole file, expected ranges');
	return o.source;
}

function whole(o: Opened): ArrayBuffer {
	if (!('whole' in o)) throw new Error('read ranges, expected the whole file');
	return o.whole;
}

function serve(file: Uint8Array, status = 206) {
	const requests: Request[] = [];

	Object.assign(globalThis, {
		"fetch": async (url: string, init?: { headers?: Record<string, string> }) => {
			const range = init?.headers?.['Range'];
			requests.push({ url, range });

			const m = range?.match(/^bytes=(\d+)-(\d+)$/);
			const body = (status === 206 && m) ? file.slice(+m[1]!, +m[2]! + 1) : file;

			return {
				status,
				"body":        { "cancel": async () => {} },
				"arrayBuffer": async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			};
		},
	});

	return requests;
}

describe('band_spans', () => {
	it('gives each band one span and merges adjacent bands', () => {
		assert.deepEqual(band_spans(planar, [0, 2]), [{ "offset": 100, "length": 40 }, { "offset": 160, "length": 40 }]);
		assert.deepEqual(band_spans(planar, [0, 1]), [{ "offset": 100, "length": 60 }]);
		assert.deepEqual(band_spans(planar, [0, 1, 2]), [{ "offset": 100, "length": 100 }]);
	});

	it('reads tiles like strips', () => {
		const tiled = {
			"SamplesPerPixel":     2,
			"PlanarConfiguration": 2,
			"TileOffsets":         [10, 20, 30, 40],
			"TileByteCounts":      [10, 10, 10, 10],
		};

		assert.deepEqual(band_spans(tiled, [1]), [{ "offset": 30, "length": 20 }]);
	});

	it('takes a single band whatever its planar configuration', () => {
		assert.deepEqual(band_spans({ "StripOffsets": [8, 18], "StripByteCounts": [10, 4] }, [0]), [{ "offset": 8, "length": 14 }]);
	});

	it('refuses layouts a band cannot be read from in one span', () => {
		assert.equal(band_spans({ ...planar, "PlanarConfiguration": 1 }, [0]), null);

		const alternating = {
			...planar,
			"StripOffsets": [100, 130, 160, 190, 110, 140, 170, 200, 120, 150, 180, 210],
		};
		assert.equal(band_spans(alternating, [0]), null);

		assert.equal(band_spans(planar, [3]), null);
		assert.equal(band_spans({ "SamplesPerPixel": 3, "PlanarConfiguration": 2 }, [0]), null);
	});
});

describe('open_ranged', () => {
	const file = Uint8Array.from({ "length": HEADER_LENGTH + 500 }, (_, i) => i % 251);

	it('asks for the header, then one range per span, and serves slices from memory', async () => {
		const requests = serve(file);

		const source = ranged(await open_ranged('https://x.test/a.tif'));
		await source.load({ "offset": HEADER_LENGTH + 100, "length": 200 });
		await source.load({ "offset": HEADER_LENGTH + 150, "length": 50 });

		const [a, b] = await source.fetch([
			{ "offset": 10, "length": 4 },
			{ "offset": HEADER_LENGTH + 120, "length": 3 },
		]);

		assert.deepEqual(new Uint8Array(a!), file.slice(10, 14));
		assert.deepEqual(new Uint8Array(b!), file.slice(HEADER_LENGTH + 120, HEADER_LENGTH + 123));
		assert.deepEqual(requests.map(r => r.range), [
			`bytes=0-${HEADER_LENGTH - 1}`,
			`bytes=${HEADER_LENGTH + 100}-${HEADER_LENGTH + 299}`,
		]);
	});

	it('fetches a slice outside what was loaded with its own range', async () => {
		const requests = serve(file);

		const source = ranged(await open_ranged('https://x.test/a.tif'));

		const [c] = await source.fetch([{ "offset": HEADER_LENGTH + 400, "length": 8 }]);

		assert.deepEqual(new Uint8Array(c!), file.slice(HEADER_LENGTH + 400, HEADER_LENGTH + 408));
		assert.equal(requests.length, 2);
	});

	it('keeps the whole file when the server ignores Range or the file is shorter than the header', async () => {
		serve(file, 200);
		assert.equal(whole(await open_ranged('https://x.test/a.tif')).byteLength, file.byteLength);

		serve(file.slice(0, 1000));
		assert.equal(whole(await open_ranged('https://x.test/b.tif')).byteLength, 1000);
	});

	it('rejects other statuses, and a span load answered without a range', async () => {
		serve(file, 404);
		await assert.rejects(open_ranged('https://x.test/a.tif'));

		serve(file, 200);
		const source = new SpanSource('https://x.test/a.tif', []);
		await assert.rejects(source.load({ "offset": 0, "length": 10 }));
	});
});
