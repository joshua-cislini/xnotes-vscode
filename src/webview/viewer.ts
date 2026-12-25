/*
 * Derived from xnotes-obsidian/src/view.ts (https://github.com/NeDDy3z/xnotes-obsidian),
 * authored by Erik Vaněk under the Apache License, Version 2.0.
 * Modifications for VS Code: standalone Webview viewer using bundled pdfjs-dist
 * with a Blob-URL worker, ResizeObserver auto-fit, and keyboard zoom shortcuts.
 */

import * as pdfjsLib from "pdfjs-dist";
import { flowMath, isEmptyFlow } from "../core/flow.ts";
import { layoutFlow, type PageFlow } from "../core/flowLayout.ts";
import { MathSetter } from "../core/math.ts";
import { parseXNote } from "../core/parser.ts";
import { clearImageCache, renderPage, type PdfSource } from "../core/renderer.ts";
import { TextMeasurer } from "../core/text.ts";
import type { XNoteDocument } from "../core/types.ts";

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 5;
const ZOOM_STEP = 1.25;
const SOURCE_PDF = "assets/source.pdf";
const DEFAULT_DPI = 150;

interface PdfDocument extends PdfSource {
	destroy(): Promise<void>;
}

export interface XNoteViewerOptions {
	pdfWorkerUri: string;
	onReload: () => void;
	onNotify: (level: "warning" | "error", message: string) => void;
}

export class XNoteViewer {
	private readonly root: HTMLElement;
	private readonly options: XNoteViewerOptions;
	private readonly math = new MathSetter();
	private readonly pagesEl: HTMLElement;
	private readonly zoomLabel: HTMLButtonElement;
	private readonly pageCountEl: HTMLElement;
	private readonly resizeObserver: ResizeObserver;

	private doc: XNoteDocument | null = null;
	private assetUrls = new Map<string, string>();
	private pdf: PdfDocument | null = null;
	private workerBlobUrl: string | null = null;
	private workerConfigured = false;
	private flowPages: PageFlow[] | null = null;
	private zoom = 1;
	private fit = true;
	private renderScale = 1;
	private loadSeq = 0;

