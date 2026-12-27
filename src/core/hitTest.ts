import type { Item, StrokeItem } from "./manifestTypes.ts";

// Pure geometric hit-testing for the whole-stroke eraser.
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
