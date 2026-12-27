import { roundStrokeSamples } from "./edits.ts";
import { strokeIntersectsCircle } from "./hitTest.ts";
import type { Item, Rgba, ShapeItem, TextItem } from "./manifestTypes.ts";

// Pure zero-DOM geometry helpers for selection bounds, hit-testing, moving, scaling, and recoloring items.

export interface Bounds {
	x: number;
	y: number;
	w: number;
	h: number;
}

const DEFAULT_DPI = 150;
const PT_TO_PX = DEFAULT_DPI / 72;

function round2(v: number): number {
	return Math.round(v * 100) / 100;
}

function round3(v: number): number {
	return Math.round(v * 1000) / 1000;
}

function rotatedRectBounds(x: number, y: number, w: number, h: number, angle = 0): Bounds {
	if (!angle) return { x, y, w, h };
	const cx = x + w / 2;
	const cy = y + h / 2;
	const cos = Math.abs(Math.cos(angle));
	const sin = Math.abs(Math.sin(angle));
	const rw = w * cos + h * sin;
	const rh = w * sin + h * cos;
	return { x: cx - rw / 2, y: cy - rh / 2, w: rw, h: rh };
}

export function estimateTextBoxHeight(item: TextItem): number {
	const px = Math.max(8, (item.point_size || 12) * PT_TO_PX);
	if (item.math) {
		return Math.max(px * 1.8, 32);
	}
	const boxW = Math.max(item.width || 24, 24);
	const charW = Math.max(4, px * 0.56);
	const charsPerLine = Math.max(1, Math.floor(boxW / charW));
	const rawLines = (item.text ?? "").split("\n");
	let estLines = 0;
	for (const line of rawLines) {
		estLines += Math.max(1, Math.ceil(line.length / charsPerLine));
	}
	return Math.max(px * 1.35, estLines * px * 1.35);
}

export function itemBounds(item: Item): Bounds | null {
	if (!item) return null;
	switch (item.kind) {
		case "stroke": {
			const samples = item.samples;
			if (!samples || samples.length === 0) return null;
			let minX = Infinity;
			let minY = Infinity;
			let maxX = -Infinity;
			let maxY = -Infinity;
			for (const s of samples) {
				const x = s[0] ?? 0;
				const y = s[1] ?? 0;
				if (x < minX) minX = x;
				if (y < minY) minY = y;
				if (x > maxX) maxX = x;
				if (y > maxY) maxY = y;
			}
			const pad = (item.config.base_width ?? 3) / 2;
			return {
				x: minX - pad,
				y: minY - pad,
				w: Math.max(1, maxX - minX + pad * 2),
				h: Math.max(1, maxY - minY + pad * 2),
			};
		}
		case "shape": {
			let minX = Math.min(item.start[0], item.end[0]);
			let minY = Math.min(item.start[1], item.end[1]);
			let maxX = Math.max(item.start[0], item.end[0]);
			let maxY = Math.max(item.start[1], item.end[1]);
			if (item.points) {
				for (const p of item.points) {
					if (p.length < 2) continue;
					if (p[0] < minX) minX = p[0];
					if (p[1] < minY) minY = p[1];
					if (p[0] > maxX) maxX = p[0];
					if (p[1] > maxY) maxY = p[1];
				}
			}
			const pad = Math.max(2, (item.stroke_width ?? 2) / 2);
			const b = {
				x: minX - pad,
				y: minY - pad,
				w: Math.max(1, maxX - minX + pad * 2),
				h: Math.max(1, maxY - minY + pad * 2),
			};
			return item.angle ? rotatedRectBounds(b.x, b.y, b.w, b.h, item.angle) : b;
		}
		case "image":
		case "fill": {
			const [x, y, w, h] = item.rect;
			return rotatedRectBounds(x, y, w, h, item.angle ?? 0);
		}
		case "table": {
			const [x, y, w, h] = item.rect;
			return { x, y, w, h };
		}
		case "text": {
			const w = Math.max(item.width || 24, 24);
			const h = typeof item.height === "number" && item.height > 0 ? item.height : estimateTextBoxHeight(item);
			return { x: item.pos[0], y: item.pos[1], w, h };
		}
		default:
			return null;
	}
}

export function unionBounds(items: Item[], indices: Iterable<number>): Bounds | null {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let any = false;
	for (const i of indices) {
		const item = items[i];
		if (!item) continue;
		const b = itemBounds(item);
		if (!b) continue;
		any = true;
		if (b.x < minX) minX = b.x;
		if (b.y < minY) minY = b.y;
		if (b.x + b.w > maxX) maxX = b.x + b.w;
		if (b.y + b.h > maxY) maxY = b.y + b.h;
	}
	return any ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null;
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	let t = 0;
	if (lenSq > 1e-12) {
		t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / lenSq));
	}
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function pointInBounds(px: number, py: number, b: Bounds, pad = 0): boolean {
	return px >= b.x - pad && px <= b.x + b.w + pad && py >= b.y - pad && py <= b.y + b.h + pad;
}

