/*
 * Derived from xnotes-obsidian/src/view.ts (https://github.com/NeDDy3z/xnotes-obsidian),
 * authored by Erik Vaněk under the Apache License, Version 2.0.
 * Modifications for VS Code: standalone Webview editor using bundled pdfjs-dist
 * with a Blob-URL worker, ResizeObserver auto-fit, accessible editing toolbar,
 * wet-ink overlay, whole-stroke & area eraser, shapes, text/LaTeX inline editor,
 * selection/transform overlay, image insertion/paste, page management, and keyboard shortcuts.
 */

import katex from "katex";
import * as pdfjsLib from "pdfjs-dist";
import { nextImageAssetName } from "../core/archive.ts";
import {
	applyEdit,
	createBlankPage,
	revertEdit,
	shiftBookmarksForDelete,
	shiftBookmarksForInsert,
	shiftBookmarksForReorder,
	type XNoteEdit,
} from "../core/edits.ts";
import {
	DEFAULT_MARGIN_MM,
	DEFAULT_SIZE_PT,
	flowMath,
	isEmptyFlow,
	parseFlowXml,
} from "../core/flow.ts";
import { layoutFlow, type PageFlow } from "../core/flowLayout.ts";
import { flowToMarkdown, markdownToFlow } from "../core/flowMarkdown.ts";
import { serializeFlowOrNull } from "../core/flowSerializer.ts";
import {
	findTopmostItemAt,
	itemIntersectsRect,
	recolorItem,
	scaleItem,
	translateItem,
	unionBounds,
	type Bounds,
} from "../core/geometry.ts";
import { eraseStrokeByCircle, findHitStrokeIndices } from "../core/hitTest.ts";
import type { ImageItem, Item, Manifest, PageStyle, Rgba, ShapeItem, StrokeItem, TextAlign, TextItem } from "../core/manifestTypes.ts";
import { MathSetter } from "../core/math.ts";
import { parseXNote, parseXNoteFromParts } from "../core/parser.ts";
import { clearImageCache, renderPage, renderShape, renderStroke, type PdfSource } from "../core/renderer.ts";
import { TextMeasurer } from "../core/text.ts";
import {
	createDefaultToolState,
	createShapeItem,
	createStrokeItem,
	createTextItem,
	INK_PALETTE_DARK,
	INK_PALETTE_LIGHT,
	type EditorTool,
	type EraseMode,
	type FontFaceOption,
	type PenTip,
	type ShapeKindOption,
	type ToolState,
} from "../core/tools.ts";
import type { XNoteDocument } from "../core/types.ts";

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 5;
const ZOOM_STEP = 1.25;
const SOURCE_PDF = "assets/source.pdf";
const DEFAULT_DPI = 150;
const MIN_SAMPLE_DIST_PX = 0.5;
const PT_TO_PX = DEFAULT_DPI / 72;

const SVG_NS = "http://www.w3.org/2000/svg";

type HandleDir = "nw" | "ne" | "sw" | "se" | "w" | "e";

interface PdfDocument extends PdfSource {
	destroy(): Promise<void>;
}

interface PageRef {
	wrap: HTMLElement;
	canvas: HTMLCanvasElement;
	wetCanvas: HTMLCanvasElement;
	mathLayer: HTMLElement;
}

interface SelectionState {
	pageIndex: number;
	indices: Set<number>;
}

interface ActiveTextEdit {
	pageIndex: number;
	itemIndex: number | null; // null when creating a new text box
	origItem: TextItem | null;
	pos: [number, number];
	width: number;
	rgba: Rgba;
	sizePt: number;
	fontFace: FontFaceOption;
	bold: boolean;
	italic: boolean;
	underline: boolean;
	strike: boolean;
	align: TextAlign;
	math: boolean;
	wrapEl: HTMLElement;
	textarea: HTMLTextAreaElement;
	previewEl: HTMLElement;
}

interface ActiveStrokeGesture {
	mode: "draw";
	pointerId: number;
	pointerType: string;
	pageIndex: number;
	samples: number[][];
	lastX: number;
	lastY: number;
	rafId: number | null;
	strokeTemplate: StrokeItem;
}

interface ActiveEraseGesture {
	mode: "erase";
	pointerId: number;
	pageIndex: number;
	erased: Set<number>;
	tempFromTail: boolean;
}

interface ActiveAreaEraseGesture {
	mode: "areaErase";
	pointerId: number;
	pageIndex: number;
	prevItems: Item[];
	workingItems: Item[];
	dirty: boolean;
	tempFromTail: boolean;
	renderRaf: number | null;
}

interface ActiveShapeGesture {
	mode: "shape";
	pointerId: number;
	pageIndex: number;
	startX: number;
	startY: number;
	curX: number;
	curY: number;
	shift: boolean;
	rafId: number | null;
}

interface ActiveMarqueeGesture {
	mode: "marquee";
	pointerId: number;
	pageIndex: number;
	startX: number;
	startY: number;
	curX: number;
	curY: number;
	additive: boolean;
	el: HTMLElement;
}

interface ActiveTransformGesture {
	mode: "move" | "resize";
	pointerId: number;
	pageIndex: number;
	handle?: HandleDir;
	startX: number;
	startY: number;
	origBounds: Bounds;
	curBounds: Bounds;
	origItems: Array<{ index: number; item: Item }>;
	lastItems: Array<{ index: number; item: Item }>;
	rafId: number | null;
}

interface ActivePanGesture {
	mode: "pan";
	pointerId: number;
	startX: number;
	startY: number;
	startScrollLeft: number;
	startScrollTop: number;
}

type ActiveGesture =
	| ActiveStrokeGesture
	| ActiveEraseGesture
	| ActiveAreaEraseGesture
	| ActiveShapeGesture
	| ActiveMarqueeGesture
	| ActiveTransformGesture
	| ActivePanGesture;

export interface XNoteViewerOptions {
	pdfWorkerUri: string;
	onEdit: (edit: XNoteEdit) => void;
	onUndo: () => void;
	onRedo: () => void;
	onReload: () => void;
	onNotify: (level: "warning" | "error", message: string) => void;
}

function rgbaToHex(c: Rgba): string {
	const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
	return `#${h(c[0])}${h(c[1])}${h(c[2])}`;
}

function hexToRgba(hex: string, alpha = 255): Rgba | null {
	const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
	if (!m) return null;
	const v = parseInt(m[1], 16);
	return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff, alpha];
}

function rgbaToCss(c: Rgba): string {
	return `rgb(${c[0] | 0}, ${c[1] | 0}, ${c[2] | 0})`;
}

function sameRgb(a: Rgba, b: Rgba): boolean {
	return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function makeIcon(pathD: string): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", "16");
	svg.setAttribute("height", "16");
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.8");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("aria-hidden", "true");
	const p = document.createElementNS(SVG_NS, "path");
	p.setAttribute("d", pathD);
	svg.appendChild(p);
	return svg;
}

const ICONS = {
	hand: () =>
		makeIcon("M18 11V6a2 2 0 0 0-4 0v4M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8l-1.5-1.5a2 2 0 0 0-2.8 2.8L7 21h9a4 4 0 0 0 4-4v-6a2 2 0 0 0-2-2z"),
	select: () => makeIcon("M4 4l6 17 2.5-7.5L20 11 4 4z"),
	pen: () => makeIcon("M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"),
	highlighter: () => makeIcon("m9 11-6 6v3h9l3-3M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"),
	eraser: () => makeIcon("m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21M22 21H7M5 11l9 9"),
	shape: () => makeIcon("M3 3h8v8H3zM16 3l5 8H11zM14 17a4 4 0 1 0 8 0 4 4 0 1 0-8 0"),
	text: () => makeIcon("M4 7V4h16v3M9 20h6M12 4v16"),
	image: () => makeIcon("M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 15l-5-5L5 21"),
	undo: () => makeIcon("M3 7v6h6M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"),
	redo: () => makeIcon("M21 7v6h-6M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7"),
	addPage: () => makeIcon("M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M12 18v-6M9 15h6"),
	deletePage: () => makeIcon("M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M9 15h6"),
	pageStyle: () => makeIcon("M4 5h16M4 12h16M4 19h16M8 5v14M16 5v14"),
	flow: () => makeIcon("M4 6h16M4 10h16M4 14h10M4 18h14"),
	reload: () => makeIcon("M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5"),
};

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function isDarkPageColor(color?: Rgba): boolean {
	if (!color) return false;
	const lum = (0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2]) / 255;
	return lum < 0.5;
}

function imageExtFromMime(mime: string): string {
	switch (mime.toLowerCase()) {
		case "image/jpeg":
		case "image/jpg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		default:
			return "png";
	}
}

export class XNoteViewer {
	private readonly root: HTMLElement;
	private readonly options: XNoteViewerOptions;
	private readonly math = new MathSetter();
	private readonly toolbarEl: HTMLElement;
	private readonly pagesEl: HTMLElement;
	private readonly zoomLabel: HTMLButtonElement;
	private readonly pageCountEl: HTMLElement;
	private readonly statusEl: HTMLElement;
	private readonly eraserCursor: HTMLElement;
	private readonly fileInput: HTMLInputElement;
	private readonly resizeObserver: ResizeObserver;

	// Toolbar controls
	private readonly toolButtons = new Map<EditorTool, HTMLButtonElement>();
	private readonly styleTriggerBtn: HTMLButtonElement;
	private readonly styleSwatchDot: HTMLElement;
	private readonly styleSizeLabel: HTMLElement;
	private readonly stylePopover: HTMLElement;
	private readonly undoBtn: HTMLButtonElement;
	private readonly redoBtn: HTMLButtonElement;
	private readonly addPageBtn: HTMLButtonElement;
	private readonly deletePageBtn: HTMLButtonElement;
	private readonly pageTriggerBtn: HTMLButtonElement;
	private readonly pagePopover: HTMLElement;
	private readonly dupPageBtn: HTMLButtonElement;
	private readonly movePageUpBtn: HTMLButtonElement;
	private readonly movePageDownBtn: HTMLButtonElement;
	private readonly styleScopeSelect: HTMLSelectElement;
	private readonly paperPatternSelect: HTMLSelectElement;
	private readonly paperSpacingInput: HTMLInputElement;
	private readonly paperSpacingLabel: HTMLElement;
	private readonly paperColorPicker: HTMLInputElement;
	private readonly rulingColorPicker: HTMLInputElement;
	private readonly rulingAlphaInput: HTMLInputElement;
	private readonly rulingAlphaLabel: HTMLElement;
	private readonly flowToggleBtn: HTMLButtonElement;
	private readonly flowPanel: HTMLElement;
	private readonly flowStatusBadge: HTMLElement;
	private readonly flowApplyBtn: HTMLButtonElement;
	private readonly flowDiscardBtn: HTMLButtonElement;
	private readonly flowFaceSelect: HTMLSelectElement;
	private readonly flowSizeInput: HTMLInputElement;
	private readonly flowMarginInput: HTMLInputElement;
	private readonly flowAutoColorCheck: HTMLInputElement;
	private readonly flowColorPicker: HTMLInputElement;
	private readonly flowTextarea: HTMLTextAreaElement;

	// Style popover elements
	private readonly tipGroup: HTMLElement;
	private readonly tipButtons = new Map<PenTip, HTMLButtonElement>();
	private readonly neonRow: HTMLElement;
	private readonly neonCheckbox: HTMLInputElement;
	private readonly highlighterSection: HTMLElement;
	private readonly hlAlphaInput: HTMLInputElement;
	private readonly hlAlphaLabel: HTMLElement;
	private readonly hlInverseCheckbox: HTMLInputElement;
	private readonly eraseModeSection: HTMLElement;
	private readonly eraseModeButtons = new Map<EraseMode, HTMLButtonElement>();
	private readonly shapeSection: HTMLElement;
	private readonly shapeKindButtons = new Map<ShapeKindOption, HTMLButtonElement>();
	private readonly shapeDashedCheckbox: HTMLInputElement;
	private readonly shapeNeonCheckbox: HTMLInputElement;
	private readonly shapeFillCheckbox: HTMLInputElement;
	private readonly shapeFillPicker: HTMLInputElement;
	private readonly textSection: HTMLElement;
	private readonly textMathButtons = new Map<"text" | "math", HTMLButtonElement>();
	private readonly textFontSelect: HTMLSelectElement;
	private readonly textBoldBtn: HTMLButtonElement;
	private readonly textItalicBtn: HTMLButtonElement;
	private readonly textUnderlineBtn: HTMLButtonElement;
	private readonly textStrikeBtn: HTMLButtonElement;
	private readonly textAlignButtons = new Map<TextAlign, HTMLButtonElement>();
	private readonly colorSection: HTMLElement;
	private readonly paletteGrid: HTMLElement;
	private readonly paletteToggleBtn: HTMLButtonElement;
	private readonly colorPicker: HTMLInputElement;
	private readonly sizeSection: HTMLElement;
	private readonly sizeLabelTitle: HTMLElement;
	private readonly sizeInput: HTMLInputElement;
	private readonly sizeValueLabel: HTMLElement;

	private doc: XNoteDocument | null = null;
	private rawFlowXml: string | null = null;
	private flowDraftDirty = false;
	private flowPreviewTimer: number | null = null;
	private flowPanelOpen = false;
	private assetUrls = new Map<string, string>();
	private pdf: PdfDocument | null = null;
	private workerBlobUrl: string | null = null;
	private workerConfigured = false;
	private flowPages: PageFlow[] | null = null;
	private pageRefs: PageRef[] = [];
	private activePageIndex = 0;
	private zoom = 1;
	private fit = true;
	private renderScale = 1;
	private loadSeq = 0;
	private canUndo = false;
	private canRedo = false;
	private scrollRaf: number | null = null;

	private readonly tools: ToolState = createDefaultToolState();
	private useDarkPalette = false;
	private spacePanning = false;
	private activeGesture: ActiveGesture | null = null;
	private lastPointerPos: { clientX: number; clientY: number } | null = null;

	// Selection & inline text editor overlays
	private selection: SelectionState | null = null;
	private selectionBoxEl: HTMLElement | null = null;
	private activeTextEdit: ActiveTextEdit | null = null;

