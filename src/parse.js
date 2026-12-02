import Toast from './toast.js';

import { t } from './translate.js';

import {
	super_error,
	coordinates_to_raster_pixel,
} from './utils.js';

import {
	drawcanvas as plot_drawcanvas,
} from './plot.js';

import {
	style_ready,
} from './mapbox.js';

import {
	aggregation_band_key,
	band_samples,
} from './area-scores.ts';

import {
	band_spans,
	open_ranged,
} from './raster-range.ts';

import {
	and,
	ce,
	has,
	maybe,
	nil,
	or,
	same,
	until,
	Whatever,
} from '../lib/helpers.js';

// Fetching is deliberately not gated on mapbox's style. The style is only
// needed to *apply* data (add_source/add_layers), so the parsers wait for it
// there, where the requirement actually lives. Gating the fetch here put every
// dataset download behind the style load — and behind a timer the browser
// throttles while the tab is hidden.
function storage_url(endpoint) {
	return endpoint.match(/^(blob:)?http/) ? endpoint : EAE['settings'].storage + endpoint;
};

async function fetchcheck(endpoint, format) {
	endpoint = storage_url(endpoint);

	return fetch_unstalled(endpoint)
		.catch(_ => {
			fail.call(this);
			throw new Error(`Network error: Could not fetch ${format} from ${endpoint}`);
		})
		.then(r => {
			if (r && r.ok && r.status < 400) return r;
			else {
				fail.call(this);
				throw new Error(`${format} Endpoint gave ${r.status} response.`);
			}
		});
};

const STALL_TIMEOUT = 30000;

// geotiff 1.0.4 names its decoder worker relative to the page, so the pool
// gets one with the URL the deps step ships it at. A worker that never starts
// hangs every decode handed to it: the pool is used only once a decode through
// it has come back, and rasters decode on the main thread otherwise.
const DECODER_WORKER = '../lib/decoder.worker.1936c0d9.js';
const DECODER_PROBE_TIMEOUT = 5000;

let decoder;

function decoder_pool() {
	if (!decoder) decoder = decoder_start();

	return decoder;
};

async function decoder_start() {
	let worker, pool;

	try {
		worker = new Worker(new URL(DECODER_WORKER, import.meta.url));
		pool = new GeoTIFF.Pool(4, worker);

		const started = await Promise.race([
			pool.decode({ "Compression": 1 }, new ArrayBuffer(4)).then(() => true, () => false),
			new Promise(resolve => setTimeout(resolve, DECODER_PROBE_TIMEOUT, false)),
		]);

		if (started) return pool;
	} catch (err) {
		console.warn(err);
	}

	console.warn("geotiff: the decoder worker did not start, decoding on the main thread");

	// Pool.destroy() also awaits the failed init and rejects outside the decode.
	worker?.terminate();

	return null;
};

// A hung fetch would keep its dataset loading forever. The bound is idle time,
// not total time, so large downloads on slow links still complete.
async function fetch_unstalled(endpoint) {
	const controller = new AbortController();

	let timer;
	const arm = () => {
		clearTimeout(timer);
		timer = setTimeout(() => controller.abort(), STALL_TIMEOUT);
	};

	arm();

	let r;
	try {
		r = await fetch(endpoint, { "signal": controller.signal });
	} catch (err) {
		clearTimeout(timer);
		throw err;
	}

	if (!r.body) {
		clearTimeout(timer);
		return r;
	}

	const body = r.body.pipeThrough(new TransformStream({
		transform(chunk, out) {
			arm();
			out.enqueue(chunk);
		},
		flush() {
			clearTimeout(timer);
		},
	}));

	return new Response(body, {
		"status":     r.status,
		"statusText": r.statusText,
		"headers":    r.headers,
	});
};

export function fail(msg = "") {
	if (this === OUTLINE) {
		super_error("Dataset error", `
Failed to process dataset '${this.name}'.
This is fatal. Thanks for all the fish.

${msg}`);
		return;
	}

	new Toast({ "label": t(window.LOCALE, 'toast.dataset_error.process_label'), "caption": t(window.LOCALE, 'toast.dataset_error.process', { "name": this.name }), "variant": 'error' }).show();

	this.disable(msg);
};

export function csv() {
	if (this.csv.data) return;

	return fetchcheck.call(this, this.csv.endpoint, "CSV")
		.then(d => d.text())
		.then(r => this.csv.data = d3.csvParse(r, d3.autoType))
		.then(table_setup.bind(this));
};

