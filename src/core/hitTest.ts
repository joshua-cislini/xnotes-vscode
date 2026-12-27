import { roundStrokeSamples } from "./edits.ts";
import type { Item, StrokeItem, TapeItem } from "./manifestTypes.ts";
import { tapeIntersectsCircle } from "./tapeAudio.ts";

// Pure geometric hit-testing for whole-stroke and partial/area erasers.
// Respects stroke.locked and Insert-space stroke.cuts edges.

function keepsPoint(cuts: number[][], px: number, py: number, reach: number): boolean {
	for (const cut of cuts) {
		if (cut.length < 4) continue;
		const [x, y, rawNx, rawNy] = cut;
		const len = Math.hypot(rawNx, rawNy);
		if (len <= 1e-9) continue;
		const nx = rawNx / len;
		const ny = rawNy / len;
		if ((px - x) * nx + (py - y) * ny > reach) return false;
	}
	return true;
}

function closestPointOnSegment(
	cx: number,
	cy: number,
	ax: number,
	ay: number,
	bx: number,
	by: number,
): [number, number, number] {
	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	let t = 0;
	if (lenSq > 1e-12) {
		t = ((cx - ax) * dx + (cy - ay) * dy) / lenSq;
		if (t < 0) t = 0;
		else if (t > 1) t = 1;
	}
	const px = ax + t * dx;
	const py = ay + t * dy;
	const ex = px - cx;
	const ey = py - cy;
	return [px, py, ex * ex + ey * ey];
}

export function strokeIntersectsCircle(stroke: StrokeItem, cx: number, cy: number, radius: number): boolean {
	if (stroke.locked) return false;
	const samples = stroke.samples;
	if (!samples || samples.length === 0) return false;

	const reach = (stroke.config.base_width ?? 3) / 2;
	const hitRadius = radius + reach;
	const r2 = hitRadius * hitRadius;
	const cuts = stroke.cuts ?? [];
	const hasCuts = cuts.length > 0;

	if (samples.length === 1) {
		const px = samples[0][0] ?? 0;
		const py = samples[0][1] ?? 0;
		const dx = px - cx;
		const dy = py - cy;
		return dx * dx + dy * dy <= r2 && (!hasCuts || keepsPoint(cuts, px, py, reach));
	}

	for (let i = 0; i < samples.length - 1; i++) {
		const ax = samples[i][0] ?? 0;
		const ay = samples[i][1] ?? 0;
		const bx = samples[i + 1][0] ?? 0;
		const by = samples[i + 1][1] ?? 0;
		const [px, py, distSq] = closestPointOnSegment(cx, cy, ax, ay, bx, by);
		if (distSq <= r2 && (!hasCuts || keepsPoint(cuts, px, py, reach))) {
			return true;
		}
	}
	return false;
}

export function findHitStrokeIndices(
	items: Item[],
	cx: number,
	cy: number,
	radius: number,
	alreadyHit?: ReadonlySet<number>,
): number[] {
	const hits: number[] = [];
	for (let i = 0; i < items.length; i++) {
		if (alreadyHit?.has(i)) continue;
		const item = items[i];
		if (item && item.kind === "stroke" && strokeIntersectsCircle(item, cx, cy, radius)) {
			hits.push(i);
		}
	}
	return hits;
}

// Matching xnotes-android EraseRule.kt: takes unlocked strokes and tape (whole), never images/text/audio.
export function findHitErasableIndices(
	items: Item[],
	cx: number,
	cy: number,
	radius: number,
	alreadyHit?: ReadonlySet<number>,
	peeledTapes?: ReadonlySet<TapeItem>,
): number[] {
	const hits: number[] = [];
	for (let i = 0; i < items.length; i++) {
		if (alreadyHit?.has(i)) continue;
		const item = items[i];
		if (!item || item.locked) continue;
		if (item.kind === "stroke" && strokeIntersectsCircle(item, cx, cy, radius)) {
			hits.push(i);
		} else if (item.kind === "tape" && tapeIntersectsCircle(item, cx, cy, radius, peeledTapes?.has(item) ?? false)) {
			hits.push(i);
		}
	}
	return hits;
}

