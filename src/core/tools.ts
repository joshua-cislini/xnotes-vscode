import { roundStrokeSamples } from "./edits.ts";
import type { Rgba, StrokeConfig, StrokeItem } from "./manifestTypes.ts";

// Tool state, color palettes matching InkPalette.kt, and stroke item factory.
// Zero DOM dependencies.

export type EditorTool = "hand" | "pen" | "highlighter" | "eraser";
export type PenTip = "pen" | "calligraphy" | "taper" | "dashed";

function rgb(hex: number): Rgba {
	return [(hex >> 16) & 0xff, (hex >> 8) & 0xff, hex & 0xff, 255];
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
	penTip: PenTip;
	penColor: Rgba;
	penWidth: number;
	penNeon: boolean;
	highlighterColor: Rgba;
	highlighterWidth: number;
	highlighterAlpha: number;
	highlighterInverse: boolean;
	eraserRadius: number;
}

export function createDefaultToolState(): ToolState {
	return {
		activeTool: "hand",
		penTip: "pen",
		penColor: [26, 23, 38, 255],
		penWidth: 3,
		penNeon: false,
		highlighterColor: [...HIGHLIGHTER_DEFAULT_COLOR],
		highlighterWidth: 18,
		highlighterAlpha: 0.4,
		highlighterInverse: false,
		eraserRadius: 14,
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
	opts: { zoom: number; isStylus: boolean; roundSamples?: boolean },
): StrokeItem {
	const smoothScale = smoothScaleFor(opts.zoom);
	const outSamples = opts.roundSamples ? roundStrokeSamples(samples, false) : samples;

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
	if (smoothScale !== 1) {
		item.smooth_scale = Math.round(smoothScale * 10000) / 10000;
	}
	return item;
}