	constructor(root: HTMLElement, options: XNoteViewerOptions) {
		this.root = root;
		this.options = options;

		const container = document.createElement("div");
		container.className = "xnote-view";

		// ── Accessible Toolbar (single tab stop via focusgroup + fallback) ──
		const bar = document.createElement("div");
		bar.className = "xnote-toolbar";
		bar.setAttribute("role", "toolbar");
		bar.setAttribute("focusgroup", "toolbar wrap");
		bar.setAttribute("aria-label", "xnotes Editor Controls");
		bar.setAttribute("aria-controls", "xnote-pages-region");
		this.toolbarEl = bar;

		const addSep = () => {
			const sep = document.createElement("span");
			sep.className = "xnote-sep";
			sep.setAttribute("role", "separator");
			sep.setAttribute("aria-orientation", "vertical");
			bar.appendChild(sep);
		};

		const addGroup = (label: string): HTMLElement => {
			const g = document.createElement("div");
			g.className = "xnote-group";
			g.setAttribute("role", "group");
			g.setAttribute("aria-label", label);
			bar.appendChild(g);
			return g;
		};

		const mkBtn = (
			parent: HTMLElement,
			label: string | SVGSVGElement,
			title: string,
			onClick: () => void,
			extraCls?: string,
		): HTMLButtonElement => {
			const b = document.createElement("button");
			b.type = "button";
			if (typeof label === "string") b.textContent = label;
			else b.appendChild(label);
			b.title = title;
			b.setAttribute("aria-label", title);
			b.className = extraCls ? `xnote-btn ${extraCls}` : "xnote-btn";
			b.addEventListener("click", () => {
				if (b.getAttribute("aria-disabled") === "true") return;
				onClick();
			});
			parent.appendChild(b);
			return b;
		};

		// Group 1: Tools
		const toolsGroup = addGroup("Tools");
		const toolDefs: Array<{ id: EditorTool; title: string; icon: () => SVGSVGElement }> = [
			{ id: "hand", title: "Hand / Pan (V / 1)", icon: ICONS.hand },
			{ id: "select", title: "Select / Transform (A / 2)", icon: ICONS.select },
			{ id: "pen", title: "Pen (P / 3)", icon: ICONS.pen },
			{ id: "highlighter", title: "Highlighter (H / 4)", icon: ICONS.highlighter },
			{ id: "eraser", title: "Eraser (E / 5)", icon: ICONS.eraser },
			{ id: "shape", title: "Shape (S / 6)", icon: ICONS.shape },
			{ id: "text", title: "Text / LaTeX (T / 7)", icon: ICONS.text },
		];
		for (const def of toolDefs) {
			const b = mkBtn(toolsGroup, def.icon(), def.title, () => this.setTool(def.id), "xnote-icon-btn");
			b.setAttribute("aria-pressed", String(this.tools.activeTool === def.id));
			this.toolButtons.set(def.id, b);
		}

		addSep();

		// Group 2: Tool Style popover trigger + Insert Image
		const styleGroup = addGroup("Tool Style and Insert");
		const styleBtn = document.createElement("button");
		styleBtn.type = "button";
		styleBtn.className = "xnote-btn xnote-style-btn";
		styleBtn.title = "Tool style options";
		styleBtn.setAttribute("aria-label", "Tool style options");
		styleBtn.setAttribute("popovertarget", "xnote-style-popover");
		styleBtn.setAttribute("aria-expanded", "false");
		this.styleSwatchDot = document.createElement("span");
		this.styleSwatchDot.className = "xnote-swatch-dot";
		this.styleSizeLabel = document.createElement("span");
		this.styleSizeLabel.className = "xnote-style-size";
		styleBtn.appendChild(this.styleSwatchDot);
		styleBtn.appendChild(this.styleSizeLabel);
		styleGroup.appendChild(styleBtn);
		this.styleTriggerBtn = styleBtn;

		this.fileInput = document.createElement("input");
		this.fileInput.type = "file";
		this.fileInput.accept = "image/png,image/jpeg,image/webp,image/gif";
		this.fileInput.hidden = true;
		this.fileInput.addEventListener("change", () => {
			const file = this.fileInput.files?.[0];
			this.fileInput.value = "";
			if (file) void this.insertImageBlob(file);
		});
		mkBtn(styleGroup, ICONS.image(), "Insert image (or paste image)", () => this.fileInput.click(), "xnote-icon-btn");

		// Style popover (button-revealing-a-panel, NOT role="menu")
		const popover = document.createElement("div");
		popover.id = "xnote-style-popover";
		popover.setAttribute("popover", "auto");
		popover.className = "xnote-popover";
		this.stylePopover = popover;

		// Pen tip section
		this.tipGroup = document.createElement("div");
		this.tipGroup.className = "xnote-pop-section";
		const tipLabel = document.createElement("div");
		tipLabel.className = "xnote-pop-label";
		tipLabel.textContent = "Pen Tip";
		this.tipGroup.appendChild(tipLabel);
		const tipRow = document.createElement("div");
		tipRow.className = "xnote-tip-row";
		for (const tip of [
			{ id: "pen" as PenTip, text: "Ballpoint" },
			{ id: "calligraphy" as PenTip, text: "Callig." },
			{ id: "taper" as PenTip, text: "Taper" },
			{ id: "dashed" as PenTip, text: "Dashed" },
		]) {
			const tb = document.createElement("button");
			tb.type = "button";
			tb.className = "xnote-btn xnote-tip-btn";
			tb.textContent = tip.text;
			tb.setAttribute("aria-pressed", String(this.tools.penTip === tip.id));
			tb.addEventListener("click", () => {
				this.tools.penTip = tip.id;
				if (this.tools.activeTool !== "pen") this.setTool("pen");
				else this.syncStyleUi();
			});
			tipRow.appendChild(tb);
			this.tipButtons.set(tip.id, tb);
		}
		this.tipGroup.appendChild(tipRow);
		popover.appendChild(this.tipGroup);

		// Neon toggle (Pen)
		this.neonRow = document.createElement("label");
		this.neonRow.className = "xnote-pop-check";
		this.neonCheckbox = document.createElement("input");
		this.neonCheckbox.type = "checkbox";
		this.neonCheckbox.addEventListener("change", () => {
			this.tools.penNeon = this.neonCheckbox.checked;
			if (this.tools.activeTool !== "pen") this.setTool("pen");
			else this.syncStyleUi();
		});
		const neonText = document.createElement("span");
		neonText.textContent = "Neon glow";
		this.neonRow.append(this.neonCheckbox, neonText);
		popover.appendChild(this.neonRow);

		// Highlighter section
		this.highlighterSection = document.createElement("div");
		this.highlighterSection.className = "xnote-pop-section";
		const hlAlphaHeader = document.createElement("div");
		hlAlphaHeader.className = "xnote-pop-header";
		const hlAlphaTitle = document.createElement("span");
		hlAlphaTitle.className = "xnote-pop-label";
		hlAlphaTitle.textContent = "Opacity";
		this.hlAlphaLabel = document.createElement("span");
		this.hlAlphaLabel.className = "xnote-pop-value";
		hlAlphaHeader.append(hlAlphaTitle, this.hlAlphaLabel);
		this.hlAlphaInput = document.createElement("input");
		this.hlAlphaInput.type = "range";
		this.hlAlphaInput.min = "10";
		this.hlAlphaInput.max = "100";
		this.hlAlphaInput.step = "5";
		this.hlAlphaInput.setAttribute("aria-label", "Highlighter opacity");
		this.hlAlphaInput.addEventListener("input", () => {
			this.tools.highlighterAlpha = Number(this.hlAlphaInput.value) / 100;
			this.syncStyleUi();
		});
		const hlInvRow = document.createElement("label");
		hlInvRow.className = "xnote-pop-check";
		this.hlInverseCheckbox = document.createElement("input");
		this.hlInverseCheckbox.type = "checkbox";
		this.hlInverseCheckbox.addEventListener("change", () => {
			this.tools.highlighterInverse = this.hlInverseCheckbox.checked;
			this.syncStyleUi();
		});
		const hlInvText = document.createElement("span");
		hlInvText.textContent = "Lighten (dark paper)";
		hlInvRow.append(this.hlInverseCheckbox, hlInvText);
		this.highlighterSection.append(hlAlphaHeader, this.hlAlphaInput, hlInvRow);
		popover.appendChild(this.highlighterSection);

		// Eraser mode section
		this.eraseModeSection = document.createElement("div");
		this.eraseModeSection.className = "xnote-pop-section";
		const emLabel = document.createElement("div");
		emLabel.className = "xnote-pop-label";
		emLabel.textContent = "Eraser Mode";
		const emRow = document.createElement("div");
		emRow.className = "xnote-seg-row";
		for (const m of [
			{ id: "stroke" as EraseMode, text: "Whole stroke" },
			{ id: "area" as EraseMode, text: "Partial (area)" },
		]) {
			const eb = document.createElement("button");
			eb.type = "button";
			eb.className = "xnote-btn xnote-tip-btn";
			eb.textContent = m.text;
			eb.setAttribute("aria-pressed", String(this.tools.eraseMode === m.id));
			eb.addEventListener("click", () => {
				this.tools.eraseMode = m.id;
				this.syncStyleUi();
			});
			emRow.appendChild(eb);
			this.eraseModeButtons.set(m.id, eb);
		}
		this.eraseModeSection.append(emLabel, emRow);
		popover.appendChild(this.eraseModeSection);

		// Shape section
		this.shapeSection = document.createElement("div");
		this.shapeSection.className = "xnote-pop-section";
		const shLabel = document.createElement("div");
		shLabel.className = "xnote-pop-label";
		shLabel.textContent = "Shape";
		const shGrid = document.createElement("div");
		shGrid.className = "xnote-shape-grid";
		for (const sk of [
			{ id: "line" as ShapeKindOption, text: "Line" },
			{ id: "arrow" as ShapeKindOption, text: "Arrow" },
			{ id: "rectangle" as ShapeKindOption, text: "Rect" },
			{ id: "ellipse" as ShapeKindOption, text: "Ellipse" },
			{ id: "triangle" as ShapeKindOption, text: "Triangle" },
			{ id: "axes" as ShapeKindOption, text: "Axes" },
			{ id: "numberline" as ShapeKindOption, text: "Num line" },
		]) {
			const sb = document.createElement("button");
			sb.type = "button";
			sb.className = "xnote-btn xnote-tip-btn";
			sb.textContent = sk.text;
			sb.setAttribute("aria-pressed", String(this.tools.shapeKind === sk.id));
			sb.addEventListener("click", () => {
				this.tools.shapeKind = sk.id;
				this.syncStyleUi();
			});
			shGrid.appendChild(sb);
			this.shapeKindButtons.set(sk.id, sb);
		}
		const shFlags = document.createElement("div");
		shFlags.className = "xnote-pop-inline-flags";
		const shDashLabel = document.createElement("label");
		shDashLabel.className = "xnote-pop-check";
		this.shapeDashedCheckbox = document.createElement("input");
		this.shapeDashedCheckbox.type = "checkbox";
		this.shapeDashedCheckbox.addEventListener("change", () => {
			this.tools.shapeDashed = this.shapeDashedCheckbox.checked;
		});
		shDashLabel.append(this.shapeDashedCheckbox, document.createTextNode("Dashed"));

		const shNeonLabel = document.createElement("label");
		shNeonLabel.className = "xnote-pop-check";
		this.shapeNeonCheckbox = document.createElement("input");
		this.shapeNeonCheckbox.type = "checkbox";
		this.shapeNeonCheckbox.addEventListener("change", () => {
			this.tools.shapeNeon = this.shapeNeonCheckbox.checked;
		});
		shNeonLabel.append(this.shapeNeonCheckbox, document.createTextNode("Neon"));

		const shFillLabel = document.createElement("label");
		shFillLabel.className = "xnote-pop-check";
		this.shapeFillCheckbox = document.createElement("input");
		this.shapeFillCheckbox.type = "checkbox";
		this.shapeFillCheckbox.addEventListener("change", () => {
			this.tools.shapeFillEnabled = this.shapeFillCheckbox.checked;
		});
		this.shapeFillPicker = document.createElement("input");
		this.shapeFillPicker.type = "color";
		this.shapeFillPicker.className = "xnote-color-input";
		this.shapeFillPicker.title = "Shape fill color";
		this.shapeFillPicker.setAttribute("aria-label", "Shape fill color");
		this.shapeFillPicker.value = rgbaToHex(this.tools.shapeFillColor);
		this.shapeFillPicker.addEventListener("input", () => {
			const c = hexToRgba(this.shapeFillPicker.value, 90);
			if (c) this.tools.shapeFillColor = c;
		});
		shFillLabel.append(this.shapeFillCheckbox, document.createTextNode("Fill"), this.shapeFillPicker);
		shFlags.append(shDashLabel, shNeonLabel, shFillLabel);
		this.shapeSection.append(shLabel, shGrid, shFlags);
		popover.appendChild(this.shapeSection);

		// Text / LaTeX section
		this.textSection = document.createElement("div");
		this.textSection.className = "xnote-pop-section";
		const txModeRow = document.createElement("div");
		txModeRow.className = "xnote-seg-row";
		for (const m of [
			{ id: "text" as const, text: "Plain Text" },
			{ id: "math" as const, text: "LaTeX Math" },
		]) {
			const tb = document.createElement("button");
			tb.type = "button";
			tb.className = "xnote-btn xnote-tip-btn";
			tb.textContent = m.text;
			tb.addEventListener("click", () => {
				this.tools.textMath = m.id === "math";
				this.syncStyleUi();
			});
			txModeRow.appendChild(tb);
			this.textMathButtons.set(m.id, tb);
		}
		const txFontRow = document.createElement("div");
		txFontRow.className = "xnote-pop-header";
		const txFontLbl = document.createElement("span");
		txFontLbl.className = "xnote-pop-label";
		txFontLbl.textContent = "Font";
		this.textFontSelect = document.createElement("select");
		this.textFontSelect.className = "xnote-select";
		this.textFontSelect.setAttribute("aria-label", "Text font family");
		for (const f of [
			{ id: "sans", name: "Sans" },
			{ id: "serif", name: "Serif" },
			{ id: "mono", name: "Mono" },
			{ id: "hand", name: "Hand" },
		]) {
			const opt = document.createElement("option");
			opt.value = f.id;
			opt.textContent = f.name;
			this.textFontSelect.appendChild(opt);
		}
		this.textFontSelect.addEventListener("change", () => {
			this.tools.textFontFace = this.textFontSelect.value as FontFaceOption;
		});
		txFontRow.append(txFontLbl, this.textFontSelect);

		const txFmtRow = document.createElement("div");
		txFmtRow.className = "xnote-fmt-row";
		const mkFmt = (txt: string, label: string, onClick: () => void) => {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "xnote-btn xnote-tip-btn";
			b.textContent = txt;
			b.setAttribute("aria-label", label);
			b.addEventListener("click", onClick);
			txFmtRow.appendChild(b);
			return b;
		};
		this.textBoldBtn = mkFmt("B", "Bold", () => {
			this.tools.textBold = !this.tools.textBold;
			this.syncStyleUi();
		});
		this.textItalicBtn = mkFmt("I", "Italic", () => {
			this.tools.textItalic = !this.tools.textItalic;
			this.syncStyleUi();
		});
		this.textUnderlineBtn = mkFmt("U", "Underline", () => {
			this.tools.textUnderline = !this.tools.textUnderline;
			this.syncStyleUi();
		});
		this.textStrikeBtn = mkFmt("S", "Strikethrough", () => {
			this.tools.textStrike = !this.tools.textStrike;
			this.syncStyleUi();
		});
		for (const al of [
			{ id: "left" as TextAlign, txt: "L" },
			{ id: "center" as TextAlign, txt: "C" },
			{ id: "right" as TextAlign, txt: "R" },
		]) {
			const b = mkFmt(al.txt, `Align ${al.id}`, () => {
				this.tools.textAlign = al.id;
				this.syncStyleUi();
			});
			this.textAlignButtons.set(al.id, b);
		}
		this.textSection.append(txModeRow, txFontRow, txFmtRow);
		popover.appendChild(this.textSection);

		// Color palette section
		this.colorSection = document.createElement("div");
		this.colorSection.className = "xnote-pop-section";
		const colorHeader = document.createElement("div");
		colorHeader.className = "xnote-pop-header";
		const colorTitle = document.createElement("span");
		colorTitle.className = "xnote-pop-label";
		colorTitle.textContent = "Color";
		const colorActions = document.createElement("div");
		colorActions.className = "xnote-pop-color-actions";
		this.paletteToggleBtn = document.createElement("button");
		this.paletteToggleBtn.type = "button";
		this.paletteToggleBtn.className = "xnote-btn xnote-mini-btn";
		this.paletteToggleBtn.addEventListener("click", () => {
			this.useDarkPalette = !this.useDarkPalette;
			this.renderPaletteSwatches();
		});
		this.colorPicker = document.createElement("input");
		this.colorPicker.type = "color";
		this.colorPicker.className = "xnote-color-input";
		this.colorPicker.title = "Custom color";
		this.colorPicker.setAttribute("aria-label", "Custom color");
		this.colorPicker.addEventListener("input", () => {
			const parsed = hexToRgba(this.colorPicker.value);
			if (!parsed) return;
			this.applyActiveColor(parsed);
		});
		colorActions.append(this.paletteToggleBtn, this.colorPicker);
		colorHeader.append(colorTitle, colorActions);
		this.paletteGrid = document.createElement("div");
		this.paletteGrid.className = "xnote-swatch-grid";
		this.colorSection.append(colorHeader, this.paletteGrid);
		popover.appendChild(this.colorSection);

		// Size slider section
		this.sizeSection = document.createElement("div");
		this.sizeSection.className = "xnote-pop-section";
		const sizeHeader = document.createElement("div");
		sizeHeader.className = "xnote-pop-header";
		this.sizeLabelTitle = document.createElement("span");
		this.sizeLabelTitle.className = "xnote-pop-label";
		this.sizeValueLabel = document.createElement("span");
		this.sizeValueLabel.className = "xnote-pop-value";
		sizeHeader.append(this.sizeLabelTitle, this.sizeValueLabel);
		this.sizeInput = document.createElement("input");
		this.sizeInput.type = "range";
		this.sizeInput.setAttribute("aria-label", "Tool size");
		this.sizeInput.addEventListener("input", () => {
			const v = Number(this.sizeInput.value);
			switch (this.tools.activeTool) {
				case "highlighter":
					this.tools.highlighterWidth = v;
					break;
				case "eraser":
					this.tools.eraserRadius = v;
					this.updateEraserCursorSize();
					break;
				case "shape":
					this.tools.shapeWidth = v;
					break;
				case "text":
					this.tools.textSizePt = v;
					break;
				default:
					this.tools.penWidth = v;
					break;
			}
			this.syncStyleUi();
		});
		this.sizeSection.append(sizeHeader, this.sizeInput);
		popover.appendChild(this.sizeSection);

		popover.addEventListener("toggle", (e) => {
			const open = (e as ToggleEvent).newState === "open";
			this.styleTriggerBtn.setAttribute("aria-expanded", String(open));
			if (open && !CSS.supports("position-area", "block-end")) {
				this.positionPopoverFallback();
			}
		});

		addSep();

		// Group 3: History
		const historyGroup = addGroup("History");
		this.undoBtn = mkBtn(historyGroup, ICONS.undo(), "Undo (Ctrl+Z)", () => this.options.onUndo(), "xnote-icon-btn");
		this.redoBtn = mkBtn(historyGroup, ICONS.redo(), "Redo (Ctrl+Shift+Z)", () => this.options.onRedo(), "xnote-icon-btn");
		this.setHistoryState(false, false);

		addSep();

		// Group 4: Pages & Paper
		const pagesGroup = addGroup("Pages and Paper");
		this.addPageBtn = mkBtn(pagesGroup, ICONS.addPage(), "Add blank page after current", () => this.addPage(), "xnote-icon-btn");
		this.deletePageBtn = mkBtn(pagesGroup, ICONS.deletePage(), "Delete current page", () => this.deleteCurrentPage(), "xnote-icon-btn");
		this.pageTriggerBtn = document.createElement("button");
		this.pageTriggerBtn.type = "button";
		this.pageTriggerBtn.className = "xnote-btn xnote-icon-btn";
		this.pageTriggerBtn.appendChild(ICONS.pageStyle());
		this.pageTriggerBtn.title = "Page actions and paper style";
		this.pageTriggerBtn.setAttribute("aria-label", "Page actions and paper style");
		this.pageTriggerBtn.setAttribute("popovertarget", "xnote-page-popover");
		this.pageTriggerBtn.setAttribute("aria-expanded", "false");
		pagesGroup.appendChild(this.pageTriggerBtn);
		this.addPageBtn.setAttribute("aria-disabled", "true");
		this.deletePageBtn.setAttribute("aria-disabled", "true");

		addSep();

		// Flow Text panel toggle
		const flowGroup = addGroup("Flowing Text");
		this.flowToggleBtn = mkBtn(flowGroup, ICONS.flow(), "Toggle Flowing Text editor (F)", () => this.toggleFlowPanel(), "xnote-icon-btn");
		this.flowToggleBtn.setAttribute("aria-pressed", "false");

		// Page & Paper popover
		const pagePopover = document.createElement("div");
		pagePopover.id = "xnote-page-popover";
		pagePopover.setAttribute("popover", "auto");
		pagePopover.className = "xnote-popover";
		this.pagePopover = pagePopover;

		const pgActionsSec = document.createElement("div");
		pgActionsSec.className = "xnote-pop-section";
		const pgActionsLbl = document.createElement("div");
		pgActionsLbl.className = "xnote-pop-label";
		pgActionsLbl.textContent = "Page Actions";
		const pgActionsGrid = document.createElement("div");
		pgActionsGrid.className = "xnote-seg-row";
		this.dupPageBtn = mkBtn(pgActionsGrid, "Duplicate", "Duplicate current page", () => this.duplicateCurrentPage(), "xnote-tip-btn");
		this.movePageUpBtn = mkBtn(pgActionsGrid, "Move Up", "Move page earlier", () => this.moveCurrentPage(-1), "xnote-tip-btn");
		this.movePageDownBtn = mkBtn(pgActionsGrid, "Move Down", "Move page later", () => this.moveCurrentPage(1), "xnote-tip-btn");
		mkBtn(pgActionsGrid, "Add Blank", "Add blank page after current", () => this.addPage(), "xnote-tip-btn");
		pgActionsSec.append(pgActionsLbl, pgActionsGrid);
		pagePopover.appendChild(pgActionsSec);

		const paperSec = document.createElement("div");
		paperSec.className = "xnote-pop-section";
		const scopeRow = document.createElement("div");
		scopeRow.className = "xnote-pop-header";
		const scopeLbl = document.createElement("span");
		scopeLbl.className = "xnote-pop-label";
		scopeLbl.textContent = "Paper & Ruling";
		this.styleScopeSelect = document.createElement("select");
		this.styleScopeSelect.className = "xnote-select";
		this.styleScopeSelect.setAttribute("aria-label", "Style scope");
		this.styleScopeSelect.innerHTML = '<option value="page">This page</option><option value="document">All pages</option>';
		this.styleScopeSelect.addEventListener("change", () => this.syncPageStyleUi());
		scopeRow.append(scopeLbl, this.styleScopeSelect);

		const patternRow = document.createElement("div");
		patternRow.className = "xnote-pop-header";
		const patLbl = document.createElement("span");
		patLbl.textContent = "Pattern";
		this.paperPatternSelect = document.createElement("select");
		this.paperPatternSelect.className = "xnote-select";
		this.paperPatternSelect.setAttribute("aria-label", "Paper pattern");
		this.paperPatternSelect.addEventListener("change", () => {
			const val = this.paperPatternSelect.value;
			this.applyPageStylePatch(val === "inherit" ? { pattern: undefined, template: undefined } : { pattern: val, template: undefined });
		});
		patternRow.append(patLbl, this.paperPatternSelect);

		const spHeader = document.createElement("div");
		spHeader.className = "xnote-pop-header";
		const spTitle = document.createElement("span");
		spTitle.textContent = "Spacing";
		this.paperSpacingLabel = document.createElement("span");
		this.paperSpacingLabel.className = "xnote-pop-value";
		spHeader.append(spTitle, this.paperSpacingLabel);
		this.paperSpacingInput = document.createElement("input");
		this.paperSpacingInput.type = "range";
		this.paperSpacingInput.min = "16";
		this.paperSpacingInput.max = "160";
		this.paperSpacingInput.step = "4";
		this.paperSpacingInput.setAttribute("aria-label", "Ruling spacing");
		this.paperSpacingInput.addEventListener("change", () => {
			this.applyPageStylePatch({ spacing: Number(this.paperSpacingInput.value) });
		});
		this.paperSpacingInput.addEventListener("input", () => {
			this.paperSpacingLabel.textContent = `${this.paperSpacingInput.value}px`;
		});

		const paperColorRow = document.createElement("div");
		paperColorRow.className = "xnote-pop-header";
		paperColorRow.appendChild(Object.assign(document.createElement("span"), { textContent: "Paper color" }));
		const paperColorCtrls = document.createElement("div");
		paperColorCtrls.className = "xnote-pop-color-actions";
		for (const hex of ["#ffffff", "#fbf6e8", "#eef0f3", "#1e1f26", "#0d0c14"]) {
			const sw = document.createElement("button");
			sw.type = "button";
			sw.className = "xnote-paper-swatch";
			sw.style.backgroundColor = hex;
			sw.title = hex;
			sw.setAttribute("aria-label", `Paper color ${hex}`);
			sw.addEventListener("click", () => {
				const c = hexToRgba(hex);
				if (c) this.applyPageStylePatch({ page_color: c });
			});
			paperColorCtrls.appendChild(sw);
		}
		this.paperColorPicker = document.createElement("input");
		this.paperColorPicker.type = "color";
		this.paperColorPicker.className = "xnote-color-input";
		this.paperColorPicker.setAttribute("aria-label", "Custom paper color");
		this.paperColorPicker.addEventListener("change", () => {
			const c = hexToRgba(this.paperColorPicker.value);
			if (c) this.applyPageStylePatch({ page_color: c });
		});
		paperColorCtrls.appendChild(this.paperColorPicker);
		paperColorRow.appendChild(paperColorCtrls);

		const ruleColorRow = document.createElement("div");
		ruleColorRow.className = "xnote-pop-header";
		ruleColorRow.appendChild(Object.assign(document.createElement("span"), { textContent: "Ruling color" }));
		const ruleColorCtrls = document.createElement("div");
		ruleColorCtrls.className = "xnote-pop-color-actions";
		this.rulingColorPicker = document.createElement("input");
		this.rulingColorPicker.type = "color";
		this.rulingColorPicker.className = "xnote-color-input";
		this.rulingColorPicker.setAttribute("aria-label", "Ruling color");
		this.rulingColorPicker.addEventListener("change", () => {
			const c = hexToRgba(this.rulingColorPicker.value, Math.round((Number(this.rulingAlphaInput.value) / 100) * 255));
			if (c) this.applyPageStylePatch({ pattern_color: c });
		});
		this.rulingAlphaLabel = document.createElement("span");
		this.rulingAlphaLabel.className = "xnote-pop-value";
		ruleColorCtrls.append(this.rulingColorPicker, this.rulingAlphaLabel);
		ruleColorRow.appendChild(ruleColorCtrls);

		this.rulingAlphaInput = document.createElement("input");
		this.rulingAlphaInput.type = "range";
		this.rulingAlphaInput.min = "15";
		this.rulingAlphaInput.max = "100";
		this.rulingAlphaInput.step = "5";
		this.rulingAlphaInput.setAttribute("aria-label", "Ruling opacity");
		this.rulingAlphaInput.addEventListener("input", () => {
			this.rulingAlphaLabel.textContent = `${this.rulingAlphaInput.value}%`;
		});
		this.rulingAlphaInput.addEventListener("change", () => {
			const c = hexToRgba(this.rulingColorPicker.value, Math.round((Number(this.rulingAlphaInput.value) / 100) * 255));
			if (c) this.applyPageStylePatch({ pattern_color: c });
		});

		paperSec.append(scopeRow, patternRow, spHeader, this.paperSpacingInput, paperColorRow, ruleColorRow, this.rulingAlphaInput);
		pagePopover.appendChild(paperSec);

		pagePopover.addEventListener("toggle", (e) => {
			const open = (e as ToggleEvent).newState === "open";
			this.pageTriggerBtn.setAttribute("aria-expanded", String(open));
			if (open) {
				this.syncPageStyleUi();
				if (!CSS.supports("position-area", "block-end")) {
					this.positionPopoverFallback(this.pageTriggerBtn, this.pagePopover);
				}
			}
		});

		const spacer = document.createElement("div");
		spacer.className = "xnote-toolbar-spacer";
		bar.appendChild(spacer);

		// Group 5: View & Zoom
		this.pageCountEl = document.createElement("span");
		this.pageCountEl.className = "xnote-page-count";
		bar.appendChild(this.pageCountEl);

		const viewGroup = addGroup("Zoom and view");
		mkBtn(viewGroup, "Fit", "Fit page width (Ctrl+0)", () => {
			this.fit = true;
			this.applyZoom();
		});
		mkBtn(viewGroup, "-", "Zoom out (Ctrl+-)", () => this.setZoom(this.zoom / ZOOM_STEP));
		this.zoomLabel = mkBtn(viewGroup, "100%", "Reset zoom to 100%", () => this.setZoom(1), "xnote-zoom-btn");
		mkBtn(viewGroup, "+", "Zoom in (Ctrl+=)", () => this.setZoom(this.zoom * ZOOM_STEP));
		mkBtn(viewGroup, ICONS.reload(), "Reload note from disk", () => this.options.onReload(), "xnote-icon-btn");

		// Live status region outside the toolbar
		this.statusEl = document.createElement("div");
		this.statusEl.className = "xnote-sr-only";
		this.statusEl.setAttribute("role", "status");
		this.statusEl.setAttribute("aria-live", "polite");

		// Workspace wrapper (pages + docked Flow Text panel)
		const workspace = document.createElement("div");
		workspace.className = "xnote-workspace";

		this.pagesEl = document.createElement("div");
		this.pagesEl.id = "xnote-pages-region";
		this.pagesEl.className = "xnote-pages tool-hand";

		const loading = document.createElement("div");
		loading.className = "xnote-status";
		loading.textContent = "Loading note...";
		this.pagesEl.appendChild(loading);

		// Flow Text side panel
		const flowPanel = document.createElement("aside");
		flowPanel.className = "xnote-flow-panel";
		flowPanel.setAttribute("aria-label", "Flowing Text Editor");
		flowPanel.hidden = true;
		this.flowPanel = flowPanel;

		const flowHeader = document.createElement("div");
		flowHeader.className = "xnote-flow-header";
		const flowTitleWrap = document.createElement("div");
		flowTitleWrap.className = "xnote-flow-title-wrap";
		flowTitleWrap.appendChild(Object.assign(document.createElement("strong"), { textContent: "Flowing Text" }));
		this.flowStatusBadge = document.createElement("span");
		this.flowStatusBadge.className = "xnote-flow-badge";
		this.flowStatusBadge.textContent = "Synced";
		flowTitleWrap.appendChild(this.flowStatusBadge);
		const flowHeadBtns = document.createElement("div");
		flowHeadBtns.className = "xnote-group";
		this.flowApplyBtn = mkBtn(flowHeadBtns, "Apply", "Apply flowing text (Ctrl+Enter)", () => this.applyFlowDraft(), "xnote-mini-btn xnote-btn-primary");
		this.flowDiscardBtn = mkBtn(flowHeadBtns, "Discard", "Discard unsaved draft", () => this.discardFlowDraft(), "xnote-mini-btn");
		mkBtn(flowHeadBtns, "×", "Close Flowing Text panel", () => this.toggleFlowPanel(false), "xnote-mini-btn");
		flowHeader.append(flowTitleWrap, flowHeadBtns);

		const flowDefaults = document.createElement("div");
		flowDefaults.className = "xnote-flow-defaults";
		this.flowFaceSelect = document.createElement("select");
		this.flowFaceSelect.className = "xnote-select";
		this.flowFaceSelect.setAttribute("aria-label", "Default flow font");
		for (const f of [
			{ id: "sans", name: "Sans" },
			{ id: "serif", name: "Serif" },
			{ id: "mono", name: "Mono" },
			{ id: "hand", name: "Hand" },
		]) {
			const opt = document.createElement("option");
			opt.value = f.id;
			opt.textContent = f.name;
			this.flowFaceSelect.appendChild(opt);
		}
		this.flowSizeInput = document.createElement("input");
		this.flowSizeInput.type = "number";
		this.flowSizeInput.min = "8";
		this.flowSizeInput.max = "36";
		this.flowSizeInput.className = "xnote-flow-num";
		this.flowSizeInput.title = "Default font size (pt)";
		this.flowSizeInput.setAttribute("aria-label", "Default flow font size in pt");
		this.flowMarginInput = document.createElement("input");
		this.flowMarginInput.type = "number";
		this.flowMarginInput.min = "5";
		this.flowMarginInput.max = "40";
		this.flowMarginInput.className = "xnote-flow-num";
		this.flowMarginInput.title = "Margins (mm)";
		this.flowMarginInput.setAttribute("aria-label", "Flow margins in mm");
		const autoWrap = document.createElement("label");
		autoWrap.className = "xnote-pop-check";
		this.flowAutoColorCheck = document.createElement("input");
		this.flowAutoColorCheck.type = "checkbox";
		this.flowAutoColorCheck.checked = true;
		autoWrap.append(this.flowAutoColorCheck, document.createTextNode("Auto"));
		this.flowColorPicker = document.createElement("input");
		this.flowColorPicker.type = "color";
		this.flowColorPicker.className = "xnote-color-input";
		this.flowColorPicker.value = "#1a1726";
		this.flowColorPicker.setAttribute("aria-label", "Default flow text color");

		const scheduleFlowChange = () => this.onFlowDraftChanged();
		this.flowFaceSelect.addEventListener("change", scheduleFlowChange);
		this.flowSizeInput.addEventListener("input", scheduleFlowChange);
		this.flowMarginInput.addEventListener("input", scheduleFlowChange);
		this.flowAutoColorCheck.addEventListener("change", () => {
			this.flowColorPicker.disabled = this.flowAutoColorCheck.checked;
			this.onFlowDraftChanged();
		});
		this.flowColorPicker.addEventListener("input", () => {
			this.flowAutoColorCheck.checked = false;
			this.onFlowDraftChanged();
		});
		flowDefaults.append(
			this.flowFaceSelect,
			this.flowSizeInput,
			Object.assign(document.createElement("span"), { className: "xnote-pop-value", textContent: "pt" }),
			this.flowMarginInput,
			Object.assign(document.createElement("span"), { className: "xnote-pop-value", textContent: "mm" }),
			autoWrap,
			this.flowColorPicker,
		);

		const flowSnippets = document.createElement("div");
		flowSnippets.className = "xnote-flow-snippets";
		const snippets: Array<[string, string, string]> = [
			["H1", "# ", ""],
			["H2", "## ", ""],
			["B", "**", "**"],
			["I", "*", "*"],
			["Code", "`", "`"],
			["Math", "$", "$"],
			["List", "- ", ""],
			["Check", "- [ ] ", ""],
			["Table", "\n| Col 1 | Col 2 |\n| --- | --- |\n| A | B |\n", ""],
			["Break", "\n\\pagebreak\n", ""],
		];
		for (const [label, pre, post] of snippets) {
			mkBtn(flowSnippets, label, `Insert ${label}`, () => this.insertFlowSnippet(pre, post), "xnote-mini-btn");
		}

		this.flowTextarea = document.createElement("textarea");
		this.flowTextarea.className = "xnote-flow-textarea";
		this.flowTextarea.placeholder = "Write flowing note text in Markdown...\n\n# Heading\n- Bullet item\n- [x] Done\n$E = mc^2$";
		this.flowTextarea.setAttribute("aria-label", "Flowing text Markdown editor");
		this.flowTextarea.addEventListener("input", () => this.onFlowDraftChanged());
		this.flowTextarea.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				this.applyFlowDraft();
			}
		});

		flowPanel.append(flowHeader, flowDefaults, flowSnippets, this.flowTextarea);
		workspace.append(this.pagesEl, flowPanel);

		this.eraserCursor = document.createElement("div");
		this.eraserCursor.className = "xnote-eraser-cursor";
		this.eraserCursor.hidden = true;

		container.appendChild(bar);
		container.appendChild(popover);
		container.appendChild(pagePopover);
		container.appendChild(this.fileInput);
		container.appendChild(workspace);
		container.appendChild(this.eraserCursor);
		container.appendChild(this.statusEl);
		this.root.replaceChildren(container);

		this.installFocusgroupFallback();
		this.syncStyleUi();
		this.syncFlowBadge();

		window.addEventListener("resize", () => {
			if (this.fit) this.applyZoom();
		});
		this.resizeObserver = new ResizeObserver(() => {
			if (this.fit) this.applyZoom();
		});
		this.resizeObserver.observe(this.pagesEl);

		this.pagesEl.addEventListener("scroll", () => this.scheduleActivePageUpdate(), { passive: true });
		window.addEventListener("paste", (e: ClipboardEvent) => this.handlePaste(e));

		this.setupGestures();
		this.setupPointerEditing();
		this.setupKeyboard();
	}

	private positionPopoverFallback(trigger: HTMLElement = this.styleTriggerBtn, pop: HTMLElement = this.stylePopover): void {
		const t = trigger.getBoundingClientRect();
		const m = pop.getBoundingClientRect();
		const below = t.bottom + m.height + 6 <= window.innerHeight;
		pop.style.top = `${Math.max(4, below ? t.bottom + 4 : t.top - m.height - 4)}px`;
		pop.style.left = `${Math.max(4, Math.min(t.left, window.innerWidth - m.width - 4))}px`;
	}

	private installFocusgroupFallback(): void {
		if ("focusGroup" in HTMLElement.prototype) return;
		const bar = this.toolbarEl;
		const getItems = () => Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
		const items = getItems();
		items.forEach((b, i) => {
			b.tabIndex = i === 0 ? 0 : -1;
		});
		bar.addEventListener("focusin", (e) => {
			const target = e.target;
			if (!(target instanceof HTMLButtonElement)) return;
			const current = getItems();
			if (current.includes(target)) {
				current.forEach((b) => {
					b.tabIndex = b === target ? 0 : -1;
				});
			}
		});
		bar.addEventListener("keydown", (e) => {
			const target = e.target;
			if (!(target instanceof HTMLButtonElement)) return;
			const current = getItems();
			const idx = current.indexOf(target);
			if (idx < 0) return;
			const rtl = getComputedStyle(bar).direction === "rtl";
			let next = -1;
			if (e.key === "ArrowRight") next = (idx + (rtl ? -1 : 1) + current.length) % current.length;
			else if (e.key === "ArrowLeft") next = (idx + (rtl ? 1 : -1) + current.length) % current.length;
			else if (e.key === "Home") next = 0;
			else if (e.key === "End") next = current.length - 1;
			if (next >= 0) {
				e.preventDefault();
				current[next]?.focus();
			}
		});
	}

	private announce(msg: string): void {
		this.statusEl.textContent = "";
		requestAnimationFrame(() => {
			this.statusEl.textContent = msg;
		});
	}

	private setTool(tool: EditorTool): void {
		if (this.activeTextEdit && tool !== "text") {
			void this.commitTextEdit();
		}
		this.cancelActiveGesture();
		if (tool !== "select" && this.selection) {
			this.clearSelection();
		}
		this.tools.activeTool = tool;
		for (const [id, btn] of this.toolButtons) {
			btn.setAttribute("aria-pressed", String(id === tool));
		}
		this.updateCursorMode();
		this.syncStyleUi();
	}

	private updateCursorMode(): void {
		const effective: EditorTool = this.spacePanning ? "hand" : this.tools.activeTool;
		this.pagesEl.classList.toggle("tool-hand", effective === "hand");
		this.pagesEl.classList.toggle("tool-select", effective === "select");
		this.pagesEl.classList.toggle("tool-draw", effective === "pen" || effective === "highlighter" || effective === "shape");
		this.pagesEl.classList.toggle("tool-eraser", effective === "eraser");
		this.pagesEl.classList.toggle("tool-text", effective === "text");
		if (effective !== "eraser") {
			this.eraserCursor.hidden = true;
		} else if (this.lastPointerPos) {
			this.positionEraserCursor(this.lastPointerPos.clientX, this.lastPointerPos.clientY);
		}
	}

	private activeColorForUi(): Rgba {
		switch (this.tools.activeTool) {
			case "highlighter":
				return this.tools.highlighterColor;
			case "shape":
				return this.tools.shapeColor;
			case "text":
				return this.tools.textColor;
			default:
				return this.tools.penColor;
		}
	}

	private applyActiveColor(color: Rgba): void {
		if (this.tools.activeTool === "select" && this.selection && this.doc) {
			this.recolorSelection(color);
			this.tools.penColor = [...color];
			this.syncStyleUi();
			return;
		}
		switch (this.tools.activeTool) {
			case "highlighter":
				this.tools.highlighterColor = color;
				break;
			case "shape":
				this.tools.shapeColor = color;
				break;
			case "text":
				this.tools.textColor = color;
				break;
			default:
				this.tools.penColor = color;
				if (this.tools.activeTool !== "pen") {
					this.setTool("pen");
					return;
				}
		}
		this.syncStyleUi();
	}

	private recolorSelection(color: Rgba): void {
		if (!this.doc || !this.selection) return;
		const { pageIndex, indices } = this.selection;
		const page = this.doc.manifest.pages[pageIndex];
		if (!page) return;
		const prev: Array<{ index: number; item: Item }> = [];
		const next: Array<{ index: number; item: Item }> = [];
		for (const idx of indices) {
			const orig = page.items[idx];
			if (!orig) continue;
			const updated = recolorItem(orig, color);
			if (!updated) continue;
			prev.push({ index: idx, item: structuredClone(orig) });
			next.push({ index: idx, item: updated });
		}
		if (next.length === 0) return;
		const edit: XNoteEdit = { type: "replaceItems", pageIndex, prev, next, label: "Recolor selection" };
		applyEdit(this.doc.manifest, edit);
		void this.renderSinglePage(pageIndex);
		this.options.onEdit(edit);
		this.announce("Selection recolored");
	}

	private renderPaletteSwatches(): void {
		const palette = this.useDarkPalette ? INK_PALETTE_DARK : INK_PALETTE_LIGHT;
		this.paletteToggleBtn.textContent = this.useDarkPalette ? "Dark set" : "Light set";
		const activeColor = this.activeColorForUi();
		this.paletteGrid.replaceChildren();
		for (const c of palette) {
			const sw = document.createElement("button");
			sw.type = "button";
			sw.className = "xnote-swatch";
			sw.style.backgroundColor = rgbaToCss(c);
			const hex = rgbaToHex(c);
			sw.title = hex;
			sw.setAttribute("aria-label", `Color ${hex}`);
			sw.setAttribute("aria-pressed", String(sameRgb(c, activeColor)));
			sw.addEventListener("click", () => this.applyActiveColor([...c]));
			this.paletteGrid.appendChild(sw);
		}
	}

	private syncStyleUi(): void {
		const t = this.tools.activeTool;
		const isHl = t === "highlighter";
		const isEr = t === "eraser";
		const isSh = t === "shape";
		const isTx = t === "text";
		const isSel = t === "select";
		const showPen = t === "pen" || t === "hand";

		this.tipGroup.hidden = !showPen;
		this.neonRow.hidden = !showPen;
		this.highlighterSection.hidden = !isHl;
		this.eraseModeSection.hidden = !isEr;
		this.shapeSection.hidden = !isSh;
		this.textSection.hidden = !isTx;
		this.colorSection.hidden = isEr;
		this.sizeSection.hidden = isSel;

		for (const [tip, btn] of this.tipButtons) {
			btn.setAttribute("aria-pressed", String(this.tools.penTip === tip));
		}
		this.neonCheckbox.checked = this.tools.penNeon;
		this.hlAlphaInput.value = String(Math.round(this.tools.highlighterAlpha * 100));
		this.hlAlphaLabel.textContent = `${Math.round(this.tools.highlighterAlpha * 100)}%`;
		this.hlInverseCheckbox.checked = this.tools.highlighterInverse;

		for (const [em, btn] of this.eraseModeButtons) {
			btn.setAttribute("aria-pressed", String(this.tools.eraseMode === em));
		}
		for (const [sk, btn] of this.shapeKindButtons) {
			btn.setAttribute("aria-pressed", String(this.tools.shapeKind === sk));
		}
		this.shapeDashedCheckbox.checked = this.tools.shapeDashed;
		this.shapeNeonCheckbox.checked = this.tools.shapeNeon;
		this.shapeFillCheckbox.checked = this.tools.shapeFillEnabled;

		this.textMathButtons.get("text")?.setAttribute("aria-pressed", String(!this.tools.textMath));
		this.textMathButtons.get("math")?.setAttribute("aria-pressed", String(this.tools.textMath));
		this.textFontSelect.value = this.tools.textFontFace;
		this.textBoldBtn.setAttribute("aria-pressed", String(this.tools.textBold));
		this.textItalicBtn.setAttribute("aria-pressed", String(this.tools.textItalic));
		this.textUnderlineBtn.setAttribute("aria-pressed", String(this.tools.textUnderline));
		this.textStrikeBtn.setAttribute("aria-pressed", String(this.tools.textStrike));
		for (const [al, btn] of this.textAlignButtons) {
			btn.setAttribute("aria-pressed", String(this.tools.textAlign === al));
		}

		this.styleSwatchDot.classList.remove("is-eraser");
		if (isEr) {
			this.styleSwatchDot.style.backgroundColor = "transparent";
			this.styleSwatchDot.classList.add("is-eraser");
			this.styleSizeLabel.textContent = `${Math.round(this.tools.eraserRadius)}px`;
			this.sizeLabelTitle.textContent = "Eraser radius";
			this.sizeInput.min = "4";
			this.sizeInput.max = "60";
			this.sizeInput.step = "1";
			this.sizeInput.value = String(this.tools.eraserRadius);
			this.sizeValueLabel.textContent = `${Math.round(this.tools.eraserRadius)}px`;
		} else if (isHl) {
			this.styleSwatchDot.style.backgroundColor = rgbaToCss(this.tools.highlighterColor);
			this.styleSizeLabel.textContent = `${Math.round(this.tools.highlighterWidth)}px`;
			this.sizeLabelTitle.textContent = "Width";
			this.sizeInput.min = "6";
			this.sizeInput.max = "64";
			this.sizeInput.step = "1";
			this.sizeInput.value = String(this.tools.highlighterWidth);
			this.sizeValueLabel.textContent = `${Math.round(this.tools.highlighterWidth)}px`;
			this.colorPicker.value = rgbaToHex(this.tools.highlighterColor);
		} else if (isSh) {
			this.styleSwatchDot.style.backgroundColor = rgbaToCss(this.tools.shapeColor);
			this.styleSizeLabel.textContent = `${this.tools.shapeWidth}px`;
			this.sizeLabelTitle.textContent = "Stroke width";
			this.sizeInput.min = "1";
			this.sizeInput.max = "24";
			this.sizeInput.step = "0.5";
			this.sizeInput.value = String(this.tools.shapeWidth);
			this.sizeValueLabel.textContent = `${this.tools.shapeWidth}px`;
			this.colorPicker.value = rgbaToHex(this.tools.shapeColor);
		} else if (isTx) {
			this.styleSwatchDot.style.backgroundColor = rgbaToCss(this.tools.textColor);
			this.styleSizeLabel.textContent = `${this.tools.textSizePt}pt`;
			this.sizeLabelTitle.textContent = "Font size";
			this.sizeInput.min = "8";
			this.sizeInput.max = "72";
			this.sizeInput.step = "1";
			this.sizeInput.value = String(this.tools.textSizePt);
			this.sizeValueLabel.textContent = `${this.tools.textSizePt}pt`;
			this.colorPicker.value = rgbaToHex(this.tools.textColor);
		} else if (isSel) {
			this.styleSwatchDot.style.backgroundColor = rgbaToCss(this.tools.penColor);
			this.styleSizeLabel.textContent = "Color";
			this.colorPicker.value = rgbaToHex(this.tools.penColor);
		} else {
			this.styleSwatchDot.style.backgroundColor = rgbaToCss(this.tools.penColor);
			this.styleSizeLabel.textContent = `${this.tools.penWidth}px`;
			this.sizeLabelTitle.textContent = "Width";
			this.sizeInput.min = "1";
			this.sizeInput.max = "32";
			this.sizeInput.step = "0.5";
			this.sizeInput.value = String(this.tools.penWidth);
			this.sizeValueLabel.textContent = `${this.tools.penWidth}px`;
			this.colorPicker.value = rgbaToHex(this.tools.penColor);
		}

		this.renderPaletteSwatches();
		this.updateEraserCursorSize();
	}

	private updateEraserCursorSize(): void {
		const d = Math.max(8, this.tools.eraserRadius * 2 * this.zoom);
		this.eraserCursor.style.width = `${d}px`;
		this.eraserCursor.style.height = `${d}px`;
	}

	private positionEraserCursor(clientX: number, clientY: number): void {
		const effective: EditorTool = this.spacePanning ? "hand" : this.tools.activeTool;
		if (effective !== "eraser" || !this.doc) {
			this.eraserCursor.hidden = true;
			return;
		}
		const rect = this.pagesEl.getBoundingClientRect();
		const inside =
			clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
		if (!inside) {
			this.eraserCursor.hidden = true;
			return;
		}
		this.updateEraserCursorSize();
		this.eraserCursor.hidden = false;
		this.eraserCursor.style.left = `${clientX}px`;
		this.eraserCursor.style.top = `${clientY}px`;
	}

	setHistoryState(canUndo: boolean, canRedo: boolean): void {
		this.canUndo = canUndo;
		this.canRedo = canRedo;
		this.undoBtn.setAttribute("aria-disabled", String(!canUndo));
		this.redoBtn.setAttribute("aria-disabled", String(!canRedo));
	}

	private updatePageControls(): void {
		const count = this.doc?.manifest.pages.length ?? 0;
		this.addPageBtn.setAttribute("aria-disabled", String(count === 0));
		this.deletePageBtn.setAttribute("aria-disabled", String(count <= 1));
		this.pageTriggerBtn.setAttribute("aria-disabled", String(count === 0));
		this.dupPageBtn.setAttribute("aria-disabled", String(count === 0));
		this.movePageUpBtn.setAttribute("aria-disabled", String(count <= 1 || this.activePageIndex <= 0));
		this.movePageDownBtn.setAttribute("aria-disabled", String(count <= 1 || this.activePageIndex >= count - 1));
		if (count === 0) {
			this.pageCountEl.textContent = "";
		} else if (count === 1) {
			this.pageCountEl.textContent = "1 page";
		} else {
			this.activePageIndex = Math.min(Math.max(0, this.activePageIndex), count - 1);
			this.pageCountEl.textContent = `Page ${this.activePageIndex + 1} / ${count}`;
		}
	}

	private scheduleActivePageUpdate(): void {
		if (this.scrollRaf !== null) return;
		this.scrollRaf = requestAnimationFrame(() => {
			this.scrollRaf = null;
			if (!this.doc || this.pageRefs.length === 0) return;
			const midY = this.pagesEl.getBoundingClientRect().top + this.pagesEl.clientHeight * 0.35;
			let best = 0;
			let bestDist = Infinity;
			for (let i = 0; i < this.pageRefs.length; i++) {
				const r = this.pageRefs[i].wrap.getBoundingClientRect();
				if (r.top <= midY && r.bottom >= midY) {
					best = i;
					break;
				}
				const d = Math.min(Math.abs(r.top - midY), Math.abs(r.bottom - midY));
				if (d < bestDist) {
					bestDist = d;
					best = i;
				}
			}
			if (best !== this.activePageIndex) {
				this.activePageIndex = best;
				this.updatePageControls();
			}
		});
	}

	// ── Selection Overlay ────────────────────────────────────────────────────

	private clearSelection(): void {
		this.selection = null;
		this.selectionBoxEl?.remove();
		this.selectionBoxEl = null;
	}

	private setSelection(pageIndex: number, indices: Iterable<number>): void {
		const set = new Set<number>();
		const page = this.doc?.manifest.pages[pageIndex];
		if (page) {
			for (const i of indices) {
				if (i >= 0 && i < page.items.length && !page.items[i]?.locked) set.add(i);
			}
		}
		if (set.size === 0) {
			this.clearSelection();
			return;
		}
		this.selection = { pageIndex, indices: set };
		this.renderSelectionOverlay();
	}

	private renderSelectionOverlay(overrideBounds?: Bounds): void {
		this.selectionBoxEl?.remove();
		this.selectionBoxEl = null;
		if (!this.doc || !this.selection || this.selection.indices.size === 0) return;
		const { pageIndex, indices } = this.selection;
		const ref = this.pageRefs[pageIndex];
		const page = this.doc.manifest.pages[pageIndex];
		if (!ref || !page) return;
		const bounds = overrideBounds ?? unionBounds(page.items, indices);
		if (!bounds) return;

		const box = document.createElement("div");
		box.className = "xnote-selection-box";
		box.dataset.pageIndex = String(pageIndex);
		box.style.left = `${bounds.x * this.zoom}px`;
		box.style.top = `${bounds.y * this.zoom}px`;
		box.style.width = `${Math.max(8, bounds.w * this.zoom)}px`;
		box.style.height = `${Math.max(8, bounds.h * this.zoom)}px`;

		for (const dir of ["nw", "ne", "sw", "se", "w", "e"] as HandleDir[]) {
			const h = document.createElement("div");
			h.className = `xnote-handle xnote-handle-${dir}`;
			h.dataset.handle = dir;
			box.appendChild(h);
		}

		// Mini floating action bar
		const bar = document.createElement("div");
		bar.className = "xnote-sel-actions";
		bar.addEventListener("pointerdown", (e) => e.stopPropagation());
		const singleIdx = indices.size === 1 ? Array.from(indices)[0] : -1;
		const singleItem = singleIdx >= 0 ? page.items[singleIdx] : null;
		if (singleItem && singleItem.kind === "text") {
			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "xnote-btn xnote-mini-btn";
			editBtn.textContent = "Edit";
			editBtn.addEventListener("click", () => this.openTextEditor(pageIndex, singleItem.pos, singleIdx, singleItem));
			bar.appendChild(editBtn);
		}
		const dupBtn = document.createElement("button");
		dupBtn.type = "button";
		dupBtn.className = "xnote-btn xnote-mini-btn";
		dupBtn.textContent = "Duplicate";
		dupBtn.addEventListener("click", () => this.duplicateSelection());
		const delBtn = document.createElement("button");
		delBtn.type = "button";
		delBtn.className = "xnote-btn xnote-mini-btn";
		delBtn.textContent = "Delete";
		delBtn.addEventListener("click", () => this.deleteSelection());
		bar.append(dupBtn, delBtn);
		box.appendChild(bar);

		ref.wrap.appendChild(box);
		this.selectionBoxEl = box;
	}

	private updateSelectionBoxBounds(b: Bounds): void {
		if (!this.selectionBoxEl) return;
		this.selectionBoxEl.style.left = `${b.x * this.zoom}px`;
		this.selectionBoxEl.style.top = `${b.y * this.zoom}px`;
		this.selectionBoxEl.style.width = `${Math.max(8, b.w * this.zoom)}px`;
		this.selectionBoxEl.style.height = `${Math.max(8, b.h * this.zoom)}px`;
	}

	private deleteSelection(): void {
		if (!this.doc || !this.selection || this.selection.indices.size === 0) return;
		const { pageIndex, indices } = this.selection;
		const page = this.doc.manifest.pages[pageIndex];
		if (!page) return;
		const removed = Array.from(indices)
			.sort((a, b) => a - b)
			.map((index) => ({ index, item: structuredClone(page.items[index]) }))
			.filter((r) => r.item !== undefined);
		if (removed.length === 0) return;
		this.clearSelection();
		const edit: XNoteEdit = { type: "removeItems", pageIndex, removed };
		applyEdit(this.doc.manifest, edit);
		void this.renderSinglePage(pageIndex);
		this.options.onEdit(edit);
		this.announce(`Deleted ${removed.length} item${removed.length === 1 ? "" : "s"}`);
	}

	private duplicateSelection(): void {
		if (!this.doc || !this.selection || this.selection.indices.size === 0) return;
		const { pageIndex, indices } = this.selection;
		const page = this.doc.manifest.pages[pageIndex];
		if (!page) return;
		const startIdx = page.items.length;
		const items: Array<{ index: number; item: Item }> = [];
		const newIndices: number[] = [];
		let k = 0;
		for (const idx of Array.from(indices).sort((a, b) => a - b)) {
			const orig = page.items[idx];
			if (!orig) continue;
			const copy = translateItem(orig, 20, 20);
			delete copy.id;
			items.push({ index: startIdx + k, item: copy });
			newIndices.push(startIdx + k);
			k++;
		}
		if (items.length === 0) return;
		const edit: XNoteEdit = { type: "addItems", pageIndex, items, label: "Duplicate items" };
		applyEdit(this.doc.manifest, edit);
		void this.renderSinglePage(pageIndex);
		this.setSelection(pageIndex, newIndices);
		this.options.onEdit(edit);
		this.announce(`Duplicated ${items.length} item${items.length === 1 ? "" : "s"}`);
	}

	private nudgeSelection(dx: number, dy: number): void {
		if (!this.doc || !this.selection || this.selection.indices.size === 0) return;
		const { pageIndex, indices } = this.selection;
		const page = this.doc.manifest.pages[pageIndex];
		if (!page) return;
		const prev: Array<{ index: number; item: Item }> = [];
		const next: Array<{ index: number; item: Item }> = [];
		for (const idx of indices) {
			const orig = page.items[idx];
			if (!orig) continue;
			prev.push({ index: idx, item: structuredClone(orig) });
			next.push({ index: idx, item: translateItem(orig, dx, dy) });
		}
		if (next.length === 0) return;
		const edit: XNoteEdit = { type: "replaceItems", pageIndex, prev, next, label: "Move items" };
		applyEdit(this.doc.manifest, edit);
		void this.renderSinglePage(pageIndex);
		this.renderSelectionOverlay();
		this.options.onEdit(edit);
	}

	// ── Text & LaTeX Inline Editor ───────────────────────────────────────────

	private openTextEditor(
		pageIndex: number,
		pos: [number, number],
		itemIndex: number | null,
		existing: TextItem | null,
	): void {
		if (!this.doc) return;
		if (this.activeTextEdit) void this.commitTextEdit();
		this.clearSelection();

		const ref = this.pageRefs[pageIndex];
		const page = this.doc.manifest.pages[pageIndex];
		if (!ref || !page) return;

		const fontFace = (existing?.font_face as FontFaceOption | undefined) ?? this.tools.textFontFace;
		const sizePt = existing?.point_size ?? this.tools.textSizePt;
		const width = existing?.width ?? 260;
		const rgba: Rgba = existing?.rgba ? [...existing.rgba] : [...this.tools.textColor];
		const isMath = existing?.math ?? this.tools.textMath;

		const wrapEl = document.createElement("div");
		wrapEl.className = "xnote-text-editor";
		wrapEl.style.left = `${Math.max(4, Math.min(pos[0], page.width - 120)) * this.zoom}px`;
		wrapEl.style.top = `${Math.max(4, Math.min(pos[1], page.height - 60)) * this.zoom}px`;
		wrapEl.style.width = `${Math.max(180, width * this.zoom)}px`;
		wrapEl.addEventListener("pointerdown", (e) => e.stopPropagation());
		wrapEl.addEventListener("keydown", (e) => e.stopPropagation());

		const miniBar = document.createElement("div");
		miniBar.className = "xnote-text-minibar";

		const mathToggle = document.createElement("button");
		mathToggle.type = "button";
		mathToggle.className = "xnote-btn xnote-mini-btn";
		mathToggle.textContent = "LaTeX";
		mathToggle.setAttribute("aria-pressed", String(isMath));

		const bBtn = document.createElement("button");
		bBtn.type = "button";
		bBtn.className = "xnote-btn xnote-mini-btn";
		bBtn.textContent = "B";
		const iBtn = document.createElement("button");
		iBtn.type = "button";
		iBtn.className = "xnote-btn xnote-mini-btn";
		iBtn.textContent = "I";
		const uBtn = document.createElement("button");
		uBtn.type = "button";
		uBtn.className = "xnote-btn xnote-mini-btn";
		uBtn.textContent = "U";
		const sBtn = document.createElement("button");
		sBtn.type = "button";
		sBtn.className = "xnote-btn xnote-mini-btn";
		sBtn.textContent = "S";

		const szDec = document.createElement("button");
		szDec.type = "button";
		szDec.className = "xnote-btn xnote-mini-btn";
		szDec.textContent = "−";
		const szLbl = document.createElement("span");
		szLbl.className = "xnote-pop-value";
		const szInc = document.createElement("button");
		szInc.type = "button";
		szInc.className = "xnote-btn xnote-mini-btn";
		szInc.textContent = "+";

		const doneBtn = document.createElement("button");
		doneBtn.type = "button";
		doneBtn.className = "xnote-btn xnote-mini-btn xnote-btn-primary";
		doneBtn.textContent = "Done";
		const cancelBtn = document.createElement("button");
		cancelBtn.type = "button";
		cancelBtn.className = "xnote-btn xnote-mini-btn";
		cancelBtn.textContent = "Cancel";

		miniBar.append(mathToggle, bBtn, iBtn, uBtn, sBtn, szDec, szLbl, szInc, cancelBtn, doneBtn);

		const textarea = document.createElement("textarea");
		textarea.className = "xnote-text-input";
		textarea.value = existing?.text ?? "";
		textarea.placeholder = isMath ? "Enter LaTeX (e.g. \\int_0^1 x^2\\,dx)" : "Type note text...";
		textarea.rows = Math.max(2, (existing?.text.split("\n").length ?? 1));

		const previewEl = document.createElement("div");
		previewEl.className = "xnote-latex-preview";
		previewEl.hidden = !isMath;

		wrapEl.append(miniBar, textarea, previewEl);
		ref.wrap.appendChild(wrapEl);

		const state: ActiveTextEdit = {
			pageIndex,
			itemIndex,
			origItem: existing ? structuredClone(existing) : null,
			pos: [pos[0], pos[1]],
			width,
			rgba,
			sizePt,
			fontFace,
			bold: existing?.bold ?? this.tools.textBold,
			italic: existing?.italic ?? this.tools.textItalic,
			underline: existing?.underline ?? this.tools.textUnderline,
			strike: existing?.strike ?? this.tools.textStrike,
			align: existing?.align ?? this.tools.textAlign,
			math: isMath,
			wrapEl,
			textarea,
			previewEl,
		};
		this.activeTextEdit = state;

		const syncOverlay = () => {
			mathToggle.setAttribute("aria-pressed", String(state.math));
			bBtn.setAttribute("aria-pressed", String(state.bold));
			iBtn.setAttribute("aria-pressed", String(state.italic));
			uBtn.setAttribute("aria-pressed", String(state.underline));
			sBtn.setAttribute("aria-pressed", String(state.strike));
			szLbl.textContent = `${state.sizePt}pt`;
			textarea.style.fontWeight = state.bold ? "700" : "400";
			textarea.style.fontStyle = state.italic ? "italic" : "normal";
			textarea.style.textAlign = state.align;
			textarea.placeholder = state.math ? "Enter LaTeX (e.g. \\frac{a}{b})" : "Type note text...";
			previewEl.hidden = !state.math;
			if (state.math) {
				previewEl.replaceChildren();
				if (textarea.value.trim()) {
					katex.render(textarea.value, previewEl, {
						displayMode: true,
						throwOnError: false,
						output: "html",
					});
				} else {
					previewEl.textContent = "LaTeX preview";
				}
			}
			textarea.style.height = "auto";
			textarea.style.height = `${Math.max(44, textarea.scrollHeight)}px`;
		};

		mathToggle.addEventListener("click", () => {
			state.math = !state.math;
			syncOverlay();
		});
		bBtn.addEventListener("click", () => {
			state.bold = !state.bold;
			syncOverlay();
		});
		iBtn.addEventListener("click", () => {
			state.italic = !state.italic;
			syncOverlay();
		});
		uBtn.addEventListener("click", () => {
			state.underline = !state.underline;
			syncOverlay();
		});
		sBtn.addEventListener("click", () => {
			state.strike = !state.strike;
			syncOverlay();
		});
		szDec.addEventListener("click", () => {
			state.sizePt = Math.max(8, state.sizePt - 2);
			syncOverlay();
		});
		szInc.addEventListener("click", () => {
			state.sizePt = Math.min(72, state.sizePt + 2);
			syncOverlay();
		});
		doneBtn.addEventListener("click", () => void this.commitTextEdit());
		cancelBtn.addEventListener("click", () => this.cancelTextEdit());
		textarea.addEventListener("input", syncOverlay);
		textarea.addEventListener("keydown", (e) => {
			if (e.key === "Escape") {
				e.preventDefault();
				this.cancelTextEdit();
			} else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				void this.commitTextEdit();
			}
		});
		wrapEl.addEventListener("focusout", (e) => {
			const nextTarget = e.relatedTarget as Node | null;
			if (nextTarget && wrapEl.contains(nextTarget)) return;
			// Delay slightly so button clicks inside miniBar settle cleanly.
			setTimeout(() => {
				if (this.activeTextEdit === state && !wrapEl.contains(document.activeElement)) {
					void this.commitTextEdit();
				}
			}, 120);
		});

		if (itemIndex !== null) {
			void this.renderSinglePage(pageIndex, new Set([itemIndex]));
		}
		syncOverlay();
		requestAnimationFrame(() => textarea.focus());
	}

	private cancelTextEdit(): void {
		const st = this.activeTextEdit;
		if (!st) return;
		this.activeTextEdit = null;
		st.wrapEl.remove();
		if (st.itemIndex !== null) {
			void this.renderSinglePage(st.pageIndex);
		}
	}

	private async commitTextEdit(): Promise<void> {
		const st = this.activeTextEdit;
		if (!st || !this.doc) return;
		this.activeTextEdit = null;
		const text = st.textarea.value;
		st.wrapEl.remove();

		const page = this.doc.manifest.pages[st.pageIndex];
		if (!page) return;

		if (st.itemIndex === null || !st.origItem) {
			if (!text.trim()) return;
			const item = createTextItem(
				{
					...this.tools,
					textColor: st.rgba,
					textSizePt: st.sizePt,
					textFontFace: st.fontFace,
					textBold: st.bold,
					textItalic: st.italic,
					textUnderline: st.underline,
					textStrike: st.strike,
					textAlign: st.align,
					textMath: st.math,
				},
				st.pos,
				text,
				st.width,
			);
			const edit: XNoteEdit = {
				type: "addItems",
				pageIndex: st.pageIndex,
				items: [{ index: page.items.length, item }],
				label: item.math ? "Add LaTeX formula" : "Add text box",
			};
			applyEdit(this.doc.manifest, edit);
			if (item.math && item.text.trim()) {
				try {
					await this.math.prepare([{ latex: item.text, display: true }], document);
				} catch {
					// KaTeX falls back cleanly to raw text on page render.
				}
			}
			await this.renderSinglePage(st.pageIndex);
			this.options.onEdit(edit);
			this.announce(item.math ? "LaTeX formula added" : "Text box added");
			return;
		}

		// Updating an existing text box: preserve unknown keys; delete stale `flow` only if text changed.
		if (!text.trim()) {
			const edit: XNoteEdit = {
				type: "removeItems",
				pageIndex: st.pageIndex,
				removed: [{ index: st.itemIndex, item: st.origItem }],
			};
			applyEdit(this.doc.manifest, edit);
			await this.renderSinglePage(st.pageIndex);
			this.options.onEdit(edit);
			this.announce("Text box deleted");
			return;
		}

		const updated: TextItem = structuredClone(st.origItem);
		const textChanged = updated.text !== text;
		updated.text = text;
		if (textChanged && "flow" in updated) {
			delete updated.flow;
		}
		updated.point_size = st.sizePt;
		updated.rgba = [...st.rgba];
		updated.font_face = st.fontFace;
		if (st.bold) updated.bold = true;
		else delete updated.bold;
		if (st.italic) updated.italic = true;
		else delete updated.italic;
		if (st.underline) updated.underline = true;
		else delete updated.underline;
		if (st.strike) updated.strike = true;
		else delete updated.strike;
		if (st.align !== "left") updated.align = st.align;
		else delete updated.align;
		if (st.math) updated.math = true;
		else delete updated.math;

		const edit: XNoteEdit = {
			type: "replaceItems",
			pageIndex: st.pageIndex,
			prev: [{ index: st.itemIndex, item: st.origItem }],
			next: [{ index: st.itemIndex, item: updated }],
			label: updated.math ? "Edit LaTeX formula" : "Edit text box",
		};
		applyEdit(this.doc.manifest, edit);
		if (updated.math && updated.text.trim()) {
			try {
				await this.math.prepare([{ latex: updated.text, display: true }], document);
			} catch {
				// ignore
			}
		}
		await this.renderSinglePage(st.pageIndex);
		this.options.onEdit(edit);
		this.announce("Text box updated");
	}

	// ── Image Insert & Paste ─────────────────────────────────────────────────

	private handlePaste(e: ClipboardEvent): void {
		if (!this.doc || isEditableTarget(e.target)) return;
		const items = e.clipboardData?.items;
		if (!items) return;
		for (const item of Array.from(items)) {
			if (item.type.startsWith("image/")) {
				const blob = item.getAsFile();
				if (blob) {
					e.preventDefault();
					void this.insertImageBlob(blob);
					return;
				}
			}
		}
	}

	private async insertImageBlob(blob: Blob): Promise<void> {
		if (!this.doc) return;
		const pageIndex = Math.min(Math.max(0, this.activePageIndex), this.doc.manifest.pages.length - 1);
		const page = this.doc.manifest.pages[pageIndex];
		const ref = this.pageRefs[pageIndex];
		if (!page || !ref) return;

		const bytes = new Uint8Array(await blob.arrayBuffer());
		const mime = blob.type || "image/png";
		const ext = imageExtFromMime(mime);
		const assetName = nextImageAssetName(this.doc.manifest, this.assetUrls.keys(), ext);

		const tempUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
		let natW = 400;
		let natH = 300;
		try {
			const img = await new Promise<HTMLImageElement>((resolve, reject) => {
				const el = new Image();
				el.onload = () => resolve(el);
				el.onerror = () => reject(new Error("Could not decode image."));
				el.src = tempUrl;
			});
			natW = Math.max(1, img.naturalWidth);
			natH = Math.max(1, img.naturalHeight);
		} catch (e) {
			URL.revokeObjectURL(tempUrl);
			this.options.onNotify("error", `xnotes: ${(e as Error).message}`);
			return;
		}

		// Size up to 50% of page width preserving aspect ratio, placed near visible center of active page.
		const maxW = page.width * 0.5;
		const maxH = page.height * 0.6;
		const scale = Math.min(1, maxW / natW, maxH / natH);
		const w = Math.round(natW * scale);
		const h = Math.round(natH * scale);

		const viewRect = this.pagesEl.getBoundingClientRect();
		const canvasRect = ref.canvas.getBoundingClientRect();
		const centerClientY = Math.max(canvasRect.top + 40, Math.min(canvasRect.bottom - 40, viewRect.top + viewRect.height / 2));
		const [, cy] = this.pointerToPage(ref.canvas, canvasRect.left + canvasRect.width / 2, centerClientY);
		const x = Math.round(Math.max(0, Math.min(page.width - w, (page.width - w) / 2)));
		const y = Math.round(Math.max(0, Math.min(page.height - h, cy - h / 2)));

		this.assetUrls.set(assetName, tempUrl);
		const imageItem: ImageItem = {
			kind: "image",
			asset: assetName,
			rect: [x, y, w, h],
			src_w: natW,
			src_h: natH,
			angle: 0,
		};
		const newIndex = page.items.length;
		const edit: XNoteEdit = {
			type: "addItems",
			pageIndex,
			items: [{ index: newIndex, item: imageItem }],
			addedAssets: { [assetName]: bytesToBase64(bytes) },
			label: "Insert image",
		};
		applyEdit(this.doc.manifest, edit);
		await this.renderSinglePage(pageIndex);
		this.setTool("select");
		this.setSelection(pageIndex, [newIndex]);
		this.options.onEdit(edit);
		this.announce("Image inserted");
	}

	// ── Gestures & Pointer Editing ───────────────────────────────────────────

	private setupGestures(): void {
		this.pagesEl.addEventListener(
			"wheel",
			(e: WheelEvent) => {
				if (!e.ctrlKey && !e.metaKey) return;
				e.preventDefault();
				this.zoomAt(this.zoom * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
			},
			{ passive: false },
		);

		let startDist = 0;
		let startZoom = 1;
		const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
		const mid = (t: TouchList): [number, number] => [
			(t[0].clientX + t[1].clientX) / 2,
			(t[0].clientY + t[1].clientY) / 2,
		];

		this.pagesEl.addEventListener("touchstart", (e: TouchEvent) => {
			if (e.touches.length >= 2) {
				this.cancelActiveGesture();
				startDist = dist(e.touches);
				startZoom = this.zoom;
			}
		});
		this.pagesEl.addEventListener(
			"touchmove",
			(e: TouchEvent) => {
				if (e.touches.length !== 2 || startDist === 0) return;
				e.preventDefault();
				const [mx, my] = mid(e.touches);
				this.zoomAt((startZoom * dist(e.touches)) / startDist, mx, my);
			},
			{ passive: false },
		);
		this.pagesEl.addEventListener("touchend", (e: TouchEvent) => {
			if (e.touches.length < 2) startDist = 0;
		});
	}

	private pointerToPage(canvas: HTMLCanvasElement, clientX: number, clientY: number): [number, number] {
		const rect = canvas.getBoundingClientRect();
		const baseW = Number(canvas.dataset.baseWidth) || canvas.width;
		const baseH = Number(canvas.dataset.baseHeight) || canvas.height;
		const x = rect.width > 0 ? ((clientX - rect.left) / rect.width) * baseW : 0;
		const y = rect.height > 0 ? ((clientY - rect.top) / rect.height) * baseH : 0;
		return [Math.min(Math.max(0, x), baseW), Math.min(Math.max(0, y), baseH)];
	}

	private setupPointerEditing(): void {
		this.pagesEl.addEventListener("dblclick", (e: MouseEvent) => {
			if (!this.doc) return;
			if (this.tools.activeTool !== "select" && this.tools.activeTool !== "text") return;
			const target = e.target as HTMLElement | null;
			const pageWrap = target?.closest<HTMLElement>(".xnote-page");
			if (!pageWrap) return;
			const pageIndex = Number(pageWrap.dataset.pageIndex);
			const ref = this.pageRefs[pageIndex];
			const page = this.doc.manifest.pages[pageIndex];
			if (!ref || !page) return;
			const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);
			const idx = findTopmostItemAt(page.items, x, y, 8);
			const hit = idx >= 0 ? page.items[idx] : null;
			if (hit && hit.kind === "text" && !hit.locked) {
				e.preventDefault();
				this.openTextEditor(pageIndex, hit.pos, idx, hit);
			}
		});

		this.pagesEl.addEventListener("pointerdown", (e: PointerEvent) => {
			if (!this.doc) return;
			this.lastPointerPos = { clientX: e.clientX, clientY: e.clientY };

			const isTailEraser = e.pointerType === "pen" && (e.button === 5 || (e.buttons & 32) !== 0);
			if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;

			const isPanMode = this.spacePanning || e.button === 1 || (this.tools.activeTool === "hand" && !isTailEraser);
			if (isPanMode) {
				if (e.pointerType === "touch" && !this.spacePanning) return;
				this.cancelActiveGesture();
				this.activeGesture = {
					mode: "pan",
					pointerId: e.pointerId,
					startX: e.clientX,
					startY: e.clientY,
					startScrollLeft: this.pagesEl.scrollLeft,
					startScrollTop: this.pagesEl.scrollTop,
				};
				this.pagesEl.classList.add("is-panning");
				this.pagesEl.setPointerCapture?.(e.pointerId);
				e.preventDefault();
				return;
			}

			const target = e.target as HTMLElement | null;

			// Handle resize handle drag on active selection box
			const handleEl = target?.closest<HTMLElement>(".xnote-handle");
			if (handleEl && this.selection && this.tools.activeTool === "select") {
				const dir = handleEl.dataset.handle as HandleDir;
				const { pageIndex, indices } = this.selection;
				const ref = this.pageRefs[pageIndex];
				const page = this.doc.manifest.pages[pageIndex];
				const origBounds = page ? unionBounds(page.items, indices) : null;
				if (ref && page && origBounds) {
					const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);
					const origItems = Array.from(indices)
						.map((index) => ({ index, item: structuredClone(page.items[index]) }))
						.filter((it) => it.item !== undefined);
					this.pagesEl.setPointerCapture?.(e.pointerId);
					e.preventDefault();
					this.activeGesture = {
						mode: "resize",
						pointerId: e.pointerId,
						pageIndex,
						handle: dir,
						startX: x,
						startY: y,
						origBounds,
						curBounds: { ...origBounds },
						origItems,
						lastItems: origItems,
						rafId: null,
					};
					void this.renderSinglePage(pageIndex, indices);
					this.scheduleTransformRender(this.activeGesture);
					return;
				}
			}

			// Handle drag inside selection box to move
			if (target?.closest(".xnote-selection-box") && this.selection && this.tools.activeTool === "select") {
				const { pageIndex, indices } = this.selection;
				const ref = this.pageRefs[pageIndex];
				const page = this.doc.manifest.pages[pageIndex];
				const origBounds = page ? unionBounds(page.items, indices) : null;
				if (ref && page && origBounds) {
					const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);
					const origItems = Array.from(indices)
						.map((index) => ({ index, item: structuredClone(page.items[index]) }))
						.filter((it) => it.item !== undefined);
					this.pagesEl.setPointerCapture?.(e.pointerId);
					e.preventDefault();
					this.activeGesture = {
						mode: "move",
						pointerId: e.pointerId,
						pageIndex,
						startX: x,
						startY: y,
						origBounds,
						curBounds: { ...origBounds },
						origItems,
						lastItems: origItems,
						rafId: null,
					};
					void this.renderSinglePage(pageIndex, indices);
					this.scheduleTransformRender(this.activeGesture);
					return;
				}
			}

			const pageWrap = target?.closest<HTMLElement>(".xnote-page");
			if (!pageWrap) {
				if (this.tools.activeTool === "select") this.clearSelection();
				return;
			}
			const pageIndex = Number(pageWrap.dataset.pageIndex);
			const ref = this.pageRefs[pageIndex];
			const page = this.doc.manifest.pages[pageIndex];
			if (!ref || !page) return;

			this.activePageIndex = pageIndex;
			this.updatePageControls();

			const effectiveTool: EditorTool = isTailEraser ? "eraser" : this.tools.activeTool;
			this.cancelActiveGesture();
			const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);

			if (effectiveTool === "text") {
				e.preventDefault();
				const hitIdx = findTopmostItemAt(page.items, x, y, 8);
				const hitItem = hitIdx >= 0 ? page.items[hitIdx] : null;
				if (hitItem && hitItem.kind === "text" && !hitItem.locked) {
					this.openTextEditor(pageIndex, hitItem.pos, hitIdx, hitItem);
				} else {
					this.openTextEditor(pageIndex, [x, y], null, null);
				}
				return;
			}

			if (effectiveTool === "select") {
				e.preventDefault();
				const hitIdx = findTopmostItemAt(page.items, x, y, 8);
				if (hitIdx >= 0) {
					if (e.shiftKey && this.selection && this.selection.pageIndex === pageIndex) {
						const nextSet = new Set(this.selection.indices);
						if (nextSet.has(hitIdx)) nextSet.delete(hitIdx);
						else nextSet.add(hitIdx);
						this.setSelection(pageIndex, nextSet);
					} else if (!this.selection || this.selection.pageIndex !== pageIndex || !this.selection.indices.has(hitIdx)) {
						this.setSelection(pageIndex, [hitIdx]);
					}
					if (this.selection && this.selection.indices.has(hitIdx)) {
						const origBounds = unionBounds(page.items, this.selection.indices);
						if (origBounds) {
							const origItems = Array.from(this.selection.indices)
								.map((index) => ({ index, item: structuredClone(page.items[index]) }))
								.filter((it) => it.item !== undefined);
							this.pagesEl.setPointerCapture?.(e.pointerId);
							this.activeGesture = {
								mode: "move",
								pointerId: e.pointerId,
								pageIndex,
								startX: x,
								startY: y,
								origBounds,
								curBounds: { ...origBounds },
								origItems,
								lastItems: origItems,
								rafId: null,
							};
							void this.renderSinglePage(pageIndex, this.selection.indices);
							this.scheduleTransformRender(this.activeGesture);
						}
					}
					return;
				}
				// Start marquee selection
				if (!e.shiftKey) this.clearSelection();
				const mq = document.createElement("div");
				mq.className = "xnote-marquee";
				ref.wrap.appendChild(mq);
				this.pagesEl.setPointerCapture?.(e.pointerId);
				this.activeGesture = {
					mode: "marquee",
					pointerId: e.pointerId,
					pageIndex,
					startX: x,
					startY: y,
					curX: x,
					curY: y,
					additive: e.shiftKey,
					el: mq,
				};
				return;
			}

			this.pagesEl.setPointerCapture?.(e.pointerId);
			e.preventDefault();

			if (effectiveTool === "eraser") {
				this.positionEraserCursor(e.clientX, e.clientY);
				if (this.tools.eraseMode === "area") {
					const gesture: ActiveAreaEraseGesture = {
						mode: "areaErase",
						pointerId: e.pointerId,
						pageIndex,
						prevItems: structuredClone(page.items),
						workingItems: structuredClone(page.items),
						dirty: false,
						tempFromTail: isTailEraser,
						renderRaf: null,
					};
					this.activeGesture = gesture;
					this.areaEraseAt(gesture, x, y);
				} else {
					const gesture: ActiveEraseGesture = {
						mode: "erase",
						pointerId: e.pointerId,
						pageIndex,
						erased: new Set(),
						tempFromTail: isTailEraser,
					};
					this.activeGesture = gesture;
					this.sweepEraseAt(gesture, page.items, x, y);
				}
				return;
			}

			if (effectiveTool === "shape") {
				ref.wetCanvas.width = ref.canvas.width;
				ref.wetCanvas.height = ref.canvas.height;
				ref.wetCanvas.style.mixBlendMode = "";
				const gesture: ActiveShapeGesture = {
					mode: "shape",
					pointerId: e.pointerId,
					pageIndex,
					startX: x,
					startY: y,
					curX: x,
					curY: y,
					shift: e.shiftKey,
					rafId: null,
				};
				this.activeGesture = gesture;
				this.scheduleShapeRender(gesture);
				return;
			}

			if (effectiveTool === "pen" || effectiveTool === "highlighter") {
				const p = e.pointerType === "pen" && e.pressure > 0 ? e.pressure : 1.0;
				const strokeTemplate = createStrokeItem(this.tools, [], {
					zoom: this.zoom,
					isStylus: e.pointerType === "pen",
					roundSamples: false,
				});
				ref.wetCanvas.width = ref.canvas.width;
				ref.wetCanvas.height = ref.canvas.height;
				ref.wetCanvas.style.mixBlendMode =
					strokeTemplate.tool === "highlighter"
						? strokeTemplate.config.highlighter_inverse
							? "screen"
							: "multiply"
						: "";
				const gesture: ActiveStrokeGesture = {
					mode: "draw",
					pointerId: e.pointerId,
					pointerType: e.pointerType,
					pageIndex,
					samples: [[x, y, p]],
					lastX: x,
					lastY: y,
					rafId: null,
					strokeTemplate,
				};
				this.activeGesture = gesture;
				this.scheduleWetRender(gesture);
			}
		});

		this.pagesEl.addEventListener("pointermove", (e: PointerEvent) => {
			this.lastPointerPos = { clientX: e.clientX, clientY: e.clientY };
			const g = this.activeGesture;

			if (!g) {
				this.positionEraserCursor(e.clientX, e.clientY);
				return;
			}
			if (g.pointerId !== e.pointerId) return;

			if (g.mode === "pan") {
				this.pagesEl.scrollLeft = g.startScrollLeft - (e.clientX - g.startX);
				this.pagesEl.scrollTop = g.startScrollTop - (e.clientY - g.startY);
				return;
			}

			const ref = this.pageRefs[g.pageIndex];
			const page = this.doc?.manifest.pages[g.pageIndex];
			if (!ref || !page) return;

			const events = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [e];
			const batch = events.length > 0 ? events : [e];

			if (g.mode === "erase") {
				this.positionEraserCursor(e.clientX, e.clientY);
				for (const ev of batch) {
					const [x, y] = this.pointerToPage(ref.canvas, ev.clientX, ev.clientY);
					this.sweepEraseAt(g, page.items, x, y);
				}
				return;
			}

			if (g.mode === "areaErase") {
				this.positionEraserCursor(e.clientX, e.clientY);
				for (const ev of batch) {
					const [x, y] = this.pointerToPage(ref.canvas, ev.clientX, ev.clientY);
					this.areaEraseAt(g, x, y);
				}
				return;
			}

			if (g.mode === "shape") {
				const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);
				g.curX = x;
				g.curY = y;
				g.shift = e.shiftKey;
				this.scheduleShapeRender(g);
				return;
			}

			if (g.mode === "marquee") {
				const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);
				g.curX = x;
				g.curY = y;
				const left = Math.min(g.startX, g.curX);
				const top = Math.min(g.startY, g.curY);
				const w = Math.abs(g.curX - g.startX);
				const h = Math.abs(g.curY - g.startY);
				g.el.style.left = `${left * this.zoom}px`;
				g.el.style.top = `${top * this.zoom}px`;
				g.el.style.width = `${w * this.zoom}px`;
				g.el.style.height = `${h * this.zoom}px`;
				return;
			}

			if (g.mode === "move" || g.mode === "resize") {
				const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);
				const dx = x - g.startX;
				const dy = y - g.startY;
				if (g.mode === "move") {
					g.curBounds = {
						x: g.origBounds.x + dx,
						y: g.origBounds.y + dy,
						w: g.origBounds.w,
						h: g.origBounds.h,
					};
					g.lastItems = g.origItems.map(({ index, item }) => ({ index, item: translateItem(item, dx, dy) }));
				} else {
					const b = g.origBounds;
					let nx = b.x;
					let ny = b.y;
					let nw = b.w;
					let nh = b.h;
					const dir = g.handle ?? "se";
					if (dir.includes("e")) nw = b.w + dx;
					if (dir.includes("w")) {
						nx = b.x + dx;
						nw = b.w - dx;
					}
					if (dir.includes("s")) nh = b.h + dy;
					if (dir.includes("n")) {
						ny = b.y + dy;
						nh = b.h - dy;
					}
					if (e.shiftKey && dir.length === 2 && b.h > 0) {
						const aspect = b.w / b.h;
						if (Math.abs(nw) / Math.max(1, b.w) >= Math.abs(nh) / Math.max(1, b.h)) {
							const targetH = Math.abs(nw) / aspect;
							if (dir.includes("n")) ny = b.y + b.h - targetH;
							nh = targetH;
						} else {
							const targetW = Math.abs(nh) * aspect;
							if (dir.includes("w")) nx = b.x + b.w - targetW;
							nw = targetW;
						}
					}
					if (nw < 8) {
						if (dir.includes("w")) nx = b.x + b.w - 8;
						nw = 8;
					}
					if (nh < 8) {
						if (dir.includes("n")) ny = b.y + b.h - 8;
						nh = 8;
					}
					g.curBounds = { x: nx, y: ny, w: nw, h: nh };
					g.lastItems = g.origItems.map(({ index, item }) => ({
						index,
						item: scaleItem(item, g.origBounds, g.curBounds),
					}));
				}
				this.updateSelectionBoxBounds(g.curBounds);
				this.scheduleTransformRender(g);
				return;
			}

			if (g.mode === "draw") {
				for (const ev of batch) {
					const [x, y] = this.pointerToPage(ref.canvas, ev.clientX, ev.clientY);
					if (Math.hypot(x - g.lastX, y - g.lastY) < MIN_SAMPLE_DIST_PX) continue;
					const p = ev.pointerType === "pen" && ev.pressure > 0 ? ev.pressure : 1.0;
					g.samples.push([x, y, p]);
					g.lastX = x;
					g.lastY = y;
				}
				this.scheduleWetRender(g);
			}
		});

		const finishPointer = (e: PointerEvent, cancelled: boolean) => {
			const g = this.activeGesture;
			if (!g || g.pointerId !== e.pointerId) return;
			this.activeGesture = null;
			if (this.pagesEl.hasPointerCapture?.(e.pointerId)) {
				this.pagesEl.releasePointerCapture(e.pointerId);
			}

			if (g.mode === "pan") {
				this.pagesEl.classList.remove("is-panning");
				return;
			}

			if (g.mode === "erase") {
				if (g.tempFromTail && this.tools.activeTool !== "eraser") this.eraserCursor.hidden = true;
				const page = this.doc?.manifest.pages[g.pageIndex];
				if (!cancelled && page && g.erased.size > 0) {
					const indices = Array.from(g.erased).sort((a, b) => a - b);
					const removed = indices
						.map((index) => ({ index, item: structuredClone(page.items[index]) }))
						.filter((r) => r.item !== undefined);
					if (removed.length > 0 && this.doc) {
						const edit: XNoteEdit = { type: "removeItems", pageIndex: g.pageIndex, removed };
						applyEdit(this.doc.manifest, edit);
						void this.renderSinglePage(g.pageIndex);
						this.options.onEdit(edit);
						this.announce(`Erased ${removed.length} stroke${removed.length === 1 ? "" : "s"}`);
					}
				} else if (cancelled && g.erased.size > 0) {
					void this.renderSinglePage(g.pageIndex);
				}
				return;
			}

			if (g.mode === "areaErase") {
				if (g.renderRaf !== null) cancelAnimationFrame(g.renderRaf);
				if (g.tempFromTail && this.tools.activeTool !== "eraser") this.eraserCursor.hidden = true;
				if (!this.doc) return;
				if (cancelled || !g.dirty) {
					void this.renderSinglePage(g.pageIndex);
					return;
				}
				const edit: XNoteEdit = {
					type: "replacePageItems",
					pageIndex: g.pageIndex,
					prevItems: g.prevItems,
					nextItems: g.workingItems,
					label: "Area erase",
				};
				applyEdit(this.doc.manifest, edit);
				void this.renderSinglePage(g.pageIndex);
				this.options.onEdit(edit);
				this.announce("Erased part of stroke");
				return;
			}

			if (g.mode === "shape") {
				if (g.rafId !== null) cancelAnimationFrame(g.rafId);
				const ref = this.pageRefs[g.pageIndex];
				if (ref) {
					ref.wetCanvas.width = 0;
					ref.wetCanvas.height = 0;
				}
				if (cancelled || !this.doc) return;
				if (Math.hypot(g.curX - g.startX, g.curY - g.startY) < 3) return;
				const page = this.doc.manifest.pages[g.pageIndex];
				if (!page) return;
				const shapeItem = createShapeItem(this.tools, [g.startX, g.startY], [g.curX, g.curY], g.shift);
				const edit: XNoteEdit = {
					type: "addItems",
					pageIndex: g.pageIndex,
					items: [{ index: page.items.length, item: shapeItem }],
					label: "Add shape",
				};
				applyEdit(this.doc.manifest, edit);
				this.appendShapeToPage(g.pageIndex, shapeItem);
				this.options.onEdit(edit);
				this.announce("Shape added");
				return;
			}

			if (g.mode === "marquee") {
				g.el.remove();
				if (cancelled || !this.doc) return;
				const page = this.doc.manifest.pages[g.pageIndex];
				if (!page) return;
				const rect: Bounds = {
					x: Math.min(g.startX, g.curX),
					y: Math.min(g.startY, g.curY),
					w: Math.abs(g.curX - g.startX),
					h: Math.abs(g.curY - g.startY),
				};
				if (rect.w < 3 && rect.h < 3) return;
				const nextIndices = g.additive && this.selection?.pageIndex === g.pageIndex ? new Set(this.selection.indices) : new Set<number>();
				for (let i = 0; i < page.items.length; i++) {
					if (itemIntersectsRect(page.items[i], rect)) nextIndices.add(i);
				}
				this.setSelection(g.pageIndex, nextIndices);
				return;
			}

			if (g.mode === "move" || g.mode === "resize") {
				if (g.rafId !== null) cancelAnimationFrame(g.rafId);
				const ref = this.pageRefs[g.pageIndex];
				if (ref) {
					ref.wetCanvas.width = 0;
					ref.wetCanvas.height = 0;
				}
				if (cancelled || !this.doc) {
					void this.renderSinglePage(g.pageIndex);
					this.renderSelectionOverlay();
					return;
				}
				const changed =
					Math.abs(g.curBounds.x - g.origBounds.x) > 0.25 ||
					Math.abs(g.curBounds.y - g.origBounds.y) > 0.25 ||
					Math.abs(g.curBounds.w - g.origBounds.w) > 0.25 ||
					Math.abs(g.curBounds.h - g.origBounds.h) > 0.25;
				if (!changed) {
					void this.renderSinglePage(g.pageIndex);
					this.renderSelectionOverlay();
					return;
				}
				const edit: XNoteEdit = {
					type: "replaceItems",
					pageIndex: g.pageIndex,
					prev: g.origItems,
					next: g.lastItems,
					label: g.mode === "move" ? "Move items" : "Resize items",
				};
				applyEdit(this.doc.manifest, edit);
				void this.renderSinglePage(g.pageIndex);
				this.renderSelectionOverlay();
				this.options.onEdit(edit);
				return;
			}

			if (g.mode === "draw") {
				if (g.rafId !== null) {
					cancelAnimationFrame(g.rafId);
					g.rafId = null;
				}
				const ref = this.pageRefs[g.pageIndex];
				if (ref) {
					ref.wetCanvas.width = 0;
					ref.wetCanvas.height = 0;
					ref.wetCanvas.style.mixBlendMode = "";
				}
				if (cancelled || !this.doc) return;
				const page = this.doc.manifest.pages[g.pageIndex];
				if (!page || g.samples.length === 0) return;
				const finalized = createStrokeItem(this.tools, g.samples, {
					zoom: this.zoom,
					isStylus: g.pointerType === "pen",
					roundSamples: true,
				});
				finalized.config = structuredClone(g.strokeTemplate.config);
				finalized.tool = g.strokeTemplate.tool;
				if (g.strokeTemplate.smooth_scale !== undefined) {
					finalized.smooth_scale = g.strokeTemplate.smooth_scale;
				} else {
					delete finalized.smooth_scale;
				}
				const edit: XNoteEdit = {
					type: "addStroke",
					pageIndex: g.pageIndex,
					itemIndex: page.items.length,
					stroke: finalized,
				};
				applyEdit(this.doc.manifest, edit);
				this.appendStrokeToPage(g.pageIndex, finalized);
				this.options.onEdit(edit);
			}
		};

		this.pagesEl.addEventListener("pointerup", (e) => finishPointer(e, false));
		this.pagesEl.addEventListener("pointercancel", (e) => finishPointer(e, true));
		this.pagesEl.addEventListener("pointerleave", () => {
			if (!this.activeGesture) this.eraserCursor.hidden = true;
		});
	}

	private cancelActiveGesture(): void {
		const g = this.activeGesture;
		if (!g) return;
		this.activeGesture = null;
		if (g.mode === "pan") {
			this.pagesEl.classList.remove("is-panning");
		} else if (g.mode === "draw" || g.mode === "shape" || g.mode === "move" || g.mode === "resize") {
			if (g.rafId !== null) cancelAnimationFrame(g.rafId);
			const ref = this.pageRefs[g.pageIndex];
			if (ref) {
				ref.wetCanvas.width = 0;
				ref.wetCanvas.height = 0;
				ref.wetCanvas.style.mixBlendMode = "";
			}
			if (g.mode === "move" || g.mode === "resize") {
				void this.renderSinglePage(g.pageIndex);
				this.renderSelectionOverlay();
			}
		} else if (g.mode === "marquee") {
			g.el.remove();
		} else if (g.mode === "erase" && g.erased.size > 0) {
			void this.renderSinglePage(g.pageIndex);
		} else if (g.mode === "areaErase") {
			if (g.renderRaf !== null) cancelAnimationFrame(g.renderRaf);
			void this.renderSinglePage(g.pageIndex);
		}
	}

	private scheduleWetRender(g: ActiveStrokeGesture): void {
		if (g.rafId !== null) return;
		g.rafId = requestAnimationFrame(() => {
			g.rafId = null;
			const ref = this.pageRefs[g.pageIndex];
			const page = this.doc?.manifest.pages[g.pageIndex];
			if (!ref || !page || ref.wetCanvas.width === 0) return;
			const ctx = ref.wetCanvas.getContext("2d");
			if (!ctx) return;
			const scale = this.effectiveScale();
			ctx.setTransform(scale, 0, 0, scale, 0, 0);
			ctx.clearRect(0, 0, page.width, page.height);
			const liveStroke: StrokeItem = { ...g.strokeTemplate, samples: g.samples };
			renderStroke(ctx, liveStroke, false, true);
		});
	}

	private scheduleShapeRender(g: ActiveShapeGesture): void {
		if (g.rafId !== null) return;
		g.rafId = requestAnimationFrame(() => {
			g.rafId = null;
			const ref = this.pageRefs[g.pageIndex];
			const page = this.doc?.manifest.pages[g.pageIndex];
			if (!ref || !page || ref.wetCanvas.width === 0) return;
			const ctx = ref.wetCanvas.getContext("2d");
			if (!ctx) return;
			const scale = this.effectiveScale();
			ctx.setTransform(scale, 0, 0, scale, 0, 0);
			ctx.clearRect(0, 0, page.width, page.height);
			renderShape(ctx, createShapeItem(this.tools, [g.startX, g.startY], [g.curX, g.curY], g.shift));
		});
	}

	private scheduleTransformRender(g: ActiveTransformGesture): void {
		if (g.rafId !== null) return;
		g.rafId = requestAnimationFrame(() => {
			g.rafId = null;
			const ref = this.pageRefs[g.pageIndex];
			const page = this.doc?.manifest.pages[g.pageIndex];
			if (!ref || !page) return;
			if (ref.wetCanvas.width !== ref.canvas.width || ref.wetCanvas.height !== ref.canvas.height) {
				ref.wetCanvas.width = ref.canvas.width;
				ref.wetCanvas.height = ref.canvas.height;
			}
			const ctx = ref.wetCanvas.getContext("2d");
			if (!ctx) return;
			const scale = this.effectiveScale();
			ctx.setTransform(scale, 0, 0, scale, 0, 0);
			ctx.clearRect(0, 0, page.width, page.height);
			for (const { item } of g.lastItems) {
				if (item.kind === "stroke") {
					renderStroke(ctx, item, true, false);
				} else if (item.kind === "shape") {
					renderShape(ctx, item);
				}
			}
		});
	}

	private sweepEraseAt(g: ActiveEraseGesture, items: Item[], x: number, y: number): void {
		const hits = findHitStrokeIndices(items, x, y, this.tools.eraserRadius, g.erased);
		if (hits.length === 0) return;
		for (const idx of hits) g.erased.add(idx);
		void this.renderSinglePage(g.pageIndex, g.erased);
	}

	private areaEraseAt(g: ActiveAreaEraseGesture, x: number, y: number): void {
		let changed = false;
		const nextItems: Item[] = [];
		for (const item of g.workingItems) {
			if (item.kind !== "stroke") {
				nextItems.push(item);
				continue;
			}
			const frags = eraseStrokeByCircle(item, x, y, this.tools.eraserRadius);
			if (frags === null) {
				nextItems.push(item);
			} else {
				changed = true;
				for (const f of frags) nextItems.push(f);
			}
		}
		if (!changed) return;
		g.workingItems = nextItems;
		g.dirty = true;
		if (g.renderRaf === null) {
			g.renderRaf = requestAnimationFrame(() => {
				g.renderRaf = null;
				if (!this.doc) return;
				const origPage = this.doc.manifest.pages[g.pageIndex];
				if (!origPage) return;
				void this.renderPageWithItems(g.pageIndex, g.workingItems);
			});
		}
	}

	private setupKeyboard(): void {
		window.addEventListener("keydown", (e: KeyboardEvent) => {
			const inInput = isEditableTarget(e.target);

			if (e.ctrlKey || e.metaKey) {
				if (e.key === "=" || e.key === "+") {
					e.preventDefault();
					this.setZoom(this.zoom * ZOOM_STEP);
				} else if (e.key === "-") {
					e.preventDefault();
					this.setZoom(this.zoom / ZOOM_STEP);
				} else if (e.key === "0") {
					e.preventDefault();
					this.fit = true;
					this.applyZoom();
				} else if (!inInput && e.key.toLowerCase() === "z") {
					e.preventDefault();
					if (e.shiftKey) {
						if (this.canRedo) this.options.onRedo();
					} else if (this.canUndo) {
						this.options.onUndo();
					}
				} else if (!inInput && e.key.toLowerCase() === "y") {
					e.preventDefault();
					if (this.canRedo) this.options.onRedo();
				} else if (!inInput && e.key.toLowerCase() === "d" && this.selection) {
					e.preventDefault();
					this.duplicateSelection();
				}
				// Never intercept Ctrl/Cmd+S so VS Code handles Save natively.
				return;
			}

			if (inInput) return;

			if (this.selection) {
				if (e.key === "Delete" || e.key === "Backspace") {
					e.preventDefault();
					this.deleteSelection();
					return;
				}
				if (e.key === "Escape") {
					e.preventDefault();
					this.clearSelection();
					return;
				}
				const step = e.shiftKey ? 16 : 2;
				if (e.key === "ArrowLeft") {
					e.preventDefault();
					this.nudgeSelection(-step, 0);
					return;
				}
				if (e.key === "ArrowRight") {
					e.preventDefault();
					this.nudgeSelection(step, 0);
					return;
				}
				if (e.key === "ArrowUp") {
					e.preventDefault();
					this.nudgeSelection(0, -step);
					return;
				}
				if (e.key === "ArrowDown") {
					e.preventDefault();
					this.nudgeSelection(0, step);
					return;
				}
			}

			if (e.code === "Space" && !e.repeat && this.tools.activeTool !== "hand") {
				e.preventDefault();
				this.spacePanning = true;
				this.updateCursorMode();
				return;
			}

			const k = e.key.toLowerCase();
			if (k === "v" || k === "1") this.setTool("hand");
			else if (k === "a" || k === "2") this.setTool("select");
			else if (k === "p" || k === "3") this.setTool("pen");
			else if (k === "h" || k === "4") this.setTool("highlighter");
			else if (k === "e" || k === "5") this.setTool("eraser");
			else if (k === "s" || k === "6") this.setTool("shape");
			else if (k === "t" || k === "7") this.setTool("text");
			else if (k === "f") this.toggleFlowPanel();
		});

		window.addEventListener("keyup", (e: KeyboardEvent) => {
			if (e.code === "Space" && this.spacePanning) {
				this.spacePanning = false;
				this.updateCursorMode();
			}
		});

		window.addEventListener("blur", () => {
			if (this.spacePanning) {
				this.spacePanning = false;
				this.updateCursorMode();
			}
		});
	}

	// ── Page Actions & Paper Style ───────────────────────────────────────────

	private duplicateCurrentPage(): void {
		if (!this.doc) return;
		this.clearSelection();
		const srcIdx = Math.min(Math.max(0, this.activePageIndex), this.doc.manifest.pages.length - 1);
		const copy = structuredClone(this.doc.manifest.pages[srcIdx]);
		const insertAt = srcIdx + 1;
		const prevBookmarks = this.doc.manifest.bookmarks ? structuredClone(this.doc.manifest.bookmarks) : undefined;
		const nextBookmarks = shiftBookmarksForInsert(this.doc.manifest.bookmarks, insertAt);
		const edit: XNoteEdit = { type: "addPage", pageIndex: insertAt, page: copy, prevBookmarks, nextBookmarks };
		applyEdit(this.doc.manifest, edit);
		this.activePageIndex = insertAt;
		void this.syncPageAdditionOrDeletion("add", insertAt);
		this.options.onEdit(edit);
		this.announce(`Duplicated page ${srcIdx + 1}`);
	}

	private moveCurrentPage(delta: -1 | 1): void {
		if (!this.doc) return;
		const count = this.doc.manifest.pages.length;
		const fromIndex = Math.min(Math.max(0, this.activePageIndex), count - 1);
		const toIndex = fromIndex + delta;
		if (toIndex < 0 || toIndex >= count) return;
		this.clearSelection();
		const prevBookmarks = this.doc.manifest.bookmarks ? structuredClone(this.doc.manifest.bookmarks) : undefined;
		const nextBookmarks = shiftBookmarksForReorder(this.doc.manifest.bookmarks, fromIndex, toIndex);
		const edit: XNoteEdit = { type: "reorderPage", fromIndex, toIndex, prevBookmarks, nextBookmarks };
		applyEdit(this.doc.manifest, edit);
		this.activePageIndex = toIndex;
		void this.syncPageReorder(fromIndex, toIndex);
		this.options.onEdit(edit);
		this.announce(`Moved page to position ${toIndex + 1}`);
	}

	private async syncPageReorder(fromIndex: number, toIndex: number): Promise<void> {
		if (!this.doc) return;
		const hasFlow = Boolean(this.doc.flow && !isEmptyFlow(this.doc.flow));
		if (hasFlow) {
			const seq = ++this.loadSeq;
			await this.layoutText(seq);
			if (seq !== this.loadSeq) return;
			await this.renderAll(seq, false);
			return;
		}
		if (fromIndex >= 0 && fromIndex < this.pageRefs.length && toIndex >= 0 && toIndex < this.pageRefs.length) {
			const [movedRef] = this.pageRefs.splice(fromIndex, 1);
			this.pageRefs.splice(toIndex, 0, movedRef);
			const before = this.pageRefs[toIndex + 1]?.wrap ?? null;
			this.pagesEl.insertBefore(movedRef.wrap, before);
			this.reindexPages();
			movedRef.wrap.scrollIntoView?.({ block: "nearest" });
		}
		this.updatePageControls();
	}

	private syncPageStyleUi(): void {
		if (!this.doc) return;
		const scope = this.styleScopeSelect.value as "page" | "document";
		const page = this.doc.manifest.pages[this.activePageIndex];
		const docStyle = this.doc.manifest.style;
		const activeStyle = scope === "page" ? page?.style : docStyle;
		const effectivePattern = activeStyle?.pattern ?? (activeStyle?.template ? "custom" : undefined);

		this.paperPatternSelect.replaceChildren();
		const addOpt = (val: string, label: string) => {
			const opt = document.createElement("option");
			opt.value = val;
			opt.textContent = label;
			this.paperPatternSelect.appendChild(opt);
		};
		if (scope === "page") addOpt("inherit", "Inherit");
		addOpt("none", "None (Blank)");
		addOpt("lines", "Lines");
		addOpt("grid", "Grid");
		addOpt("dots", "Dots");
		if (effectivePattern === "custom") addOpt("custom", "Custom template");

		this.paperPatternSelect.value =
			scope === "page" && !activeStyle?.pattern && !activeStyle?.template
				? "inherit"
				: effectivePattern ?? "none";

		const spacing = activeStyle?.spacing ?? docStyle?.spacing ?? 64;
		this.paperSpacingInput.value = String(Math.min(160, Math.max(16, Math.round(spacing))));
		this.paperSpacingLabel.textContent = `${this.paperSpacingInput.value}px`;

		const paperColor = activeStyle?.page_color ?? docStyle?.page_color ?? [255, 255, 255, 255];
		this.paperColorPicker.value = rgbaToHex(paperColor);

		const ruleColor = activeStyle?.pattern_color ?? docStyle?.pattern_color ?? [150, 150, 150, 128];
		this.rulingColorPicker.value = rgbaToHex(ruleColor);
		const alphaPct = Math.round(((ruleColor[3] ?? 128) / 255) * 100);
		this.rulingAlphaInput.value = String(Math.min(100, Math.max(15, alphaPct)));
		this.rulingAlphaLabel.textContent = `${this.rulingAlphaInput.value}%`;
	}

	private applyPageStylePatch(patch: Partial<PageStyle>): void {
		if (!this.doc) return;
		const target = this.styleScopeSelect.value as "page" | "document";
		const pageIndex = target === "page" ? this.activePageIndex : undefined;
		const obj = target === "document" ? this.doc.manifest : this.doc.manifest.pages[this.activePageIndex];
		if (!obj) return;

		const prevStyle = obj.style ? structuredClone(obj.style) : undefined;
		const nextObj: PageStyle = obj.style ? structuredClone(obj.style) : {};
		for (const [k, v] of Object.entries(patch)) {
			if (v === undefined) delete nextObj[k];
			else nextObj[k] = structuredClone(v);
		}
		const nextStyle = Object.keys(nextObj).length > 0 ? nextObj : undefined;
		const edit: XNoteEdit = {
			type: "setPageStyle",
			target,
			pageIndex,
			prevStyle,
			nextStyle,
			label: target === "document" ? "Change note paper style" : "Change page style",
		};
		applyEdit(this.doc.manifest, edit);
		this.syncPageStyleUi();
		if (target === "document") {
			const seq = ++this.loadSeq;
			void this.renderAll(seq, false);
		} else if (pageIndex !== undefined) {
			void this.renderSinglePage(pageIndex);
		}
		this.options.onEdit(edit);
		this.announce("Paper style updated");
	}

	// ── Flowing Text Side Panel ──────────────────────────────────────────────

	private toggleFlowPanel(force?: boolean): void {
		const next = force ?? !this.flowPanelOpen;
		this.flowPanelOpen = next;
		this.flowPanel.hidden = !next;
		this.flowToggleBtn.setAttribute("aria-pressed", String(next));
		if (next) {
			if (!this.flowDraftDirty) this.syncFlowPanelFromDoc();
			requestAnimationFrame(() => this.flowTextarea.focus());
		}
		if (this.fit) requestAnimationFrame(() => this.applyZoom());
	}

	private syncFlowBadge(): void {
		this.flowStatusBadge.textContent = this.flowDraftDirty ? "Draft" : "Synced";
		this.flowStatusBadge.classList.toggle("is-dirty", this.flowDraftDirty);
		this.flowApplyBtn.setAttribute("aria-disabled", String(!this.flowDraftDirty || !this.doc));
		this.flowDiscardBtn.setAttribute("aria-disabled", String(!this.flowDraftDirty));
	}

	private syncFlowPanelFromDoc(): void {
		const flow = this.doc?.flow ?? null;
		this.flowTextarea.value = flow ? flowToMarkdown(flow) : "";
		this.flowFaceSelect.value = flow?.defaultFace ?? "sans";
		this.flowSizeInput.value = String(flow?.defaultSizePt ?? DEFAULT_SIZE_PT);
		this.flowMarginInput.value = String(flow?.margins.leftMm ?? DEFAULT_MARGIN_MM);
		const auto = !flow?.defaultColor;
		this.flowAutoColorCheck.checked = auto;
		this.flowColorPicker.disabled = auto;
		if (flow?.defaultColor) {
			this.flowColorPicker.value = rgbaToHex(flow.defaultColor);
		}
		this.flowDraftDirty = false;
		this.syncFlowBadge();
	}

	private buildFlowFromPanel() {
		const margin = Math.min(40, Math.max(5, Number(this.flowMarginInput.value) || DEFAULT_MARGIN_MM));
		const sizePt = Math.min(36, Math.max(8, Number(this.flowSizeInput.value) || DEFAULT_SIZE_PT));
		const defaultColor = this.flowAutoColorCheck.checked ? null : hexToRgba(this.flowColorPicker.value);
		return markdownToFlow(this.flowTextarea.value, {
			defaultFace: this.flowFaceSelect.value || "sans",
			defaultSizePt: sizePt,
			defaultColor,
			monoFace: this.doc?.flow?.monoFace ?? "mono",
			margins: { leftMm: margin, topMm: margin, rightMm: margin, bottomMm: margin },
		});
	}

	private onFlowDraftChanged(): void {
		if (!this.doc) return;
		this.flowDraftDirty = true;
		this.syncFlowBadge();
		if (this.flowPreviewTimer !== null) clearTimeout(this.flowPreviewTimer);
		this.flowPreviewTimer = window.setTimeout(() => {
			this.flowPreviewTimer = null;
			void this.previewFlowDraft();
		}, 180);
	}

	private async previewFlowDraft(): Promise<void> {
		if (!this.doc) return;
		this.doc.flow = this.buildFlowFromPanel();
		const seq = ++this.loadSeq;
		await this.layoutText(seq);
		if (seq !== this.loadSeq) return;
		await this.renderAll(seq, false);
	}

	private applyFlowDraft(): void {
		if (!this.doc) return;
		if (this.flowPreviewTimer !== null) {
			clearTimeout(this.flowPreviewTimer);
			this.flowPreviewTimer = null;
		}
		const nextFlow = this.buildFlowFromPanel();
		const nextFlowXml = serializeFlowOrNull(nextFlow);
		const prevFlowXml = this.rawFlowXml;
		this.doc.flow = nextFlow;
		this.flowDraftDirty = false;
		this.syncFlowBadge();
		if (nextFlowXml !== prevFlowXml) {
			const edit: XNoteEdit = {
				type: "setFlowXml",
				prevFlowXml,
				nextFlowXml,
				label: "Edit flowing text",
			};
			this.rawFlowXml = nextFlowXml;
			this.options.onEdit(edit);
			this.announce("Flowing text applied");
		}
		void this.previewFlowDraft();
	}

	private discardFlowDraft(): void {
		if (!this.doc) return;
		if (this.flowPreviewTimer !== null) {
			clearTimeout(this.flowPreviewTimer);
			this.flowPreviewTimer = null;
		}
		this.doc.flow = this.rawFlowXml ? parseFlowXml(this.rawFlowXml) : null;
		this.syncFlowPanelFromDoc();
		const seq = ++this.loadSeq;
		void this.layoutText(seq).then(() => {
			if (seq === this.loadSeq) return this.renderAll(seq, false);
		});
		this.announce("Draft discarded");
	}

	private insertFlowSnippet(prefix: string, suffix: string): void {
		const ta = this.flowTextarea;
		const start = ta.selectionStart ?? ta.value.length;
		const end = ta.selectionEnd ?? ta.value.length;
		const selected = ta.value.slice(start, end);
		const replacement = `${prefix}${selected}${suffix}`;
		ta.setRangeText(replacement, start, end, "end");
		if (!selected && suffix) {
			const caret = start + prefix.length;
			ta.setSelectionRange(caret, caret);
		}
		ta.focus();
		this.onFlowDraftChanged();
	}

	private addPage(): void {
		if (!this.doc) return;
		this.clearSelection();
		const insertAt = Math.min(this.activePageIndex + 1, this.doc.manifest.pages.length);
		const page = createBlankPage(this.doc.manifest);
		const prevBookmarks = this.doc.manifest.bookmarks ? structuredClone(this.doc.manifest.bookmarks) : undefined;
		const nextBookmarks = shiftBookmarksForInsert(this.doc.manifest.bookmarks, insertAt);
		const edit: XNoteEdit = { type: "addPage", pageIndex: insertAt, page, prevBookmarks, nextBookmarks };
		applyEdit(this.doc.manifest, edit);
		this.activePageIndex = insertAt;
		void this.syncPageAdditionOrDeletion("add", insertAt);
		this.options.onEdit(edit);
		this.announce(`Page ${insertAt + 1} added`);
	}

	private deleteCurrentPage(): void {
		if (!this.doc || this.doc.manifest.pages.length <= 1) return;
		this.clearSelection();
		const deleteAt = Math.min(Math.max(0, this.activePageIndex), this.doc.manifest.pages.length - 1);
		const page = structuredClone(this.doc.manifest.pages[deleteAt]);
		const prevBookmarks = this.doc.manifest.bookmarks ? structuredClone(this.doc.manifest.bookmarks) : undefined;
		const nextBookmarks = shiftBookmarksForDelete(this.doc.manifest.bookmarks, deleteAt);
		const edit: XNoteEdit = { type: "deletePage", pageIndex: deleteAt, page, prevBookmarks, nextBookmarks };
		applyEdit(this.doc.manifest, edit);
		this.activePageIndex = Math.min(deleteAt, this.doc.manifest.pages.length - 1);
		void this.syncPageAdditionOrDeletion("delete", deleteAt);
		this.options.onEdit(edit);
		this.announce(`Page ${deleteAt + 1} deleted`);
	}

	private async syncPageAdditionOrDeletion(kind: "add" | "delete", index: number): Promise<void> {
		if (!this.doc) return;
		const hasFlow = Boolean(this.doc.flow && !isEmptyFlow(this.doc.flow));
		if (hasFlow) {
			const seq = ++this.loadSeq;
			await this.layoutText(seq);
			if (seq !== this.loadSeq) return;
			await this.renderAll(seq, false);
			return;
		}
		if (kind === "add") {
			const ref = this.createPageDom(index);
			const before = this.pageRefs[index]?.wrap ?? null;
			this.pagesEl.insertBefore(ref.wrap, before);
			this.pageRefs.splice(index, 0, ref);
			this.reindexPages();
			this.applyZoom();
			await this.renderSinglePage(index);
			ref.wrap.scrollIntoView?.({ block: "nearest" });
		} else {
			const removed = this.pageRefs.splice(index, 1)[0];
			removed?.wrap.remove();
			this.reindexPages();
			this.applyZoom();
		}
		this.updatePageControls();
	}

	private reindexPages(): void {
		for (let i = 0; i < this.pageRefs.length; i++) {
			this.pageRefs[i].wrap.dataset.pageIndex = String(i);
		}
	}

	async applyRemoteEdit(direction: "undo" | "redo", edit: XNoteEdit, canUndo: boolean, canRedo: boolean): Promise<void> {
		this.setHistoryState(canUndo, canRedo);
		if (!this.doc) return;
		this.cancelActiveGesture();
		if (this.activeTextEdit) this.cancelTextEdit();
		this.clearSelection();

		if (direction === "undo") revertEdit(this.doc.manifest, edit);
		else applyEdit(this.doc.manifest, edit);

		// Keep webview Blob URLs synced when undoing/redoing inserted images.
		if (edit.type === "addItems" && edit.addedAssets) {
			for (const [name, b64] of Object.entries(edit.addedAssets)) {
				if (direction === "redo") {
					if (!this.assetUrls.has(name)) {
						const ext = name.split(".").pop()?.toLowerCase() ?? "png";
						const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
						this.assetUrls.set(name, URL.createObjectURL(new Blob([base64ToBytes(b64).slice()], { type: mime })));
					}
				}
			}
		}

		if (
			edit.type === "addStroke" ||
			edit.type === "removeItems" ||
			edit.type === "addItems" ||
			edit.type === "replaceItems" ||
			edit.type === "replacePageItems"
		) {
			// Ensure any newly restored LaTeX formulas are measured before re-rendering.
			const page = this.doc.manifest.pages[edit.pageIndex];
			if (page) {
				const formulas: { latex: string; display: boolean }[] = [];
				for (const item of page.items) {
					if (item.kind === "text" && item.math && item.text) {
						formulas.push({ latex: item.text, display: true });
					}
				}
				if (formulas.length > 0) {
					try {
						await this.math.prepare(formulas, document);
					} catch {
						// ignore
					}
				}
			}
			await this.renderSinglePage(edit.pageIndex);
		} else if (edit.type === "addPage") {
			const isAdd = direction === "redo";
			if (isAdd) this.activePageIndex = edit.pageIndex;
			else this.activePageIndex = Math.min(edit.pageIndex, this.doc.manifest.pages.length - 1);
			await this.syncPageAdditionOrDeletion(isAdd ? "add" : "delete", edit.pageIndex);
		} else if (edit.type === "deletePage") {
			const isAdd = direction === "undo";
			if (isAdd) this.activePageIndex = edit.pageIndex;
			else this.activePageIndex = Math.min(edit.pageIndex, this.doc.manifest.pages.length - 1);
			await this.syncPageAdditionOrDeletion(isAdd ? "add" : "delete", edit.pageIndex);
		} else if (edit.type === "reorderPage") {
			const from = direction === "undo" ? edit.toIndex : edit.fromIndex;
			const to = direction === "undo" ? edit.fromIndex : edit.toIndex;
			this.activePageIndex = to;
			await this.syncPageReorder(from, to);
		} else if (edit.type === "setPageStyle") {
			this.syncPageStyleUi();
			if (edit.target === "document") {
				const seq = ++this.loadSeq;
				await this.renderAll(seq, false);
			} else if (edit.pageIndex !== undefined) {
				await this.renderSinglePage(edit.pageIndex);
			}
		} else if (edit.type === "setFlowXml") {
			const xml = direction === "undo" ? edit.prevFlowXml : edit.nextFlowXml;
			this.rawFlowXml = xml;
			this.doc.flow = xml ? parseFlowXml(xml) : null;
			this.flowDraftDirty = false;
			this.syncFlowPanelFromDoc();
			const seq = ++this.loadSeq;
			await this.layoutText(seq);
			if (seq === this.loadSeq) await this.renderAll(seq, false);
		}

		this.announce(`${direction === "undo" ? "Undid" : "Redid"} action`);
	}

	private zoomAt(z: number, clientX: number, clientY: number): void {
		const target = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
		const rect = this.pagesEl.getBoundingClientRect();
		const offX = clientX - rect.left;
		const offY = clientY - rect.top;
		const contentX = this.pagesEl.scrollLeft + offX;
		const contentY = this.pagesEl.scrollTop + offY;
		const ratio = target / this.zoom;

		this.fit = false;
		this.zoom = target;
		this.applyZoom();

		this.pagesEl.scrollLeft = contentX * ratio - offX;
		this.pagesEl.scrollTop = contentY * ratio - offY;
	}

	private async ensurePdfWorker(): Promise<void> {
		if (this.workerConfigured) return;
		if (!this.options.pdfWorkerUri) {
			throw new Error("Missing PDF.js worker URI.");
		}
		const resp = await fetch(this.options.pdfWorkerUri);
		if (!resp.ok) {
			throw new Error(`Failed to fetch PDF.js worker (HTTP ${resp.status}).`);
		}
		const text = await resp.text();
		this.workerBlobUrl = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
		pdfjsLib.GlobalWorkerOptions.workerSrc = this.workerBlobUrl;
		this.workerConfigured = true;
	}

	async loadParts(
		manifest: Manifest,
		flowXml: string | null,
		assetBytes: Map<string, Uint8Array>,
		renderScale: number,
		canUndo = false,
		canRedo = false,
	): Promise<void> {
		const seq = ++this.loadSeq;
		this.cancelActiveGesture();
		if (this.activeTextEdit) this.cancelTextEdit();
		this.clearSelection();
		if (this.flowPreviewTimer !== null) {
			clearTimeout(this.flowPreviewTimer);
			this.flowPreviewTimer = null;
		}
		this.rawFlowXml = flowXml;
		this.flowDraftDirty = false;
		this.renderScale = Math.min(3, Math.max(1, renderScale || 1));
		this.setHistoryState(canUndo, canRedo);
		this.revokeAssets();
		this.doc = null;
		this.flowPages = null;
		this.pageRefs = [];
		this.updatePageControls();

		let parsed: XNoteDocument;
		try {
			parsed = parseXNoteFromParts(manifest, flowXml, assetBytes);
		} catch (e) {
			this.showError((e as Error).message);
			return;
		}
		if (seq !== this.loadSeq) return;
		await this.finishLoad(parsed, seq);
	}

	async load(data: ArrayBuffer, renderScale: number): Promise<void> {
		const seq = ++this.loadSeq;
		this.cancelActiveGesture();
		if (this.activeTextEdit) this.cancelTextEdit();
		this.clearSelection();
		if (this.flowPreviewTimer !== null) {
			clearTimeout(this.flowPreviewTimer);
			this.flowPreviewTimer = null;
		}
		this.rawFlowXml = null;
		this.flowDraftDirty = false;
		this.renderScale = Math.min(3, Math.max(1, renderScale || 1));
		this.setHistoryState(false, false);
		this.revokeAssets();
		this.doc = null;
		this.flowPages = null;
		this.pageRefs = [];
		this.updatePageControls();

		let parsed: XNoteDocument;
		try {
			parsed = parseXNote(data);
		} catch (e) {
			this.showError((e as Error).message);
			return;
		}
		if (seq !== this.loadSeq) return;
		this.rawFlowXml = parsed.flow ? serializeFlowOrNull(parsed.flow) : null;
		await this.finishLoad(parsed, seq);
	}

	private async finishLoad(parsed: XNoteDocument, seq: number): Promise<void> {
		this.doc = parsed;
		const firstPageColor = parsed.manifest.pages[0]?.style?.page_color ?? parsed.manifest.style?.page_color;
		this.useDarkPalette = isDarkPageColor(firstPageColor);
		if (this.useDarkPalette && sameRgb(this.tools.penColor, [26, 23, 38, 255])) {
			this.tools.penColor = [...INK_PALETTE_DARK[1]];
			this.tools.shapeColor = [...INK_PALETTE_DARK[1]];
			this.tools.textColor = [...INK_PALETTE_DARK[1]];
		}
		this.syncStyleUi();
		this.syncFlowPanelFromDoc();
		this.syncPageStyleUi();

		for (const [name, blob] of this.doc.assets) {
			this.assetUrls.set(name, URL.createObjectURL(blob));
		}

		const pdfBlob = this.doc.assets.get(SOURCE_PDF);
		if (this.doc.manifest.has_pdf && pdfBlob) {
			try {
				await this.ensurePdfWorker();
				const pdfBytes = new Uint8Array(await pdfBlob.arrayBuffer());
				const pdfDoc = (await pdfjsLib.getDocument({ data: pdfBytes }).promise) as unknown as PdfDocument;
				if (seq !== this.loadSeq) {
					void pdfDoc.destroy();
					return;
				}
				this.pdf = pdfDoc;
			} catch (e) {
				if (seq !== this.loadSeq) return;
				this.options.onNotify("warning", `xnotes: could not load the source PDF: ${(e as Error).message}`);
			}
		}

		if (seq !== this.loadSeq) return;
		await this.layoutText(seq);
		if (seq !== this.loadSeq) return;
		await this.renderAll(seq, true);
	}

	async setRenderScale(renderScale: number): Promise<void> {
		const next = Math.min(3, Math.max(1, renderScale || 1));
		if (next === this.renderScale) return;
		this.renderScale = next;
		if (!this.doc) return;
		const seq = ++this.loadSeq;
		await this.renderAll(seq, false);
	}

	private async layoutText(seq: number): Promise<void> {
		this.flowPages = null;
		if (!this.doc) return;
		const { manifest, flow } = this.doc;
		const formulas = flow ? flowMath(flow) : [];
		for (const page of manifest.pages) {
			for (const item of page.items) {
				if (item.kind === "text" && item.math && item.text) {
					formulas.push({ latex: item.text, display: true });
				}
			}
		}
		if (formulas.length > 0) {
			try {
				await this.math.prepare(formulas, document);
			} catch (e) {
				if (seq === this.loadSeq) {
					this.options.onNotify("warning", `xnotes: could not typeset maths: ${(e as Error).message}`);
				}
			}
		}
		if (seq !== this.loadSeq) return;
		if (flow && !isEmptyFlow(flow)) {
			this.flowPages = layoutFlow(flow, manifest.pages, manifest.dpi ?? DEFAULT_DPI, new TextMeasurer(), this.math);
		}
	}

	private createPageDom(index: number): PageRef {
		const page = this.doc!.manifest.pages[index];
		const wrap = document.createElement("div");
		wrap.className = "xnote-page";
		wrap.dataset.pageIndex = String(index);

		const canvas = document.createElement("canvas");
		canvas.className = "xnote-page-canvas";
		canvas.dataset.baseWidth = String(page.width);
		canvas.dataset.baseHeight = String(page.height);

		const wetCanvas = document.createElement("canvas");
		wetCanvas.className = "xnote-wet-canvas";
		wetCanvas.width = 0;
		wetCanvas.height = 0;

		const mathLayer = document.createElement("div");
		mathLayer.className = "xnote-math-layer";
		mathLayer.style.width = `${page.width}px`;
		mathLayer.style.height = `${page.height}px`;

		wrap.appendChild(canvas);
		wrap.appendChild(wetCanvas);
		wrap.appendChild(mathLayer);

		return { wrap, canvas, wetCanvas, mathLayer };
	}

	private appendStrokeToPage(pageIndex: number, stroke: StrokeItem): void {
		const ref = this.pageRefs[pageIndex];
		if (!ref) return;
		const ctx = ref.canvas.getContext("2d");
		if (!ctx) return;
		const scale = this.effectiveScale();
		ctx.save();
		ctx.setTransform(scale, 0, 0, scale, 0, 0);
		renderStroke(ctx, stroke, true, false);
		ctx.restore();
	}

	private appendShapeToPage(pageIndex: number, shape: ShapeItem): void {
		const ref = this.pageRefs[pageIndex];
		if (!ref) return;
		const ctx = ref.canvas.getContext("2d");
		if (!ctx) return;
		const scale = this.effectiveScale();
		ctx.save();
		ctx.setTransform(scale, 0, 0, scale, 0, 0);
		renderShape(ctx, shape);
		ctx.restore();
	}

	private async renderPageWithItems(pageIndex: number, items: Item[]): Promise<void> {
		if (!this.doc) return;
		const page = this.doc.manifest.pages[pageIndex];
		const ref = this.pageRefs[pageIndex];
		if (!page || !ref) return;
		const { manifest } = this.doc;
		const scale = this.effectiveScale();
		const flowPage = this.flowPages?.[pageIndex];
		const text = this.doc.flow && flowPage ? { flow: this.doc.flow, page: flowPage } : null;
		const virtualPage = { ...page, items };
		try {
			const formulas = await renderPage(
				ref.canvas,
				virtualPage,
				manifest.style,
				manifest.writer ?? 0,
				this.assetUrls,
				scale,
				this.pdf,
				text,
				this.math,
			);
			ref.mathLayer.replaceChildren();
			for (const f of formulas) this.math.mount(ref.mathLayer, f);
		} catch (e) {
			const err = document.createElement("div");
			err.className = "xnote-error";
			err.textContent = `Failed to render page ${pageIndex + 1}: ${(e as Error).message}`;
			ref.wrap.replaceChildren(err);
		}
	}

	private async renderSinglePage(pageIndex: number, skipItems?: ReadonlySet<number>): Promise<void> {
		if (!this.doc) return;
		const page = this.doc.manifest.pages[pageIndex];
		const ref = this.pageRefs[pageIndex];
		if (!page || !ref) return;
		const { manifest } = this.doc;
		const scale = this.effectiveScale();
		const flowPage = this.flowPages?.[pageIndex];
		const text = this.doc.flow && flowPage ? { flow: this.doc.flow, page: flowPage } : null;

		try {
			const formulas = await renderPage(
				ref.canvas,
				page,
				manifest.style,
				manifest.writer ?? 0,
				this.assetUrls,
				scale,
				this.pdf,
				text,
				this.math,
				skipItems,
			);
			ref.mathLayer.replaceChildren();
			for (const f of formulas) this.math.mount(ref.mathLayer, f);
		} catch (e) {
			const err = document.createElement("div");
			err.className = "xnote-error";
			err.textContent = `Failed to render page ${pageIndex + 1}: ${(e as Error).message}`;
			ref.wrap.replaceChildren(err);
		}
	}

	private async renderAll(seq: number, resetFit: boolean): Promise<void> {
		if (!this.doc) return;
		const { manifest } = this.doc;
		const prevLeft = this.pagesEl.scrollLeft;
		const prevTop = this.pagesEl.scrollTop;

		const fragment = document.createDocumentFragment();
		const newRefs: PageRef[] = [];
		if (resetFit) {
			this.fit = true;
			this.activePageIndex = 0;
		}
		const scale = this.effectiveScale();
		const count = manifest.pages.length;

		for (let i = 0; i < count; i++) {
			if (seq !== this.loadSeq) return;
			const page = manifest.pages[i];
			const ref = this.createPageDom(i);
			newRefs.push(ref);

			const flowPage = this.flowPages?.[i];
			const text = this.doc.flow && flowPage ? { flow: this.doc.flow, page: flowPage } : null;
			try {
				const formulas = await renderPage(
					ref.canvas,
					page,
					manifest.style,
					manifest.writer ?? 0,
					this.assetUrls,
					scale,
					this.pdf,
					text,
					this.math,
				);
				if (seq !== this.loadSeq) return;
				for (const f of formulas) this.math.mount(ref.mathLayer, f);
			} catch (e) {
				if (seq !== this.loadSeq) return;
				const err = document.createElement("div");
				err.className = "xnote-error";
				err.textContent = `Failed to render page ${i + 1}: ${(e as Error).message}`;
				ref.wrap.replaceChildren(err);
			}
			fragment.appendChild(ref.wrap);
		}

		if (seq !== this.loadSeq) return;
		this.pageRefs = newRefs;
		this.pagesEl.replaceChildren(fragment);
		this.updatePageControls();
		this.applyZoom();
		this.renderSelectionOverlay();
		if (!resetFit) {
			this.pagesEl.scrollLeft = prevLeft;
			this.pagesEl.scrollTop = prevTop;
		}
	}

	private effectiveScale(): number {
		const dpr = window.devicePixelRatio || 1;
		return dpr * Math.max(1, this.renderScale);
	}

	private setZoom(z: number): void {
		this.fit = false;
		this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
		this.applyZoom();
	}

	private applyZoom(): void {
		if (this.fit) {
			const first = this.pageRefs[0]?.canvas;
			const avail = this.pagesEl.clientWidth - 32;
			if (first && avail > 0) {
				const base = Number(first.dataset.baseWidth) || first.width;
				this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, avail / base));
			}
		}
		for (const ref of this.pageRefs) {
			const base = Number(ref.canvas.dataset.baseWidth) || ref.canvas.width;
			ref.canvas.style.width = `${base * this.zoom}px`;
			ref.canvas.style.height = "auto";
			ref.mathLayer.style.transform = `scale(${this.zoom})`;
		}
		this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
		this.updateEraserCursorSize();
		if (this.selection) this.renderSelectionOverlay();
		if (this.activeTextEdit) {
			this.activeTextEdit.wrapEl.style.left = `${this.activeTextEdit.pos[0] * this.zoom}px`;
			this.activeTextEdit.wrapEl.style.top = `${this.activeTextEdit.pos[1] * this.zoom}px`;
			this.activeTextEdit.wrapEl.style.width = `${Math.max(180, this.activeTextEdit.width * this.zoom)}px`;
		}
	}

	showError(msg: string): void {
		const err = document.createElement("div");
		err.className = "xnote-error";
		err.textContent = msg;
		this.pagesEl.replaceChildren(err);
		this.pageRefs = [];
		this.clearSelection();
		this.updatePageControls();
		this.options.onNotify("error", `xnotes: ${msg}`);
	}

	private revokeAssets(): void {
		for (const url of this.assetUrls.values()) URL.revokeObjectURL(url);
		this.assetUrls.clear();
		clearImageCache();
		void this.pdf?.destroy();
		this.pdf = null;
	}

	dispose(): void {
		this.cancelActiveGesture();
		if (this.activeTextEdit) this.cancelTextEdit();
		if (this.flowPreviewTimer !== null) {
			clearTimeout(this.flowPreviewTimer);
			this.flowPreviewTimer = null;
		}
		if (this.scrollRaf !== null) {
			cancelAnimationFrame(this.scrollRaf);
			this.scrollRaf = null;
		}
		this.resizeObserver.disconnect();
		this.revokeAssets();
		if (this.workerBlobUrl) {
			URL.revokeObjectURL(this.workerBlobUrl);
			this.workerBlobUrl = null;
		}
	}
}
