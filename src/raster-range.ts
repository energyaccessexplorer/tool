// One byte proves both things the lazy reader needs: the server honours Range,
// and CORS lets this origin make that request. The probe is cached per origin;
// a response with another status is cancelled before it downloads a body.
const probes = new Map<string, Promise<boolean>>();

export function range_supported(url: string): Promise<boolean> {
	const origin = new URL(url, globalThis.location?.href ?? 'http://localhost/').origin;
	let probe = probes.get(origin);

	if (!probe) {
		probe = (async () => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 10000);

			try {
				const r = await fetch(url, { "headers": { "Range": "bytes=0-0" }, "signal": controller.signal });
				await r.body?.cancel();
				return r.status === 206;
			} catch {
				return false;
			} finally {
				clearTimeout(timer);
			}
		})();
		probes.set(origin, probe);
	}

	return probe;
}
