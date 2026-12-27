import type { AudioItem, Point, Rgba, TapeItem, TapeMode } from "./manifestTypes.ts";

// Pure, zero-DOM, zero-Node geometry & helper math for TapeItem and AudioItem.
// Constants match xnotes-android TapeItem.kt, TapeGeometry.kt, AudioItem.kt, AudioPill.kt, AudioTime.kt, AudioLook.kt.

export interface RectBounds {
	x: number;
	y: number;
	w: number;
	h: number;
}

// ── Tape constants ──────────────────────────────────────────────────────────

export const TAPE_DEFAULT_WIDTH = 36;
export const TAPE_MIN_WIDTH = 8;
export const TAPE_MAX_WIDTH = 120;
export const TAPE_MIN_DRAG = 6;
export const TAPE_FREEHAND_TOLERANCE = 0.75;
export const TAPE_SNAP_DEGREES = 5;
export const TAPE_CORNER = 4;
export const TAPE_STRIPE_PITCH = 14;
export const TAPE_STRIPE_BAND = 6;
export const TAPE_DOT_PITCH = 12;
export const TAPE_DOT_RADIUS = 2.2;
export const TAPE_GRID_PITCH = 12;
export const TAPE_GRID_LINE = 1.4;
export const TAPE_OUTLINE_WIDTH = 1.6;
export const TAPE_DASH_ON = 7;
export const TAPE_DASH_GAP = 5;
export const TAPE_EDGE_REACH = 4;

// ── Audio constants ─────────────────────────────────────────────────────────

export const AUDIO_MIN_HEIGHT = 16;
export const AUDIO_MIN_ASPECT = 2.4;

export const AUDIO_PILL_LAYOUT = {
	PAD_LEFT: 0.1875,
	DISC: 0.625,
	DISC_GAP: 0.1875,
	PAD_RIGHT: 0.34,
	ROW_TOP: 0.17,
	NAME_LINE: 0.235,
	TIME_LINE: 0.215,
	NAME_TIME_GAP: 0.12,
	WAVE_Y: 0.665,
	WAVE_H: 0.28,
	BAR_W: 0.047,
	BAR_GAP: 0.031,
	BAR_MIN: 0.047,
} as const;

export interface AudioLook {
	body: Rgba;
	disc: Rgba;
	glyph: Rgba;
	name: Rgba;
	time: Rgba;
	timeActive: Rgba;
	bar: Rgba;
	barPlayed: Rgba;
	barPending: Rgba;
}

// ── Numeric helpers ─────────────────────────────────────────────────────────

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function round2(v: number): number {
	return Math.round(v * 100) / 100;
}

function mixRgb(a: Rgba, b: Rgba, t: number): Rgba {
	return [
		clamp(Math.round(a[0] + (b[0] - a[0]) * t), 0, 255),
		clamp(Math.round(a[1] + (b[1] - a[1]) * t), 0, 255),
		clamp(Math.round(a[2] + (b[2] - a[2]) * t), 0, 255),
		255,
	];
}