function table_setup() {
	switch (this.type) {
	case 'raster-valued': {
		this.csv.key = this.csv.data.columns[0];
		this.csv.column = this.csv.data.columns[1];
		break;
	}

	default: {
		// TODO: polygons_valued_columns will get replaced with
		//
		// this.csv.key = this.csv.data.columns[0];
		// this.csv.column = this.config.csv_column;
		//
		this.csv.key = maybe(this.config, 'polygons_valued_columns', 'key') || this.csv.data.columns[0];
		this.csv.column = maybe(this.config, 'polygons_valued_columns', 'value') || this.config.csv_column;
		break;
	}
	}

	this.csv.table = table_refresh.call(this);

	if (or(this.domain,
	       !this.csv.table,
	       this.type === 'polygons-boundaries'))
		return;

	const arr = [];
	for (const i in this.csv.table) arr[i] = this.csv.table[i];

	// EAE-498: d3.min/max skip nulls, but if *every* cell for this column is
	// missing there is no domain to speak of — leave it unset rather than
	// { min: undefined, max: undefined }.
	if (!arr.some(x => x !== null && x !== undefined)) return;

	const min = d3.min(arr);
	const max = d3.max(arr);

	this.domain = { min, max };
	this._domain = { min, max };
};

function table_refresh() {
	const table = {};
	const data = this.csv.data;
	const k = this.csv.key;
	const v = this.type.match(/-timeline/) ? STATE.timeline : this.csv.column;

	for (const r of data) {
		// EAE-498: an empty cell means "no data", not 0%. Store null so callers
		// can tell missing apart from a real zero.
		const raw = r[v];
		if (raw === "" || raw === null || raw === undefined) {
			table[r[k]] = null;
			continue;
		}
		const n = +raw;
		table[r[k]] = isNaN(n) ? raw : n;
	}

	return table;
};

// Other datasets read these rasters under their own settings, so every band
// stays decoded: the outline, divisions (their indicators), mutant hosts and
// timelines, whose bands are dates.
function raster_shared() {
	return this === OUTLINE
		|| !!this.timeline
		|| !!maybe(GEOGRAPHY, 'configuration', 'divisions')?.some(d => d.dataset_id === this.dataset_id)
		|| Array.from(DST.values()).some(d => d.config?.hosts?.includes(this.id));
};

// Multi-band contract: band 1 = near (display), band 2 = area-weighted sum,
// band 3 = area-weighted average. Only a file with three bands HAS aggregation
// bands: a two-band data+Alpha raster would otherwise hand its alpha channel
// to `sum`, and a SUM-aggregated dataset would then aggregate transparency as
// if it were the data. Everything else -- legacy single-band included -- falls
// back to band 1.
//
// Each band costs a fetch and a full decode, so a raster only this dataset
// reads takes just near plus the band aggregation_band() will read: null
// means every band.
function raster_own_band(count) {
	return (count >= 3 && !raster_shared.call(this)) ? aggregation_band_key(this) : null;
};

function own_samples(own_band) {
	return [...new Set([0, band_samples[own_band]])];
};

// Fetches what raster() decodes, nothing decoded yet: over ranges just the
// bands this dataset reads, otherwise the whole file.
export async function raster_fetch(signal) {
	const url = storage_url(this.raster.endpoint);

	try {
		const opened = await open_ranged(url, signal);
		if (opened.whole) return GeoTIFF.fromArrayBuffer(opened.whole);

		const tiff = await GeoTIFF.GeoTIFF.fromSource(opened.source);
		const image = await tiff.getImage();
		const count = image.getSamplesPerPixel();
		const own_band = raster_own_band.call(this, count);
		const spans = band_spans(image.fileDirectory, own_band ? own_samples(own_band) : [...Array(count).keys()]);

		if (spans) {
			await Promise.all(spans.map(s => opened.source.load(s, signal)));
			return tiff;
		}
	} catch (err) {
		if (signal?.aborted) throw err;
		console.warn(`geotiff: range read failed for ${url}; downloading the whole file`, err);
	}

	const blob = await fetchcheck.call(this, url, "TIFF").then(r => r.blob());

	return GeoTIFF.fromBlob(blob);
};

