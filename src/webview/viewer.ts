/*
 * Derived from xnotes-obsidian/src/view.ts (https://github.com/NeDDy3z/xnotes-obsidian),
 * authored by Erik Vaněk under the Apache License, Version 2.0.
 * Modifications for VS Code: standalone Webview editor using bundled pdfjs-dist
 * with a Blob-URL worker, ResizeObserver auto-fit, accessible editing toolbar,
 * live wet-ink canvas overlay, whole-stroke eraser, page management, and keyboard shortcuts.
 */

import * as pdfjsLib from "pdfjs-dist";
import {
	applyEdit,
	createBlankPage,
	revertEdit,
	shiftBookmarksForDelete,
	shiftBookmarksForInsert,
	type XNoteEdit,
} from "../core/edits.ts";
import { flowMath, isEmptyFlow } from "../core/flow.ts";
import { layoutFlow, type PageFlow } from "../core/flowLayout.ts";
import { findHitStrokeIndices } from "../core/hitTest.ts";
import type { Item, Manifest, Rgba, StrokeItem } from "../core/manifestTypes.ts";
import { MathSetter } from "../core/math.ts";
import { parseXNote, parseXNoteFromParts } from "../core/parser.ts";
import { clearImageCache, renderPage, renderStroke, type PdfSource } from "../core/renderer.ts";
import { TextMeasurer } from "../core/text.ts";
import {
	createDefaultToolState,
	createStrokeItem,
	INK_PALETTE_DARK,
	INK_PALETTE_LIGHT,
	type EditorTool,
	type PenTip,
	type ToolState,
} from "../core/tools.ts";
import type { XNoteDocument } from "../core/types.ts";

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 5;
const ZOOM_STEP = 1.25;
const SOURCE_PDF = "assets/source.pdf";
const DEFAULT_DPI = 150;
const MIN_SAMPLE_DIST_PX = 0.5;

const SVG_NS = "http://www.w3.org/2000/svg";

interface PdfDocument extends PdfSource {
	destroy(): Promise<void>;
}

interface PageRef {
	wrap: HTMLElement;
	canvas: HTMLCanvasElement;
	wetCanvas: HTMLCanvasElement;
	mathLayer: HTMLElement;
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

interface ActivePanGesture {
	mode: "pan";
	pointerId: number;
	startX: number;
	startY: number;
	startScrollLeft: number;
	startScrollTop: number;
}

type ActiveGesture = ActiveStrokeGesture | ActiveEraseGesture | ActivePanGesture;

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

function hexToRgba(hex: string): Rgba | null {
	const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
	if (!m) return null;
	const v = parseInt(m[1], 16);
	return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff, 255];
}

function rgbaToCss(c: Rgba): string {
	return `rgb(${c[0] | 0}, ${c[1] | 0}, ${c[2] | 0})`;
}

