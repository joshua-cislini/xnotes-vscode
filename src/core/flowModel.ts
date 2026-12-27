import type { Rgba } from "./manifestTypes.ts";

// Pure, zero-DOM model for the note's flowing rich text (flow.xml).

export type ParaAlign = "left" | "center" | "right" | "justify";
export type ListKind = "none" | "bullet" | "ordered" | "check";
export type TableBorders = "all" | "outer" | "horizontal" | "none";

export interface CharStyle {
	bold: boolean;
	italic: boolean;
	underline: boolean;
	strike: boolean;
	code: boolean;
	color: Rgba | null;
	highlight: Rgba | null;
	sizePt: number | null;
	face: string | null;
	link: string | null;
	math: boolean; // the run's text is LaTeX
	mathDisplay: boolean;
}

export interface Run {
	text: string;
	style: CharStyle;
}

export interface Paragraph {
	runs: Run[];
	align: ParaAlign;
	indent: number;
	list: ListKind;
	checked: boolean;
	codeLang: string | null; // non-null marks a code line
	headingLevel: number;
	rule: boolean; // an empty line drawn as a hairline
	breakBefore: boolean; // starts the next page
	breakToPage: number | null; // with breakBefore, the earliest page it starts on
	listStart: number | null; // the number an ordered item restarts its list at
	quoteId?: number | null; // shared id for consecutive quote/callout paragraphs
	callout?: string | null; // callout kind id (e.g. "note", "tip", "warning")
}

export interface TableStyle {
	paddingPt: number;
	lineColor: Rgba | null;
	lineWidthPt: number;
	borders: TableBorders;
	headerRow: boolean;
	banded: boolean;
	tint: Rgba | null;
}

export interface FlowTable {
	widths: number[]; // column fractions summing to 1
	minHeightsPt: number[]; // per row, 0 = as tall as the text
	style: TableStyle;
	width: number; // fraction of the text column
	cells: Paragraph[][][]; // rows of cells of paragraphs, every row full
}

export type FlowBlock = { kind: "para"; para: Paragraph } | { kind: "table"; table: FlowTable };

export interface FlowMargins {
	leftMm: number;
	topMm: number;
	rightMm: number;
	bottomMm: number;
}

export interface TextFlow {
	blocks: FlowBlock[];
	margins: FlowMargins;
	defaultFace: string;
	defaultSizePt: number;
	defaultColor: Rgba | null; // null follows the paper
	monoFace: string;
}

export const DEFAULT_SIZE_PT = 12;
export const DEFAULT_MARGIN_MM = 20;
export const MAX_INDENT = 6;
export const MAX_HEADING = 6;
export const INDENT_MM_PER_LEVEL = 10;
export const MIN_FRACTION = 0.02;
export const HEADING_SCALE = [2.0, 1.75, 1.55, 1.4, 1.25, 1.1];

export const DEFAULT_STYLE: CharStyle = {
	bold: false,
	italic: false,
	underline: false,
	strike: false,
	code: false,
	color: null,
	highlight: null,
	sizePt: null,
	face: null,
	link: null,
	math: false,
	mathDisplay: false,
};

export function headingStyle(level: number, baseSizePt: number): CharStyle {
	const i = Math.min(Math.max(level - 1, 0), HEADING_SCALE.length - 1);
	return { ...DEFAULT_STYLE, bold: true, sizePt: baseSizePt * HEADING_SCALE[i] };
}

export function plainText(para: Paragraph): string {
	return para.runs.map((r) => r.text).join("");
}

export function emptyParagraph(): Paragraph {
	return {
		runs: [],
		align: "left",
		indent: 0,
		list: "none",
		checked: false,
		codeLang: null,
		headingLevel: 0,
		rule: false,
		breakBefore: false,
		breakToPage: null,
		listStart: null,
	};
}

export function createEmptyFlow(overrides?: Partial<TextFlow>): TextFlow {
	return {
		blocks: [],
		margins: overrides?.margins
			? { ...overrides.margins }
			: {
					leftMm: DEFAULT_MARGIN_MM,
					topMm: DEFAULT_MARGIN_MM,
					rightMm: DEFAULT_MARGIN_MM,
					bottomMm: DEFAULT_MARGIN_MM,
				},
		defaultFace: overrides?.defaultFace ?? "sans",
		defaultSizePt: overrides?.defaultSizePt ?? DEFAULT_SIZE_PT,
		defaultColor: overrides?.defaultColor ?? null,
		monoFace: overrides?.monoFace ?? "mono",
	};
}

export function isDefaultFlowSettings(flow: TextFlow): boolean {
	return (
		flow.margins.leftMm === DEFAULT_MARGIN_MM &&
		flow.margins.topMm === DEFAULT_MARGIN_MM &&
		flow.margins.rightMm === DEFAULT_MARGIN_MM &&
		flow.margins.bottomMm === DEFAULT_MARGIN_MM &&
		flow.defaultFace === "sans" &&
		flow.defaultSizePt === DEFAULT_SIZE_PT &&
		flow.defaultColor === null &&
		flow.monoFace === "mono"
	);
}

export function isEmptyFlow(flow: TextFlow): boolean {
	if (flow.blocks.length === 0) return true;
	if (flow.blocks.length > 1) return false;
	const b = flow.blocks[0];
	if (b.kind !== "para") return false;
	const p = b.para;
	return (
		plainText(p).length === 0 &&
		p.align === "left" &&
		p.indent === 0 &&
		p.list === "none" &&
		!p.checked &&
		p.codeLang === null &&
		p.headingLevel === 0 &&
		!p.rule &&
		!p.breakBefore &&
		p.quoteId == null &&
		p.callout == null
	);
}

// Column fractions scaled to sum to 1 with none below the minimum share.
export function normalizedWidths(widths: number[]): number[] {
	if (widths.length === 0) return widths;
	const floor = Math.min(MIN_FRACTION, 1 / widths.length);
	let w = widths.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
	const total = w.reduce((a, b) => a + b, 0);
	w = total <= 0 ? widths.map(() => 1 / widths.length) : w.map((v) => v / total);
	for (let k = 0; k < widths.length; k++) {
		const low = w.map((v) => v < floor);
		if (!low.some(Boolean)) break;
		const spare = 1 - floor * low.filter(Boolean).length;
		const rest = w.filter((_, i) => !low[i]).reduce((a, b) => a + b, 0);
		w = w.map((v, i) => (low[i] ? floor : (v * spare) / rest));
	}
	return w;
}

// Every math run in the flow, for typesetting ahead of layout.
export function flowMath(flow: TextFlow): { latex: string; display: boolean }[] {
	const out: { latex: string; display: boolean }[] = [];
	const visit = (p: Paragraph) => {
		for (const r of p.runs) if (r.style.math && r.text) out.push({ latex: r.text, display: r.style.mathDisplay });
	};
	for (const b of flow.blocks) {
		if (b.kind === "para") visit(b.para);
		else for (const row of b.table.cells) for (const cell of row) cell.forEach(visit);
	}
	return out;
}