export function raster() {
	async function run_it() {
		function draw(overrideid) {
			const r = this.raster;

			if (!r.canvas) {
				r.canvas = plot_drawcanvas({
					"canvas":     ce('canvas'),
					"data":       r.data,
					"width":      r.width,
					"height":     r.height,
					"nodata":     r.nodata,
					"colorscale": this.colorscale,
				});
			}

			this.add_source({
				"type":        'canvas',
				"canvas":      r.canvas,
				"animate":     false,
				"coordinates": MAPBOX.coords,
			}, overrideid);

			this.add_layers({
				"id":     overrideid,
				"type":   'raster',
				"layout": {
					"visibility": 'none',
				},
				"paint": {
					"raster-resampling": 'nearest',
				},
			});
		};

		if (!maybe(this.raster, 'data')) {
			const fetched = this.raster.fetched;
			delete this.raster.fetched;

			const tiff = (await fetched?.catch(() => null)) ?? await raster_fetch.call(this);
			const image = await tiff.getImage();

			const has_bands = image.getSamplesPerPixel() >= 3;
			const own_band = raster_own_band.call(this, image.getSamplesPerPixel());

			const options = own_band ? { "samples": own_samples(own_band) } : {};

			const pool = await decoder_pool();
			if (pool) options.pool = pool;

			const rasters = await image.readRasters(options);

			this.raster.data = rasters[0];

			if (own_band) {
				if (own_band !== 'data') this.raster[own_band] = rasters[1];
			} else {
				this.raster.sum = has_bands ? rasters[1] : rasters[0];
				this.raster.average = has_bands ? rasters[2] : rasters[0];
			}
			this.raster.width = image.getWidth();
			this.raster.height = image.getHeight();
			this.raster.nodata = parseFloat(image.fileDirectory.GDAL_NODATA);
			this.raster.tiff = tiff;

			if (Number.isNaN(this.raster.nodata)) this.raster.nodata = -Infinity;
			for (const band of rasters) {
				for (let i = 0; i < band.length; i++) {
					if (Number.isNaN(band[i])) band[i] = this.raster.nodata;
				}
			}

			if (this.timeline)
				this.timeline.rasters = rasters;

			if (this.type.match(/raster(-timeline)?/) && !this.domain) {
				let min, max; min = max = this.raster.nodata;
				for (const v of this.raster.data) {
					if (v === this.raster.nodata) continue;
					if (min === this.raster.nodata) min = v;
					if (max === this.raster.nodata) max = v;

					if (v > max) max = v;
					if (v < min) min = v;
				}

				this.domain = { min, max };
			}

			if (this !== OUTLINE) {
				if (or(this.raster.width !== OUTLINE.raster.width,
				       this.raster.height !== OUTLINE.raster.height)) {
					fail.call(this, `Raster resolution does not match OUTLINE.
${this.id}: ${this.raster.width} × ${this.raster.height}
OUTLINE: ${OUTLINE.raster.width} × ${OUTLINE.raster.height}`);
				}
			}
		}

		this.drawraster = draw;

		if (this.type.match(/raster/)) {
			await style_ready();
			draw.call(this);
		}
	};

	return run_it.call(this);
};

function geojson() {
	if (this.vectors.data) return Whatever;

	return fetchcheck.call(this, this.vectors.endpoint, "GEOJSON")
		.then(async r => this.vectors.data = await r.json());
};

export async function geojson_summary() {
	await until(_ => maybe(this.vectors.data, 'features'));

	const features = this.vectors.data.features;
	const properties = Array.from(new Set(features.map(x => Object.keys(x.properties)).flat()));

	const o = {
		"__IGNORED": [],
	};

	for (const p of properties) {
		const values = Array.from(new Set(features.map(x => x.properties[p]).flat()));

		if (values.length > 10) {
			o["__IGNORED"].push(p);
			continue;
		}

		o[p] = {};
		for (const v of values)
			o[p][v] = features.filter(x => x.properties[p] === v).length;
	}

	return o;
};

// mapbox-gl does not follow SVG's stroke-dasharray convention when it comes
// to single numbered arrays.
//
function mapbox_dasharray(str) {
	let da = str ? str.split(' ').map(x => +x) : [1];

	if (da.length === 1) {
		(da[0] === 0) ?
			da = [1] :
			da = [da[0], da[0]];
	}

	return da;
};

