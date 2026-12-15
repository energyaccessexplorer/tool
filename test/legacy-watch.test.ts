import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
	classifyMarker,
	isLegacyHost,
	throttled,
} from '../src/legacy-watch.ts';

describe('legacy-watch: classifyMarker', () => {
	it('keeps a legacy marker present', () => {
		assert.equal(classifyMarker(200, 'basic', '{"legacy":true}'), 'present');
	});

	it('treats a missing marker as moved', () => {
		assert.equal(classifyMarker(404, 'basic', null), 'moved');
		assert.equal(classifyMarker(410, 'basic', null), 'moved');
	});

	it('treats a replaced marker or non-JSON 200 as moved', () => {
		assert.equal(classifyMarker(200, 'basic', '{"legacy":false}'), 'moved');
		assert.equal(classifyMarker(200, 'basic', '{}'), 'moved');
		assert.equal(classifyMarker(200, 'basic', '<!DOCTYPE html>'), 'moved');
	});

	it('treats a redirect as moved', () => {
		assert.equal(classifyMarker(0, 'opaqueredirect', null), 'moved');
	});

	it('ignores status zero and server errors as unknown', () => {
		assert.equal(classifyMarker(0, 'error', null), 'unknown');
		assert.equal(classifyMarker(503, 'basic', null), 'unknown');
		assert.equal(classifyMarker(500, 'basic', null), 'unknown');
	});

	it('runs only on energyaccessexplorer.org', () => {
		assert.equal(isLegacyHost('www.energyaccessexplorer.org'), true);
		assert.equal(isLegacyHost('admin.energyaccessexplorer.org'), true);
		assert.equal(isLegacyHost('eae.localhost'), false);
		assert.equal(isLegacyHost(''), false);
	});

	it('throttles checks to once per minute', () => {
		assert.equal(throttled(0, 0, 60_000), false);
		assert.equal(throttled(59_999, 0, 60_000), false);
		assert.equal(throttled(60_000, 0, 60_000), true);
	});
});
