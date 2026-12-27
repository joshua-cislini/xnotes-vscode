import { roundStrokeSamples } from "./edits.ts";
import type { Point, Rgba, ShapeItem, StrokeConfig, StrokeItem, TapeItem, TapeMode, TapePattern, TextAlign, TextItem } from "./manifestTypes.ts";
import { buildTapeFromDrag, TAPE_DEFAULT_WIDTH, tapeCoverColor } from "./tapeAudio.ts";

// Tool state, color palettes matching InkPalette.kt, and item factories.
// Zero DOM dependencies.

export type EditorTool = "hand" | "select" | "pen" | "highlighter" | "eraser" | "shape" | "text" | "tape";
export type SelectMode = "marquee" | "lasso";
export type EraseMode = "stroke" | "area";
export type PenTip = "pen" | "calligraphy" | "taper" | "dashed" | "speed";
export type ShapeKindOption = "line" | "arrow" | "rectangle" | "ellipse" | "triangle" | "axes" | "numberline";
export type FontFaceOption = "sans" | "serif" | "mono" | "hand";

const CLOSED_SHAPES = new Set<ShapeKindOption>(["rectangle", "ellipse", "triangle"]);
const LINE_SHAPES = new Set<ShapeKindOption>(["line", "arrow", "numberline"]);

function rgb(hex: number): Rgba {
	return [(hex >> 16) & 0xff, (hex >> 8) & 0xff, hex & 0xff, 255];
}

function round2(v: number): number {
	return Math.round(v * 100) / 100;
}

// Matching xnotes-android InkPalette.kt dark & light slots.
export const INK_PALETTE_DARK: readonly Rgba[] = [
	rgb(0xff6b9a),
	rgb(0xf2eee6),
	rgb(0xa893ff),
	rgb(0x7df4ea),
	rgb(0xffc247),
	rgb(0x00e676),
	rgb(0xff5c5c),
	rgb(0x5c8cff),
	rgb(0xff913c),
	rgb(0xbef03c),
	rgb(0x58c4ff),
	rgb(0x8e8e96),
	rgb(0xb98257),
	rgb(0x7b8fe6),
	rgb(0x141414),
];

export const INK_PALETTE_LIGHT: readonly Rgba[] = [
	rgb(0xd6336c),
	rgb(0x1a1726),
	rgb(0x5b3fd6),
	rgb(0x0f8a8a),
	rgb(0xb7791f),
	rgb(0x1e8c45),
	rgb(0xd93030),
	rgb(0x2457e0),
	rgb(0xe0661a),
	rgb(0x5e9a0a),
	rgb(0x0a84c2),
	rgb(0x6e6e78),
	rgb(0x8b5a2e),
	rgb(0x283c8c),
	rgb(0xececec),
];

export const HIGHLIGHTER_DEFAULT_COLOR: Rgba = [255, 213, 79, 255];

export interface ToolState {
	activeTool: EditorTool;
	selectMode: SelectMode;
	penTip: PenTip;
	penColor: Rgba;
	penWidth: number;
	penNeon: boolean;
	speedStrength: number;
	speedSmoothing: number;
	speedTop: number;
	highlighterColor: Rgba;
	highlighterWidth: number;
	highlighterAlpha: number;
	highlighterInverse: boolean;
	eraseMode: EraseMode;
	eraserRadius: number;
	shapeKind: ShapeKindOption;
	shapeColor: Rgba;
	shapeFillEnabled: boolean;
	shapeFillColor: Rgba;
	shapeWidth: number;
	shapeDashed: boolean;
	shapeNeon: boolean;
	textColor: Rgba;
	textSizePt: number;
	textFontFace: FontFaceOption;
	textBold: boolean;
	textItalic: boolean;
	textUnderline: boolean;
	textStrike: boolean;
	textAlign: TextAlign;
	textMath: boolean;
	tapeMode: TapeMode;
	tapePattern: TapePattern;
	tapeColor: Rgba;
	tapeWidth: number;
}

export function createDefaultToolState(): ToolState {
	return {
		activeTool: "hand",
		selectMode: "marquee",
		penTip: "pen",
		penColor: [26, 23, 38, 255],
		penWidth: 3,
		penNeon: false,
		speedStrength: 0.8,
		speedSmoothing: 0.25,
		speedTop: 0.6,
		highlighterColor: [...HIGHLIGHTER_DEFAULT_COLOR],
		highlighterWidth: 18,
		highlighterAlpha: 0.4,
		highlighterInverse: false,
		eraseMode: "stroke",
		eraserRadius: 14,
		shapeKind: "rectangle",
		shapeColor: [26, 23, 38, 255],
		shapeFillEnabled: false,
		shapeFillColor: [92, 140, 255, 70],
		shapeWidth: 3,
		shapeDashed: false,
		shapeNeon: false,
		textColor: [26, 23, 38, 255],
		textSizePt: 14,
		textFontFace: "sans",
		textBold: false,
		textItalic: false,
		textUnderline: false,
		textStrike: false,
		textAlign: "left",
		textMath: false,
		tapeMode: "straight",
		tapePattern: "solid",
		tapeColor: [255, 194, 71, 255],
		tapeWidth: TAPE_DEFAULT_WIDTH,
	};
}

// Exact formula from xnotes-android InteractionController.kt smoothScaleFor(zoom).
export function smoothScaleFor(zoom: number): number {
	if (typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0) {
		return Math.min(1, 1 / zoom);
	}
	return 1;
}

