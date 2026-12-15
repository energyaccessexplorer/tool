// Watches the marker file only the legacy deployment serves. When the marker
// disappears, or the host starts redirecting, the page has been replaced by
// the new stack and a reload picks up the new build.

export type MarkerStatus = 'present' | 'moved' | 'unknown';

export function classifyMarker(status: number, type: string, body: string | null): MarkerStatus {
	if (type === 'opaqueredirect') return 'moved';
	if (status === 404 || status === 410) return 'moved';
	if (status === 0 || status >= 500) return 'unknown';

	if (status >= 200 && status < 300) {
		if (body === null) return 'unknown';

		try {
			const json: unknown = JSON.parse(body);
			const legacy = typeof json === 'object' && json !== null ? (json as Record<string, unknown>)['legacy'] : undefined;
			return legacy === true ? 'present' : 'moved';
		}
		catch {
			return 'moved';
		}
	}

	return 'unknown';
}

export function isLegacyHost(hostname: string): boolean {
	return hostname.endsWith('energyaccessexplorer.org');
}

export function throttled(now: number, last: number, interval: number): boolean {
	return now - last >= interval;
}

const MARKER_URL = '/tool/legacy.json';
const CHECK_INTERVAL = 5 * 60 * 1000;
const MIN_CHECK_INTERVAL = 60 * 1000;

async function markerStatus(): Promise<MarkerStatus> {
	try {
		const response = await fetch(MARKER_URL, { "cache": "no-store", "redirect": "manual" });
		const body = response.status >= 200 && response.status < 300 ? await response.text() : null;
		return classifyMarker(response.status, response.type, body);
	}
	catch {
		return 'unknown';
	}
}

function watch(): void {
	if (!isLegacyHost(location.hostname)) return;

	let last = 0;
	let moved = false;

	const check = async (): Promise<void> => {
		if (moved) return;

		const now = Date.now();
		if (!throttled(now, last, MIN_CHECK_INTERVAL)) return;
		last = now;

		if (await markerStatus() === 'moved') {
			moved = true;
			location.reload();
		}
	};

	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') void check();
	});
	window.addEventListener('focus', () => { void check(); });
	setInterval(() => { void check(); }, CHECK_INTERVAL);
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') watch();