function specs_set(fs, specs) {
	const criteria = [{
		"params":       [],
		"radius":       this.vectors['radius'],
		"fill":         this.vectors['fill'],
		"stroke":       this.vectors['stroke'],
		"stroke-width": this.vectors['stroke-width'],
		"dasharray":    this.vectors['dasharray'],
	}];

	function ok(c,s,v) {
		let x = false;
		const vs = v + "";

		if (s.match) {
			if (vs.match(new RegExp(s.match)))
				x = true;
		}

		else if (s.range) {
			const [min, max] = s.range.split(',').map(t => +t);
			x = and(+v >= min, +v <= max);
		}

		c[s.key] = vs;

		return x;
	};

	for (let i = 0; i < fs.length; i += 1) {
		fs[i].properties['__radius'] = this.vectors['radius'];
		fs[i].properties['__fill'] = this.vectors['fill'];
		fs[i].properties['__stroke'] = this.vectors['stroke'];
		fs[i].properties['__stroke-width'] = this.vectors['stroke-width'];
		fs[i].properties['__dasharray'] = mapbox_dasharray(this.vectors['dasharray']);

		if (!specs) continue;

		const c = Object.assign({}, criteria[0]);

		for (const s of specs) {
			const v = fs[i].properties[s.key];

			if (!v) continue;

			if (!ok(c,s,v)) continue;

			if (c.params.indexOf(s.key) < 0)
				c.params.push(s.key);

			if (has(s, 'radius'))
				fs[i].properties['__radius'] = c['radius'] = s['radius'];

			if (has(s, 'fill'))
				fs[i].properties['__fill'] = c['fill'] = s['fill'];

			if (has(s, 'stroke'))
				fs[i].properties['__stroke'] = c['stroke'] = s['stroke'];

			if (has(s, 'stroke-width'))
				fs[i].properties['__stroke-width'] = c['stroke-width'] = s['stroke-width'];

			if (has(s, 'dasharray')) {
				c['dasharray'] = s['dasharray'];
				fs[i].properties['__dasharray'] = mapbox_dasharray(s['dasharray']);
			}
		}

		if (!criteria.find(x => same(x,c))) criteria.push(c);

		fs[i].properties['__criteria'] = c;

		fs[i].properties['__visible'] = this.selection.length ?
			this.selection.includes(c[c.params[0]]) :
			true;
	}

	return criteria;
};

export function points() {
	return geojson.call(this)
		.then(_ => {
			for (const p of this.vectors.data.features) {
				const rp = coordinates_to_raster_pixel(p.geometry.coordinates);

				p.properties['__rasterindex'] = maybe(rp, 'index');
				p.properties['__visible'] = !!rp;
			}
		})
		.then(async _ => {
			await style_ready();

			this.criteria = specs_set.call(
				this,
				this.vectors.data.features,
				this.config.features_specs,
			);

			this.add_source({
				"type":             'geojson',
				"data":             this.vectors.data,
				"cluster":          true,
				"clusterMaxZoom":   10,
				"clusterMinPoints": 2,
				"clusterRadius":    50,

				// So clusters made only of filtered-out points can be hidden.
				"clusterProperties": {
					"__visible_count": ['+', ['case', ['boolean', ['get', '__visible'], false], 1, 0]],
				},
			});

			this.add_layers({
				"type":   'circle',
				"filter": ['all', ['!', ['has', 'point_count']], ['get', '__visible']],
				"layout": {
					"visibility": 'none',
				},
				"paint": {
					"circle-stroke-color": ['get', '__stroke'],
					"circle-stroke-width": ['get', '__stroke-width'],
					"circle-radius":       ['min', 3, ['*', 0.6, ['get', '__radius']]],
					"circle-opacity":      this.vectors.opacity,
					"circle-color":        this.vectors.fill,
				},
			}, {
				"id":     `${this.id}-clusters`,
				"type":   'circle',
				"filter": ['all', ['has', 'point_count'], ['>', ['get', '__visible_count'], 0]],
				"layout": {
					"visibility": 'none',
				},
				"paint": {
					"circle-radius": [
						'step', ['get', '__visible_count'],
						11, 5,
						14, 10,
						17, 25,
						21, 100,
						25, 500,
						29, 2000,
						34,
					],
					"circle-opacity":      this.vectors.opacity,
					"circle-color":        this.vectors.fill,
					"circle-stroke-width": this.vectors['stroke-width'],
					"circle-stroke-color": this.vectors['stroke'],
				},
			}, {
				"id":     `${this.id}-clusters-count`,
				"type":   'symbol',
				"filter": ['all', ['has', 'point_count'], ['>', ['get', '__visible_count'], 0]],
				"layout": {
					"visibility":  'none',
					"text-field":  ['to-string', ['get', '__visible_count']],
					"text-font":   ["DIN Offc Pro Medium", "Arial Unicode MS Regular"],
					"text-size":  ['step', ['get', '__visible_count'],
						11, 5,
						13, 10,
						15, 25,
						17, 100,
						19, 500,
						21, 2000,
						24,
					],

					"text-allow-overlap":    true,
					"text-ignore-placement": true,
				},
				"paint": {
					"text-color":      '#ffffff',
					"text-halo-color": 'rgba(0, 0, 0, 0.75)',
					"text-halo-width": 1.5,
				},
			});
		});
};