function luminance(c: Rgba): number {
	return (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	let t = 0;
	if (lenSq > 1e-12) {
		t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
	}
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToPolyline(points: Point[], px: number, py: number): number {
	if (points.length === 0) return Infinity;
	if (points.length === 1) return Math.hypot(px - points[0][0], py - points[0][1]);
	let best = Infinity;
	for (let i = 0; i < points.length - 1; i++) {
		const a = points[i];
		const b = points[i + 1];
		const d = distToSegment(px, py, a[0], a[1], b[0], b[1]);
		if (d < best) best = d;
	}
	return best;
}

// ── Tape helpers ────────────────────────────────────────────────────────────

export function tapeCoverColor(rgba: Rgba): Rgba {
	return [rgba[0] & 0xff, rgba[1] & 0xff, rgba[2] & 0xff, 255];
}

export function tapePrintColor(rgba: Rgba): Rgba {
	const c = tapeCoverColor(rgba);
	const target: Rgba = luminance(c) > 0.3 ? [0, 0, 0, 255] : [255, 255, 255, 255];
	const f = luminance(c) > 0.3 ? 0.28 : 0.32;
	return mixRgb(c, target, f);
}

// Iterative Ramer-Douglas-Peucker simplification matching TapeGeometry.simplify.
export function simplifyPolyline(points: Point[], tolerance: number): Point[] {
	if (points.length <= 2) return points.map((p) => [p[0], p[1]]);
	const keep = new Uint8Array(points.length);
	keep[0] = 1;
	keep[points.length - 1] = 1;
	const stack: Array<[number, number]> = [[0, points.length - 1]];
	while (stack.length > 0) {
		const [i, j] = stack.pop()!;
		let worst = -1;
		let at = -1;
		const a = points[i];
		const b = points[j];
		for (let k = i + 1; k < j; k++) {
			const p = points[k];
			const d = distToSegment(p[0], p[1], a[0], a[1], b[0], b[1]);
			if (d > worst) {
				worst = d;
				at = k;
			}
		}
		if (at >= 0 && worst > tolerance) {
			keep[at] = 1;
			stack.push([i, at], [at, j]);
		}
	}
	const out: Point[] = [];
	for (let i = 0; i < points.length; i++) {
		if (keep[i]) out.push([points[i][0], points[i][1]]);
	}
	return out;
}

export function buildTapeFromDrag(
	mode: TapeMode,
	start: Point,
	end: Point,
	path: Point[],
	width: number,
	snapShift = false,
): { points: Point[]; width: number } {
	const clampedW = clamp(Number.isFinite(width) ? width : TAPE_DEFAULT_WIDTH, TAPE_MIN_WIDTH, TAPE_MAX_WIDTH);
	if (mode === "straight") {
		const dx = end[0] - start[0];
		const dy = end[1] - start[1];
		const len = Math.hypot(dx, dy);
		let ex = end[0];
		let ey = end[1];
		if (len > 1e-6) {
			const rawAngle = Math.atan2(dy, dx);
			if (snapShift) {
				const step = Math.PI / 12; // 15°
				const snapped = Math.round(rawAngle / step) * step;
				ex = start[0] + Math.cos(snapped) * len;
				ey = start[1] + Math.sin(snapped) * len;
			} else {
				const snapRad = (TAPE_SNAP_DEGREES * Math.PI) / 180;
				const rightAngle = Math.PI / 2;
				const nearest = Math.round(rawAngle / rightAngle) * rightAngle;
				if (Math.abs(rawAngle - nearest) <= snapRad) {
					ex = start[0] + Math.cos(nearest) * len;
					ey = start[1] + Math.sin(nearest) * len;
				}
			}
		}
		return {
			points: [
				[round2(start[0]), round2(start[1])],
				[round2(ex), round2(ey)],
			],
			width: round2(clampedW),
		};
	}

	if (mode === "rectangle") {
		let ex = end[0];
		let ey = end[1];
		if (snapShift) {
			const dx = ex - start[0];
			const dy = ey - start[1];
			const side = Math.max(Math.abs(dx), Math.abs(dy));
			ex = start[0] + (dx < 0 ? -side : side);
			ey = start[1] + (dy < 0 ? -side : side);
		}
		const cx = (start[0] + ex) / 2;
		const cy = (start[1] + ey) / 2;
		const w = Math.max(Math.abs(ex - start[0]), TAPE_MIN_WIDTH);
		const h = Math.max(Math.abs(ey - start[1]), TAPE_MIN_WIDTH);
		return {
			points: [
				[round2(cx - w / 2), round2(cy)],
				[round2(cx + w / 2), round2(cy)],
			],
			width: round2(h),
		};
	}

	// freehand
	const raw = path.length > 0 ? path : [start, end];
	const simplified = simplifyPolyline(raw, TAPE_FREEHAND_TOLERANCE).map((p): Point => [round2(p[0]), round2(p[1])]);
	return {
		points: simplified.length > 0 ? simplified : [[round2(start[0]), round2(start[1])]],
		width: round2(clampedW),
	};
}

export function tapeAxes(a: Point, b: Point): { ux: number; uy: number; vx: number; vy: number; len: number } {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const len = Math.hypot(dx, dy);
	const ux = len < 1e-9 ? 1 : dx / len;
	const uy = len < 1e-9 ? 0 : dy / len;
	return { ux, uy, vx: -uy, vy: ux, len };
}

export function tapeRectCorners(item: TapeItem): Point[] {
	const pts = item.points;
	if (!pts || pts.length === 0) return [];
	const a = pts[0];
	const b = pts.length >= 2 ? pts[pts.length - 1] : a;
	const { vx, vy } = tapeAxes(a, b);
	const h = Math.max(0, (item.width || TAPE_DEFAULT_WIDTH) / 2);
	return [
		[a[0] - vx * h, a[1] - vy * h],
		[b[0] - vx * h, b[1] - vy * h],
		[b[0] + vx * h, b[1] + vy * h],
		[a[0] + vx * h, a[1] + vy * h],
	];
}

export function tapeBounds(item: TapeItem): RectBounds | null {
	const pts = item.points;
	if (!pts || pts.length === 0) return null;
	if (item.mode === "rectangle") {
		const corners = tapeRectCorners(item);
		if (corners.length === 0) return null;
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const [x, y] of corners) {
			if (x < minX) minX = x;
			if (y < minY) minY = y;
			if (x > maxX) maxX = x;
			if (y > maxY) maxY = y;
		}
		return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
	}
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const [x, y] of pts) {
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
	}
	const half = Math.max(0, (item.width || TAPE_DEFAULT_WIDTH) / 2);
	return {
		x: minX - half,
		y: minY - half,
		w: Math.max(1, maxX - minX + half * 2),
		h: Math.max(1, maxY - minY + half * 2),
	};
}