export function createStrokeItem(
	state: ToolState,
	samples: number[][],
	opts: { zoom: number; isStylus: boolean; roundSamples?: boolean; speedScale?: number },
): StrokeItem {
	const smoothScale = smoothScaleFor(opts.zoom);
	const isSpeed = state.activeTool !== "highlighter" && state.penTip === "speed";
	const outSamples = opts.roundSamples ? roundStrokeSamples(samples, isSpeed) : samples;

	if (state.activeTool === "highlighter") {
		const config: StrokeConfig = {
			base_width: state.highlighterWidth,
			pressure_enabled: false,
			pressure_min_factor: 1.0,
			direction_strength: 0.0,
			rgba: [...state.highlighterColor],
			highlighter_alpha: state.highlighterAlpha,
		};
		if (state.highlighterInverse) {
			config.highlighter_inverse = true;
		}
		const item: StrokeItem = {
			kind: "stroke",
			tool: "highlighter",
			config,
			samples: outSamples,
		};
		if (smoothScale !== 1) {
			item.smooth_scale = Math.round(smoothScale * 10000) / 10000;
		}
		return item;
	}

	const tip = state.penTip;
	const pressureMinFactor =
		tip === "calligraphy" ? 0.4 : tip === "taper" ? 0.45 : tip === "dashed" ? 1.0 : 0.35;
	const config: StrokeConfig = {
		base_width: state.penWidth,
		pressure_enabled: tip !== "dashed" && opts.isStylus,
		pressure_min_factor: pressureMinFactor,
		direction_strength: tip === "calligraphy" ? 0.6 : 0.0,
		rgba: [...state.penColor],
	};
	if (tip === "taper") {
		config.taper_enabled = true;
		config.taper_min_factor = 0.05;
	}
	if (tip === "dashed") {
		config.dash_length = 10;
		config.dash_gap = 8;
	}
	if (tip === "speed") {
		config.speed_strength = state.speedStrength;
		config.speed_smoothing = state.speedSmoothing;
		config.speed_top = state.speedTop;
	}
	if (state.penNeon) {
		config.neon = true;
		config.neon_strength = 0.6;
	}

	const item: StrokeItem = {
		kind: "stroke",
		tool: tip,
		config,
		samples: outSamples,
	};
	if (tip === "speed") {
		const rawScale = opts.speedScale ?? opts.zoom ?? 1;
		if (typeof rawScale === "number" && Number.isFinite(rawScale) && rawScale > 0) {
			item.speed_scale = Math.round(rawScale * 10000) / 10000;
		}
	}
	if (smoothScale !== 1) {
		item.smooth_scale = Math.round(smoothScale * 10000) / 10000;
	}
	return item;
}

export function createTapeItem(
	state: ToolState,
	start: Point,
	end: Point,
	path: Point[],
	snapShift = false,
): TapeItem {
	const geom = buildTapeFromDrag(state.tapeMode, start, end, path, state.tapeWidth, snapShift);
	const item: TapeItem = {
		kind: "tape",
		mode: state.tapeMode,
		points: geom.points,
		width: geom.width,
		rgba: tapeCoverColor(state.tapeColor),
	};
	if (state.tapePattern !== "solid") {
		item.pattern = state.tapePattern;
	}
	return item;
}

export function createShapeItem(
	state: ToolState,
	start: Point,
	end: Point,
	constrainShift = false,
): ShapeItem {
	const [sx, sy] = start;
	let [ex, ey] = end;

	if (constrainShift) {
		const dx = ex - sx;
		const dy = ey - sy;
		if (LINE_SHAPES.has(state.shapeKind)) {
			const len = Math.hypot(dx, dy);
			if (len > 1e-6) {
				const step = Math.PI / 12; // 15°
				const angle = Math.round(Math.atan2(dy, dx) / step) * step;
				ex = sx + Math.cos(angle) * len;
				ey = sy + Math.sin(angle) * len;
			}
		} else {
			const side = Math.max(Math.abs(dx), Math.abs(dy));
			ex = sx + (dx < 0 ? -side : side);
			ey = sy + (dy < 0 ? -side : side);
		}
	}

	const item: ShapeItem = {
		kind: "shape",
		shape: state.shapeKind,
		start: [round2(sx), round2(sy)],
		end: [round2(ex), round2(ey)],
		stroke_rgba: [...state.shapeColor],
		stroke_width: state.shapeWidth,
		fill_rgba:
			state.shapeFillEnabled && CLOSED_SHAPES.has(state.shapeKind) ? [...state.shapeFillColor] : null,
	};
	if (state.shapeDashed) {
		item.dashed = true;
		item.dash_length = 10;
		item.dash_gap = 8;
	}
	if (state.shapeNeon) {
		item.neon = true;
		item.neon_strength = 0.6;
	}
	return item;
}

export function createTextItem(
	state: ToolState,
	pos: Point,
	text: string,
	width = 260,
): TextItem {
	const item: TextItem = {
		kind: "text",
		pos: [round2(pos[0]), round2(pos[1])],
		width: round2(Math.max(24, width)),
		text,
		rgba: [...state.textColor],
		point_size: state.textSizePt,
	};
	if (state.textFontFace && state.textFontFace !== "mono") {
		item.font_face = state.textFontFace;
	}
	if (state.textBold) item.bold = true;
	if (state.textItalic) item.italic = true;
	if (state.textUnderline) item.underline = true;
	if (state.textStrike) item.strike = true;
	if (state.textAlign !== "left") item.align = state.textAlign;
	if (state.textMath) item.math = true;
	return item;
}