export function lines() {
	return geojson.call(this)
		.then(_ => {
			for (const f of this.vectors.data.features) {
				const parts = (f.geometry.type === "LineString") ?
					[f.geometry.coordinates] : f.geometry.coordinates;

				// Per-part raster cell indexes aligned with each part's vertices.
				const indexparts = parts.map(part =>
					part.map(t => maybe(coordinates_to_raster_pixel(t), 'index')));

				f.properties['__rasterindexparts'] = indexparts;

				// Kept flat for area-analysis' membership lookups. Out-of-geography
				// vertices (undefined index) are dropped: they must not count as
				// intersecting.
				f.properties['__rasterindexes'] = indexparts.flat().filter(x => x !== undefined).sort();

				f.properties['__visible'] = true;
			}
		})
		.then(async _ => {
			await style_ready();

			if (this.csv) vectors_csv.call(this);

			this.criteria = specs_set.call(
				this,
				this.vectors.data.features,
				this.config.features_specs,
			);

			this.add_source({
				"type":      "geojson",
				"data":      this.vectors.data,
				"tolerance": 0,
			});

			this.add_layers({
				"type":   'line',
				"filter": ['get', '__visible'],
				"layout": {
					"visibility": 'none',
					"line-cap":   'butt',
					"line-join":  'miter',
				},
				"paint": {
					"line-color":     ['get', '__stroke'],
					"line-width":     ['get', '__stroke-width'],
					"line-dasharray": ['get', '__dasharray'],
				},
			});
		});
};

export function polygons() {
	return geojson.call(this)
		.then(_ => {
			for (const p of this.vectors.data.features) {
				p.properties['__extent'] = geojsonExtent(p);
				p.properties['__visible'] = true;
			}
		})
		.then(async _ => {
			await style_ready();

			this.criteria = specs_set.call(
				this,
				this.vectors.data.features,
				this.config.features_specs,
			);

			this.add_source({
				"type": "geojson",
				"data": this.vectors.data,
			});

			this.add_layers({
				"type":   'fill',
				"filter": ['get', '__visible'],
				"layout": {
					"visibility": "none",
				},
				"paint": {
					"fill-color":         ['get', '__fill'],
					"fill-opacity":       [ 'case', [ 'boolean', [ 'get', '__visible' ], true ], 1 * this.vectors.opacity, 0 ],
					"fill-outline-color": ['get', '__stroke'],
				},
			});
		});
};

export function vectors_csv() {
	if (this.timeline) vectors_timeline.call(this);

	let s;
	const data = this.csv.data;
	if (this.colorscale) {
		if (!data) console.warn(this.id, "has no csv.data");

		const l = d3.scaleQuantize().domain([this.domain.min, this.domain.max]).range(this.colorscale.stops);
		s = x => or(nil(x), x === "") ? "rgba(155,155,155,1)" : l(+x);

		this.csv.scale = l;
	}

	if (!data) {
		console.warn("No data for", this.id);
		return;
	}

	const v = this.timeline ? STATE.timeline : this.csv.column;

	for (const f of this.vectors.data.features) {
		f.id = f.properties[this.vectors.id];
		f.properties['__visible'] = !nil(data.find(r => r[this.csv.key] === f.id));

		const row = data.find(r => r[this.csv.key] === f.id);
		f.properties['__fill'] = this.colorscale ? s(maybe(row, v)) : this.vectors.fill;
	}

	this.update_source(this.vectors.data);
};

function vectors_timeline() {
	// EAE-498: only real values contribute to the domain; empty cells parse to
	// 0 with unary + and would wrongly drag the colour scale down.
	const values = GEOGRAPHY.timeline_dates
		.flatMap(d => this.csv.data
			.map(r => r[d])
			.filter(x => x !== "" && x !== null && x !== undefined)
			.map(x => +x))
		.filter(Number.isFinite);

	if (values.length && or(this.type === 'polygons-timeline', !this.domain))
		this.domain = { "min": d3.min(values), "max": d3.max(values) };

	this.csv.table = table_refresh.call(this);
};

export async function raster_timeline() {
	const i = GEOGRAPHY.timeline_dates.indexOf(STATE.timeline);
	console.warn(i, this.timeline.rasters || "no timeline rasters");
	// this.update_source(this.timeline.rasters[i]);
};
