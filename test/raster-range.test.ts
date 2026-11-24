import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { range_supported } from '../src/raster-range.ts';

describe('range_supported', () => {
	it('accepts 206, rejects other statuses and network failures, and cancels bodies', async () => {
		const calls: any[] = [];
		let cancelled = 0;
		const fetch = async (url: string) => {
			calls.push(url);
			return {
				"status": url.includes('yes') ? 206 : 200,
				"body": { "cancel": async () => { cancelled++; } },
			};
		};
		Object.assign(globalThis, { fetch });

		assert.equal(await range_supported('https://one.test/yes.tif'), true);
		assert.equal(await range_supported('https://two.test/no.tif'), false);
		assert.equal(cancelled, 2);

		Object.assign(globalThis, {
			"fetch": async () => { throw new Error('CORS'); },
		});
		assert.equal(await range_supported('https://three.test/no.tif'), false);
	});

	it('caches the probe per origin, not per file', async () => {
		const calls: string[] = [];
		Object.assign(globalThis, {
			"fetch": async (url: string) => {
				calls.push(url);
				return { "status": 206, "body": null };
			},
		});

		const first = range_supported('https://cache.test/a.tif');
		const second = range_supported('https://cache.test/b.tif');
		assert.deepEqual(await Promise.all([first, second]), [true, true]);
		await range_supported('https://cache.test/c.tif');
		await range_supported('https://other.test/a.tif');
		assert.equal(calls.filter(u => u.startsWith('https://cache.test')).length, 1);
		assert.equal(calls.filter(u => u.startsWith('https://other.test')).length, 1);
	});
});