function hitShape(item: ShapeItem, px: number, py: number, tolerance: number): boolean {
	const hitR = tolerance + Math.max(2, (item.stroke_width ?? 2) / 2);
	switch (item.shape) {
		case "line":
		case "arrow":
		case "numberline":
			return distToSegment(px, py, item.start[0], item.start[1], item.end[0], item.end[1]) <= hitR;
		case "polyline":
		case "curve":
		case "function":
		case "spline": {
			const pts = item.points ?? [];
			if (pts.length < 2) {
				return distToSegment(px, py, item.start[0], item.start[1], item.end[0], item.end[1]) <= hitR;
			}
			for (let i = 1; i < pts.length; i++) {
				const a = pts[i - 1];
				const b = pts[i];
				if (a.length < 2 || b.length < 2) continue;
				if (distToSegment(px, py, a[0], a[1], b[0], b[1]) <= hitR) return true;
			}
			return false;
		}
		case "rectangle":
		case "ellipse":
		case "circle":
		case "triangle":
		case "polygon":
		case "axes": {
			const b = itemBounds(item);
			if (!b) return false;
			if (!pointInBounds(px, py, b, tolerance)) return false;
			// Filled shapes and axes are easy to grab anywhere inside their bounds;
			// unfilled closed shapes match either outline proximity or interior click for usability.
			if (item.fill_rgba || item.shape === "axes") return true;
			return true;
		}
		default: {
			const b = itemBounds(item);
			return b ? pointInBounds(px, py, b, tolerance) : false;
		}
	}
}

export function pointInItem(item: Item, px: number, py: number, tolerance = 6): boolean {
	if (!item || item.locked) return false;
	switch (item.kind) {
		case "stroke":
			return strokeIntersectsCircle(item, px, py, tolerance);
		case "shape":
			return hitShape(item, px, py, tolerance);
		case "image":
		case "table":
		case "fill":
		case "text": {
			const b = itemBounds(item);
			return b ? pointInBounds(px, py, b, tolerance) : false;
		}
		default:
			return false;
	}
}

export function findTopmostItemAt(items: Item[], px: number, py: number, tolerance = 6): number {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item && pointInItem(item, px, py, tolerance)) return i;
	}
	return -1;
}

function rectsOverlap(a: Bounds, b: Bounds): boolean {
	return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
}

function segmentIntersectsRect(ax: number, ay: number, bx: number, by: number, r: Bounds): boolean {
	if (pointInBounds(ax, ay, r) || pointInBounds(bx, by, r)) return true;
	const rx2 = r.x + r.w;
	const ry2 = r.y + r.h;
	// Liang-Barsky clip
	const dx = bx - ax;
	const dy = by - ay;
	let t0 = 0;
	let t1 = 1;
	const checks: Array<[number, number]> = [
		[-dx, ax - r.x],
		[dx, rx2 - ax],
		[-dy, ay - r.y],
		[dy, ry2 - ay],
	];
	for (const [p, q] of checks) {
		if (Math.abs(p) <= 1e-12) {
			if (q < 0) return false;
		} else {
			const t = q / p;
			if (p < 0) {
				if (t > t1) return false;
				if (t > t0) t0 = t;
			} else {
				if (t < t0) return false;
				if (t < t1) t1 = t;
			}
		}
	}
	return t0 <= t1;
}

export function itemIntersectsRect(item: Item, rect: Bounds): boolean {
	if (!item || item.locked) return false;
	const b = itemBounds(item);
	if (!b || !rectsOverlap(b, rect)) return false;
	if (item.kind !== "stroke") return true;
	const samples = item.samples;
	if (!samples || samples.length === 0) return false;
	if (samples.length === 1) return pointInBounds(samples[0][0] ?? 0, samples[0][1] ?? 0, rect);
	for (let i = 1; i < samples.length; i++) {
		if (
			segmentIntersectsRect(
				samples[i - 1][0] ?? 0,
				samples[i - 1][1] ?? 0,
				samples[i][0] ?? 0,
				samples[i][1] ?? 0,
				rect,
			)
		) {
			return true;
		}
	}
	return false;
}