	constructor(root: HTMLElement, options: XNoteViewerOptions) {
		this.root = root;
		this.options = options;

		const container = document.createElement("div");
		container.className = "xnote-view";

		const bar = document.createElement("div");
		bar.className = "xnote-toolbar";

		const mkBtn = (label: string, title: string, onClick: () => void, extraCls?: string): HTMLButtonElement => {
			const b = document.createElement("button");
			b.type = "button";
			b.textContent = label;
			b.title = title;
			b.setAttribute("aria-label", title);
			b.className = extraCls ? `xnote-btn ${extraCls}` : "xnote-btn";
			b.addEventListener("click", onClick);
			bar.appendChild(b);
			return b;
		};

		mkBtn("Fit", "Fit page width (Ctrl+0)", () => {
			this.fit = true;
			this.applyZoom();
		});
		mkBtn("-", "Zoom out (Ctrl+-)", () => this.setZoom(this.zoom / ZOOM_STEP));
		this.zoomLabel = mkBtn("100%", "Reset zoom to 100%", () => this.setZoom(1), "xnote-zoom-btn");
		mkBtn("+", "Zoom in (Ctrl+=)", () => this.setZoom(this.zoom * ZOOM_STEP));

		const spacer = document.createElement("div");
		spacer.className = "xnote-toolbar-spacer";
		bar.appendChild(spacer);

		this.pageCountEl = document.createElement("span");
		this.pageCountEl.className = "xnote-page-count";
		bar.appendChild(this.pageCountEl);

		mkBtn("Reload", "Reload note from disk", () => this.options.onReload());

		this.pagesEl = document.createElement("div");
		this.pagesEl.className = "xnote-pages";

		const loading = document.createElement("div");
		loading.className = "xnote-status";
		loading.textContent = "Loading note...";
		this.pagesEl.appendChild(loading);

		container.appendChild(bar);
		container.appendChild(this.pagesEl);
		this.root.replaceChildren(container);

		window.addEventListener("resize", () => {
			if (this.fit) this.applyZoom();
		});
		this.resizeObserver = new ResizeObserver(() => {
			if (this.fit) this.applyZoom();
		});
		this.resizeObserver.observe(this.pagesEl);

		this.setupGestures();
		this.setupKeyboard();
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
			if (e.touches.length === 2) {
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

	private setupKeyboard(): void {
		window.addEventListener("keydown", (e: KeyboardEvent) => {
			if (!e.ctrlKey && !e.metaKey) return;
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
			}
		});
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

	async load(data: ArrayBuffer, renderScale: number): Promise<void> {
		const seq = ++this.loadSeq;
		this.renderScale = Math.min(3, Math.max(1, renderScale || 1));
		this.revokeAssets();
		this.doc = null;
		this.flowPages = null;
		this.pageCountEl.textContent = "";

		let parsed: XNoteDocument;
		try {
			parsed = parseXNote(data);
		} catch (e) {
			this.showError((e as Error).message);
			return;
		}
		if (seq !== this.loadSeq) return;

		this.doc = parsed;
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

	private async renderAll(seq: number, resetFit: boolean): Promise<void> {
		if (!this.doc) return;
		const { manifest } = this.doc;
		const prevLeft = this.pagesEl.scrollLeft;
		const prevTop = this.pagesEl.scrollTop;

		const fragment = document.createDocumentFragment();
		if (resetFit) this.fit = true;
		const scale = this.effectiveScale();

		const count = manifest.pages.length;
		this.pageCountEl.textContent = count === 1 ? "1 page" : `${count} pages`;

		for (let i = 0; i < count; i++) {
			if (seq !== this.loadSeq) return;
			const page = manifest.pages[i];
			const wrap = document.createElement("div");
			wrap.className = "xnote-page";
			const canvas = document.createElement("canvas");
			canvas.dataset.baseWidth = String(page.width);
			canvas.dataset.baseHeight = String(page.height);
			const layer = document.createElement("div");
			layer.className = "xnote-math-layer";
			layer.style.width = `${page.width}px`;
			layer.style.height = `${page.height}px`;
			wrap.appendChild(canvas);
			wrap.appendChild(layer);

			const flowPage = this.flowPages?.[i];
			const text = this.doc.flow && flowPage ? { flow: this.doc.flow, page: flowPage } : null;
			try {
				const formulas = await renderPage(
					canvas,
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
				for (const f of formulas) this.math.mount(layer, f);
			} catch (e) {
				if (seq !== this.loadSeq) return;
				const err = document.createElement("div");
				err.className = "xnote-error";
				err.textContent = `Failed to render page ${i + 1}: ${(e as Error).message}`;
				wrap.replaceChildren(err);
			}
			fragment.appendChild(wrap);
		}

		if (seq !== this.loadSeq) return;
		this.pagesEl.replaceChildren(fragment);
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
			const first = this.pagesEl.querySelector("canvas");
			const avail = this.pagesEl.clientWidth - 32;
			if (first && avail > 0) {
				const base = Number(first.dataset.baseWidth) || first.width;
				this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, avail / base));
			}
		}
		this.pagesEl.querySelectorAll("canvas").forEach((canvas) => {
			const base = Number(canvas.dataset.baseWidth) || canvas.width;
			canvas.style.width = `${base * this.zoom}px`;
			canvas.style.height = "auto";
		});
		this.pagesEl.querySelectorAll<HTMLElement>(".xnote-math-layer").forEach((layer) => {
			layer.style.transform = `scale(${this.zoom})`;
		});
		this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
	}

	showError(msg: string): void {
		const err = document.createElement("div");
		err.className = "xnote-error";
		err.textContent = msg;
		this.pagesEl.replaceChildren(err);
		this.pageCountEl.textContent = "";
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
		this.resizeObserver.disconnect();
		this.revokeAssets();
		if (this.workerBlobUrl) {
			URL.revokeObjectURL(this.workerBlobUrl);
			this.workerBlobUrl = null;
		}
	}
}