function sameRgb(a: Rgba, b: Rgba): boolean {
	return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function makeIcon(pathD: string, extra?: (svg: SVGSVGElement) => void): SVGSVGElement {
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
	extra?.(svg);
	return svg;
}

const ICONS = {
	hand: () =>
		makeIcon("M18 11V6a2 2 0 0 0-4 0v4M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8l-1.5-1.5a2 2 0 0 0-2.8 2.8L7 21h9a4 4 0 0 0 4-4v-6a2 2 0 0 0-2-2z"),
	pen: () => makeIcon("M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"),
	highlighter: () => makeIcon("m9 11-6 6v3h9l3-3M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"),
	eraser: () => makeIcon("m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21M22 21H7M5 11l9 9"),
	undo: () => makeIcon("M3 7v6h6M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"),
	redo: () => makeIcon("M21 7v6h-6M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7"),
	addPage: () => makeIcon("M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M12 18v-6M9 15h6"),
	deletePage: () => makeIcon("M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M9 15h6"),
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

	// Style popover elements
	private readonly tipGroup: HTMLElement;
	private readonly tipButtons = new Map<PenTip, HTMLButtonElement>();
	private readonly neonRow: HTMLElement;
	private readonly neonCheckbox: HTMLInputElement;
	private readonly highlighterSection: HTMLElement;
	private readonly hlAlphaInput: HTMLInputElement;
	private readonly hlAlphaLabel: HTMLElement;
	private readonly hlInverseCheckbox: HTMLInputElement;
	private readonly colorSection: HTMLElement;
	private readonly paletteGrid: HTMLElement;
	private readonly paletteToggleBtn: HTMLButtonElement;
	private readonly colorPicker: HTMLInputElement;
	private readonly sizeLabelTitle: HTMLElement;
	private readonly sizeInput: HTMLInputElement;
	private readonly sizeValueLabel: HTMLElement;

	private doc: XNoteDocument | null = null;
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
			if (typeof label === "string") {
				b.textContent = label;
			} else {
				b.appendChild(label);
			}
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
			{ id: "hand", title: "Hand / Pan (V)", icon: ICONS.hand },
			{ id: "pen", title: "Pen (P)", icon: ICONS.pen },
			{ id: "highlighter", title: "Highlighter (H)", icon: ICONS.highlighter },
			{ id: "eraser", title: "Eraser (E)", icon: ICONS.eraser },
		];
		for (const def of toolDefs) {
			const b = mkBtn(toolsGroup, def.icon(), def.title, () => this.setTool(def.id), "xnote-icon-btn");
			b.setAttribute("aria-pressed", String(this.tools.activeTool === def.id));
			this.toolButtons.set(def.id, b);
		}

		addSep();

		// Group 2: Tool Style popover trigger
		const styleGroup = addGroup("Tool Style");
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

		// Style popover (button-revealing-a-panel, NOT role="menu")
		const popover = document.createElement("div");
		popover.id = "xnote-style-popover";
		popover.setAttribute("popover", "auto");
		popover.className = "xnote-popover";
		this.stylePopover = popover;

		// Tip selector section (Pen)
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

		// Highlighter controls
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
		const sizeSection = document.createElement("div");
		sizeSection.className = "xnote-pop-section";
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
			if (this.tools.activeTool === "highlighter") {
				this.tools.highlighterWidth = v;
			} else if (this.tools.activeTool === "eraser") {
				this.tools.eraserRadius = v;
				this.updateEraserCursorSize();
			} else {
				this.tools.penWidth = v;
			}
			this.syncStyleUi();
		});
		sizeSection.append(sizeHeader, this.sizeInput);
		popover.appendChild(sizeSection);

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

		// Group 4: Pages
		const pagesGroup = addGroup("Pages");
		this.addPageBtn = mkBtn(pagesGroup, ICONS.addPage(), "Add blank page after current", () => this.addPage(), "xnote-icon-btn");
		this.deletePageBtn = mkBtn(pagesGroup, ICONS.deletePage(), "Delete current page", () => this.deleteCurrentPage(), "xnote-icon-btn");
		this.addPageBtn.setAttribute("aria-disabled", "true");
		this.deletePageBtn.setAttribute("aria-disabled", "true");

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

		this.pagesEl = document.createElement("div");
		this.pagesEl.id = "xnote-pages-region";
		this.pagesEl.className = "xnote-pages tool-hand";

		const loading = document.createElement("div");
		loading.className = "xnote-status";
		loading.textContent = "Loading note...";
		this.pagesEl.appendChild(loading);

		this.eraserCursor = document.createElement("div");
		this.eraserCursor.className = "xnote-eraser-cursor";
		this.eraserCursor.hidden = true;

		container.appendChild(bar);
		container.appendChild(popover);
		container.appendChild(this.pagesEl);
		container.appendChild(this.eraserCursor);
		container.appendChild(this.statusEl);
		this.root.replaceChildren(container);

		this.installFocusgroupFallback();
		this.syncStyleUi();

		window.addEventListener("resize", () => {
			if (this.fit) this.applyZoom();
		});
		this.resizeObserver = new ResizeObserver(() => {
			if (this.fit) this.applyZoom();
		});
		this.resizeObserver.observe(this.pagesEl);

		this.pagesEl.addEventListener("scroll", () => this.scheduleActivePageUpdate(), { passive: true });

		this.setupGestures();
		this.setupPointerEditing();
		this.setupKeyboard();
	}

	private positionPopoverFallback(): void {
		const t = this.styleTriggerBtn.getBoundingClientRect();
		const m = this.stylePopover.getBoundingClientRect();
		const below = t.bottom + m.height + 6 <= window.innerHeight;
		this.stylePopover.style.top = `${Math.max(4, below ? t.bottom + 4 : t.top - m.height - 4)}px`;
		this.stylePopover.style.left = `${Math.max(4, Math.min(t.left, window.innerWidth - m.width - 4))}px`;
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
		this.cancelActiveGesture();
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
		this.pagesEl.classList.toggle("tool-draw", effective === "pen" || effective === "highlighter");
		this.pagesEl.classList.toggle("tool-eraser", effective === "eraser");
		if (effective !== "eraser") {
			this.eraserCursor.hidden = true;
		} else if (this.lastPointerPos) {
			this.positionEraserCursor(this.lastPointerPos.clientX, this.lastPointerPos.clientY);
		}
	}

	private applyActiveColor(color: Rgba): void {
		if (this.tools.activeTool === "highlighter") {
			this.tools.highlighterColor = color;
		} else {
			this.tools.penColor = color;
			if (this.tools.activeTool !== "pen") {
				this.setTool("pen");
				return;
			}
		}
		this.syncStyleUi();
	}

	private renderPaletteSwatches(): void {
		const palette = this.useDarkPalette ? INK_PALETTE_DARK : INK_PALETTE_LIGHT;
		this.paletteToggleBtn.textContent = this.useDarkPalette ? "Dark set" : "Light set";
		const activeColor =
			this.tools.activeTool === "highlighter" ? this.tools.highlighterColor : this.tools.penColor;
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
		const showPen = !isHl && !isEr;

		this.tipGroup.hidden = !showPen;
		this.neonRow.hidden = !showPen;
		this.highlighterSection.hidden = !isHl;
		this.colorSection.hidden = isEr;

		for (const [tip, btn] of this.tipButtons) {
			btn.setAttribute("aria-pressed", String(this.tools.penTip === tip));
		}
		this.neonCheckbox.checked = this.tools.penNeon;
		this.hlAlphaInput.value = String(Math.round(this.tools.highlighterAlpha * 100));
		this.hlAlphaLabel.textContent = `${Math.round(this.tools.highlighterAlpha * 100)}%`;
		this.hlInverseCheckbox.checked = this.tools.highlighterInverse;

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
			this.styleSwatchDot.classList.remove("is-eraser");
			this.styleSwatchDot.style.backgroundColor = rgbaToCss(this.tools.highlighterColor);
			this.styleSizeLabel.textContent = `${Math.round(this.tools.highlighterWidth)}px`;
			this.sizeLabelTitle.textContent = "Width";
			this.sizeInput.min = "6";
			this.sizeInput.max = "64";
			this.sizeInput.step = "1";
			this.sizeInput.value = String(this.tools.highlighterWidth);
			this.sizeValueLabel.textContent = `${Math.round(this.tools.highlighterWidth)}px`;
			this.colorPicker.value = rgbaToHex(this.tools.highlighterColor);
		} else {
			this.styleSwatchDot.classList.remove("is-eraser");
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
		this.pagesEl.addEventListener("pointerdown", (e: PointerEvent) => {
			if (!this.doc) return;
			this.lastPointerPos = { clientX: e.clientX, clientY: e.clientY };

			// Ignore non-primary mouse buttons (allow middle-click pan or stylus tail eraser).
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
			const pageWrap = target?.closest<HTMLElement>(".xnote-page");
			if (!pageWrap) return;
			const pageIndex = Number(pageWrap.dataset.pageIndex);
			const ref = this.pageRefs[pageIndex];
			const page = this.doc.manifest.pages[pageIndex];
			if (!ref || !page) return;

			this.activePageIndex = pageIndex;
			this.updatePageControls();

			const effectiveTool: EditorTool = isTailEraser ? "eraser" : this.tools.activeTool;
			this.cancelActiveGesture();
			this.pagesEl.setPointerCapture?.(e.pointerId);
			e.preventDefault();

			const [x, y] = this.pointerToPage(ref.canvas, e.clientX, e.clientY);

			if (effectiveTool === "eraser") {
				const gesture: ActiveEraseGesture = {
					mode: "erase",
					pointerId: e.pointerId,
					pageIndex,
					erased: new Set(),
					tempFromTail: isTailEraser,
				};
				this.activeGesture = gesture;
				this.positionEraserCursor(e.clientX, e.clientY);
				this.sweepEraseAt(gesture, page.items, x, y);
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
				if (g.tempFromTail && this.tools.activeTool !== "eraser") {
					this.eraserCursor.hidden = true;
				}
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
		} else if (g.mode === "draw") {
			if (g.rafId !== null) cancelAnimationFrame(g.rafId);
			const ref = this.pageRefs[g.pageIndex];
			if (ref) {
				ref.wetCanvas.width = 0;
				ref.wetCanvas.height = 0;
				ref.wetCanvas.style.mixBlendMode = "";
			}
		} else if (g.mode === "erase" && g.erased.size > 0) {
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

	private sweepEraseAt(g: ActiveEraseGesture, items: Item[], x: number, y: number): void {
		const hits = findHitStrokeIndices(items, x, y, this.tools.eraserRadius, g.erased);
		if (hits.length === 0) return;
		for (const idx of hits) g.erased.add(idx);
		void this.renderSinglePage(g.pageIndex, g.erased);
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
				}
				// Never intercept Ctrl/Cmd+S so VS Code handles Save natively.
				return;
			}

			if (inInput) return;

			if (e.code === "Space" && !e.repeat && this.tools.activeTool !== "hand") {
				e.preventDefault();
				this.spacePanning = true;
				this.updateCursorMode();
				return;
			}

			const k = e.key.toLowerCase();
			if (k === "v" || k === "1") this.setTool("hand");
			else if (k === "p" || k === "2") this.setTool("pen");
			else if (k === "h" || k === "3") this.setTool("highlighter");
			else if (k === "e" || k === "4") this.setTool("eraser");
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

	private addPage(): void {
		if (!this.doc) return;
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

		if (direction === "undo") revertEdit(this.doc.manifest, edit);
		else applyEdit(this.doc.manifest, edit);

		if (edit.type === "addStroke" || edit.type === "removeItems") {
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
		await this.finishLoad(parsed, seq);
	}

	private async finishLoad(parsed: XNoteDocument, seq: number): Promise<void> {
		this.doc = parsed;
		const firstPageColor = parsed.manifest.pages[0]?.style?.page_color ?? parsed.manifest.style?.page_color;
		this.useDarkPalette = isDarkPageColor(firstPageColor);
		if (this.useDarkPalette && sameRgb(this.tools.penColor, [26, 23, 38, 255])) {
			this.tools.penColor = [...INK_PALETTE_DARK[1]];
		}
		this.syncStyleUi();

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

	// Typeset every formula, then lay the flowing text across the pages against those sizes.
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

	// Zoom is applied purely via CSS width so re-rendering is not needed on zoom.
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
	}

	showError(msg: string): void {
		const err = document.createElement("div");
		err.className = "xnote-error";
		err.textContent = msg;
		this.pagesEl.replaceChildren(err);
		this.pageRefs = [];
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