export function translateItem(item: Item, dx: number, dy: number): Item {
	const copy = structuredClone(item);
	switch (copy.kind) {
		case "stroke": {
			const withTime = copy.samples.some((s) => s.length > 3);
			copy.samples = roundStrokeSamples(
				copy.samples.map((s) => {
					const out = [...s];
					out[0] = (s[0] ?? 0) + dx;
					out[1] = (s[1] ?? 0) + dy;
					return out;
				}),
				withTime,
			);
			if (copy.cuts) {
				copy.cuts = copy.cuts.map((c) => {
					if (c.length < 4) return c;
					return [round2(c[0] + dx), round2(c[1] + dy), c[2], c[3]];
				});
			}
			break;
		}
		case "shape": {
			copy.start = [round2(copy.start[0] + dx), round2(copy.start[1] + dy)];
			copy.end = [round2(copy.end[0] + dx), round2(copy.end[1] + dy)];
			if (copy.points) {
				copy.points = copy.points.map((p) => (p.length >= 2 ? [round2(p[0] + dx), round2(p[1] + dy)] : []));
			}
			break;
		}
		case "image":
		case "table":
		case "fill": {
			copy.rect = [round2(copy.rect[0] + dx), round2(copy.rect[1] + dy), copy.rect[2], copy.rect[3]];
			break;
		}
		case "text": {
			copy.pos = [round2(copy.pos[0] + dx), round2(copy.pos[1] + dy)];
			break;
		}
	}
	return copy;
}

export function scaleItem(item: Item, from: Bounds, to: Bounds): Item {
	const copy = structuredClone(item);
	const fw = Math.max(1e-6, from.w);
	const fh = Math.max(1e-6, from.h);
	const tw = Math.max(8, to.w);
	const th = Math.max(8, to.h);
	const sx = tw / fw;
	const sy = th / fh;
	const mapX = (x: number) => to.x + ((x - from.x) / fw) * tw;
	const mapY = (y: number) => to.y + ((y - from.y) / fh) * th;
	const strokeScale = Math.sqrt(sx * sy);

	switch (copy.kind) {
		case "stroke": {
			const withTime = copy.samples.some((s) => s.length > 3);
			copy.samples = roundStrokeSamples(
				copy.samples.map((s) => {
					const out = [...s];
					out[0] = mapX(s[0] ?? 0);
					out[1] = mapY(s[1] ?? 0);
					return out;
				}),
				withTime,
			);
			copy.config.base_width = round2(Math.max(0.5, (copy.config.base_width ?? 3) * strokeScale));
			if (typeof copy.smooth_scale === "number") {
				copy.smooth_scale = Math.round(copy.smooth_scale * strokeScale * 10000) / 10000;
			}
			if (copy.cuts) {
				copy.cuts = copy.cuts.map((c) => {
					if (c.length < 4) return c;
					const nx = c[2] / sx;
					const ny = c[3] / sy;
					const len = Math.hypot(nx, ny) || 1;
					return [round2(mapX(c[0])), round2(mapY(c[1])), round3(nx / len), round3(ny / len)];
				});
			}
			break;
		}
		case "shape": {
			copy.start = [round2(mapX(copy.start[0])), round2(mapY(copy.start[1]))];
			copy.end = [round2(mapX(copy.end[0])), round2(mapY(copy.end[1]))];
			if (copy.points) {
				copy.points = copy.points.map((p) => (p.length >= 2 ? [round2(mapX(p[0])), round2(mapY(p[1]))] : []));
			}
			break;
		}
		case "image":
		case "table":
		case "fill": {
			const [rx, ry, rw, rh] = copy.rect;
			copy.rect = [round2(mapX(rx)), round2(mapY(ry)), round2(Math.max(8, rw * sx)), round2(Math.max(8, rh * sy))];
			break;
		}
		case "text": {
			copy.pos = [round2(mapX(copy.pos[0])), round2(mapY(copy.pos[1]))];
			copy.width = round2(Math.max(24, (copy.width || 24) * sx));
			if (typeof copy.height === "number" && copy.height > 0) {
				copy.height = round2(Math.max(12, copy.height * sy));
			}
			// Keep font size fixed on horizontal-only width resize; scale proportionally on vertical/corner resize.
			if (Math.abs(sy - 1) > 1e-4) {
				copy.point_size = round2(Math.max(6, Math.min(144, (copy.point_size || 12) * sy)));
			}
			break;
		}
	}
	return copy;
}

export function recolorItem(item: Item, rgba: Rgba): Item | null {
	if (!item || item.locked || item.kind === "image") return null;
	const copy = structuredClone(item);
	const c: Rgba = [...rgba];
	switch (copy.kind) {
		case "stroke":
			copy.config.rgba = c;
			return copy;
		case "shape":
			copy.stroke_rgba = c;
			return copy;
		case "text":
			copy.rgba = c;
			return copy;
		case "table":
			copy.stroke_rgba = c;
			return copy;
		case "fill":
			copy.fill_rgba = c;
			return copy;
		default:
			return null;
	}
}