export function tapeDistance(item: TapeItem, px: number, py: number): number {
	const pts = item.points;
	if (!pts || pts.length === 0) return Infinity;
	const half = Math.max(0, (item.width || TAPE_DEFAULT_WIDTH) / 2);
	if (item.mode === "rectangle") {
		const a = pts[0];
		const b = pts.length >= 2 ? pts[pts.length - 1] : a;
		const { ux, uy, vx, vy, len } = tapeAxes(a, b);
		const rx = px - a[0];
		const ry = py - a[1];
		const lx = rx * ux + ry * uy;
		const ly = rx * vx + ry * vy;
		const dx = Math.max(-lx, lx - len, 0);
		const dy = Math.max(Math.abs(ly) - half, 0);
		return Math.hypot(dx, dy);
	}
	return Math.max(0, distToPolyline(pts, px, py) - half);
}

export function tapeEdgeDistance(item: TapeItem, px: number, py: number): number {
	const pts = item.points;
	if (!pts || pts.length === 0) return Infinity;
	const half = Math.max(0, (item.width || TAPE_DEFAULT_WIDTH) / 2);
	if (item.mode === "rectangle") {
		const corners = tapeRectCorners(item);
		if (corners.length < 4) return Infinity;
		let best = Infinity;
		for (let i = 0; i < 4; i++) {
			const c = corners[i];
			const n = corners[(i + 1) % 4];
			const d = distToSegment(px, py, c[0], c[1], n[0], n[1]);
			if (d < best) best = d;
		}
		return best;
	}
	return Math.abs(distToPolyline(pts, px, py) - half);
}

export function tapeIntersectsCircle(
	item: TapeItem,
	cx: number,
	cy: number,
	radius: number,
	peeled = false,
): boolean {
	if (item.locked) return false;
	if (peeled) {
		return tapeEdgeDistance(item, cx, cy) <= radius + TAPE_OUTLINE_WIDTH / 2;
	}
	return tapeDistance(item, cx, cy) <= radius;
}

// ── Audio helpers ───────────────────────────────────────────────────────────

function buildAudioLook(
	primary: Rgba,
	onPrimary: Rgba,
	primaryContainer: Rgba,
	onPrimaryContainer: Rgba,
	paper: Rgba,
): AudioLook {
	const body = mixRgb(primaryContainer, paper, 0.5);
	return {
		body,
		disc: primary,
		glyph: onPrimary,
		name: onPrimaryContainer,
		time: mixRgb(onPrimaryContainer, body, 0.25),
		timeActive: primary,
		bar: mixRgb(primary, body, 0.6),
		barPlayed: primary,
		barPending: mixRgb(primary, body, 0.8),
	};
}