// Interval [t0, t1] in [0, 1] where segment a->b lies inside circle (cx, cy, radius), or null if outside.
function circleSpan(a: number[], b: number[], cx: number, cy: number, radius: number): [number, number] | null {
	const ax = (a[0] ?? 0) - cx;
	const ay = (a[1] ?? 0) - cy;
	const dx = (b[0] ?? 0) - (a[0] ?? 0);
	const dy = (b[1] ?? 0) - (a[1] ?? 0);
	const r2 = radius * radius;
	const aa = dx * dx + dy * dy;
	if (aa <= 1e-12) {
		return ax * ax + ay * ay <= r2 ? [0, 1] : null;
	}
	const bb = 2 * (ax * dx + ay * dy);
	const cc = ax * ax + ay * ay - r2;
	const disc = bb * bb - 4 * aa * cc;
	if (disc < 0) return null;
	const sq = Math.sqrt(disc);
	const t0 = Math.max(0, (-bb - sq) / (2 * aa));
	const t1 = Math.min(1, (-bb + sq) / (2 * aa));
	if (t1 < 0 || t0 > 1 || t0 > t1) return null;
	return [t0, t1];
}

function lerpSample(a: number[], b: number[], t: number, withTime: boolean): number[] {
	const x = (a[0] ?? 0) + ((b[0] ?? 0) - (a[0] ?? 0)) * t;
	const y = (a[1] ?? 0) + ((b[1] ?? 0) - (a[1] ?? 0)) * t;
	const ap = a.length > 2 ? (a[2] ?? 1) : 1;
	const bp = b.length > 2 ? (b[2] ?? 1) : 1;
	const p = ap + (bp - ap) * t;
	if (!withTime) return [x, y, p];
	const at = a.length > 3 ? (a[3] ?? 0) : 0;
	const bt = b.length > 3 ? (b[3] ?? 0) : 0;
	const tt = at + (bt - at) * t;
	if ((a.length > 4 && typeof a[4] === "number" && a[4] > 0) || (b.length > 4 && typeof b[4] === "number" && b[4] > 0)) {
		const aw = a.length > 4 ? (a[4] ?? 0) : 0;
		const bw = b.length > 4 ? (b[4] ?? 0) : 0;
		return [x, y, p, tt, aw + (bw - aw) * t];
	}
	return [x, y, p, tt];
}

function cloneStrokeWithSamples(stroke: StrokeItem, samples: number[][]): StrokeItem {
	const copy: StrokeItem = {
		...structuredClone(stroke),
		samples,
	};
	return copy;
}

// Partial / area eraser matching xnotes-android Stroke.erasedBy / straightErasedBy.
// Cuts every segment cleanly at the circle boundary so both dense stylus strokes and sparse
// 2-point mouse/straight strokes split cleanly.
// Returns:
//   null        — untouched
//   []          — completely erased
//   StrokeItem[]— surviving fragment(s)
export function eraseStrokeByCircle(
	stroke: StrokeItem,
	cx: number,
	cy: number,
	radius: number,
): StrokeItem[] | null {
	if (stroke.locked) return null;
	const samples = stroke.samples;
	if (!samples || samples.length === 0 || radius <= 0) return null;

	// Fast AABB reject
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let withTime = false;
	for (const s of samples) {
		const x = s[0] ?? 0;
		const y = s[1] ?? 0;
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
		if (s.length > 3) withTime = true;
	}
	const nearX = Math.max(minX, Math.min(cx, maxX));
	const nearY = Math.max(minY, Math.min(cy, maxY));
	const reach = (stroke.config.base_width ?? 3) / 2;
	if (Math.hypot(cx - nearX, cy - nearY) > radius + reach) return null;

	const cuts = stroke.cuts ?? [];
	if (cuts.length > 0 && !keepsPoint(cuts, cx, cy, radius + reach)) return null;

	if (samples.length === 1) {
		const px = samples[0][0] ?? 0;
		const py = samples[0][1] ?? 0;
		return Math.hypot(px - cx, py - cy) <= radius + reach ? [] : null;
	}

	const runs: number[][][] = [];
	let run: number[][] = [];
	let anyErased = false;
	const eps = 1e-6;

	for (let i = 1; i < samples.length; i++) {
		const a = samples[i - 1];
		const b = samples[i];
		const span = circleSpan(a, b, cx, cy, radius);
		if (!span) {
			if (run.length === 0) run.push(a);
			run.push(b);
			continue;
		}
		anyErased = true;
		const [t0, t1] = span;
		if (t0 > eps) {
			if (run.length === 0) run.push(a);
			run.push(lerpSample(a, b, t0, withTime));
		}
		if (run.length >= 2) {
			runs.push(run);
		}
		run = [];
		if (t1 < 1 - eps) {
			run.push(lerpSample(a, b, t1, withTime));
			run.push(b);
		}
	}
	if (run.length >= 2) {
		runs.push(run);
	}

	if (!anyErased) return null;

	const fragments = runs
		.map((r) => cloneStrokeWithSamples(stroke, roundStrokeSamples(r, withTime)))
		.filter((frag) => {
			if (cuts.length === 0) return true;
			return frag.samples.some((s) => keepsPoint(cuts, s[0] ?? 0, s[1] ?? 0, reach));
		});
	return fragments;
}