export function audioLookForPaper(paperColor?: Rgba): AudioLook {
	const paper: Rgba = paperColor ?? [255, 255, 255, 255];
	if (luminance(paper) < 0.45) {
		// Warm amber theme matching AudioLook.DEFAULT on dark paper.
		return buildAudioLook(
			[236, 192, 108, 255],
			[65, 45, 0, 255],
			[93, 66, 1, 255],
			[255, 222, 166, 255],
			paper,
		);
	}
	// Crisp indigo/slate accent on light paper.
	return buildAudioLook(
		[79, 70, 229, 255],
		[255, 255, 255, 255],
		[224, 231, 255, 255],
		[30, 27, 75, 255],
		paper,
	);
}

export function formatAudioTime(ms: number, forceHours = false): string {
	const totalSec = Math.floor(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000);
	const sec = totalSec % 60;
	const min = Math.floor(totalSec / 60) % 60;
	const hours = Math.floor(totalSec / 3600);
	const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
	if (forceHours || hours > 0) {
		return `${hours}:${pad2(min)}:${pad2(sec)}`;
	}
	return `${pad2(Math.floor(totalSec / 60))}:${pad2(sec)}`;
}

const B64_LOOKUP = (() => {
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	const table = new Int16Array(128).fill(-1);
	for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
	return table;
})();

// Pure-JS base64 decoder so Node and browser share identical behavior with zero globals.
export function decodeBase64Peaks(b64: string | undefined): Uint8Array {
	if (!b64 || typeof b64 !== "string") return new Uint8Array(0);
	const clean = b64.replace(/[\r\n\t ]+/g, "");
	if (clean.length === 0) return new Uint8Array(0);
	const out: number[] = [];
	let buf = 0;
	let bits = 0;
	for (let i = 0; i < clean.length; i++) {
		const ch = clean.charCodeAt(i);
		if (ch === 61) break; // '=' padding
		const val = ch < 128 ? B64_LOOKUP[ch] : -1;
		if (val < 0) continue;
		buf = (buf << 6) | val;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out.push((buf >> bits) & 0xff);
		}
	}
	return new Uint8Array(out);
}

export function audioPeakAt(peaks: Uint8Array, i: number, n: number): number {
	if (peaks.length === 0 || n <= 0) return 0;
	const from = Math.floor((i * peaks.length) / n);
	const to = Math.min(peaks.length, Math.max(from + 1, Math.floor(((i + 1) * peaks.length) / n)));
	let m = 0;
	for (let k = from; k < to; k++) {
		if (peaks[k] > m) m = peaks[k];
	}
	return m;
}

export function audioHitRegion(
	item: AudioItem,
	px: number,
	py: number,
): { region: "disc" } | { region: "wave"; seekMs: number } | null {
	const [x, y, w, h] = item.rect;
	if (px < x || px > x + w || py < y || py > y + h) return null;
	const L = AUDIO_PILL_LAYOUT;
	const discRight = x + (L.PAD_LEFT + L.DISC + L.DISC_GAP / 2) * h;
	if (px <= discRight) return { region: "disc" };
	const x0 = x + (L.PAD_LEFT + L.DISC + L.DISC_GAP) * h;
	const x1 = x + w - L.PAD_RIGHT * h;
	const duration = typeof item.duration_ms === "number" && item.duration_ms > 0 ? item.duration_ms : 0;
	if (px >= x0 && px <= x1 && x1 > x0 && duration > 0) {
		const frac = clamp((px - x0) / (x1 - x0), 0, 1);
		return { region: "wave", seekMs: Math.round(frac * duration) };
	}
	if (px < x + w / 2) return { region: "disc" };
	return null;
}

const AUDIO_MIME_BY_EXT: Record<string, string> = {
	m4a: "audio/mp4",
	mp4: "audio/mp4",
	mp3: "audio/mpeg",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	wav: "audio/wav",
	webm: "audio/webm",
	aac: "audio/aac",
};

export function audioMimeForPath(assetPath: string): string {
	const ext = assetPath.split(".").pop()?.toLowerCase() ?? "";
	return AUDIO_MIME_BY_EXT[ext] ?? "audio/mp4";
}
