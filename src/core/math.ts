/*
 * Derived from xnotes-obsidian/src/math.ts (https://github.com/NeDDy3z/xnotes-obsidian),
 * authored by Erik Vaněk under the Apache License, Version 2.0.
 * Modifications for VS Code: replaced Obsidian's MathJax helpers with bundled KaTeX
 * and awaited document.fonts.ready before measuring formula bounding boxes.
 */

import katex from "katex";
import type { Rgba } from "./types.ts";

// The room one formula needs, in page px, straddling the text baseline.
export interface MathBox {
	width: number;
	ascent: number;
	descent: number;
}

// A formula to mount over the page canvas: left edge at x, sitting on baseline.
export interface MathPlacement {
	latex: string;
	display: boolean;
	x: number;
	baseline: number;
	sizePx: number;
	color: Rgba;
}

// Geometry per 1px of font size, measured once off-screen. dx and base place the
// wrapper so its formula lands with its left edge and baseline where asked.
interface Metrics extends MathBox {
	dx: number;
	base: number;
}

const MEASURE_PX = 100;

// Display form is asked for in LaTeX's own terms so the formula stays inline
// (no block margins) and the measurement matches what is mounted.
function source(latex: string, display: boolean): string {
	return display ? `\\displaystyle ${latex}` : latex;
}

function key(latex: string, display: boolean): string {
	return `${display ? "D" : "I"}${latex}`;
}

// Typesets LaTeX through bundled KaTeX. Layout needs sizes synchronously, so
// every formula is measured up front by prepare().
export class MathSetter {
	private metrics = new Map<string, Metrics | null>();

	ready(): boolean {
		return true;
	}

	async prepare(formulas: { latex: string; display: boolean }[], doc: Document): Promise<void> {
		const todo = formulas.filter((f) => f.latex.trim() && !this.metrics.has(key(f.latex, f.display)));
		if (todo.length === 0) return;

		const host = doc.createElement("div");
		host.className = "xnote-math-measure";
		host.style.fontSize = `${MEASURE_PX}px`;
		doc.body.appendChild(host);

		const seen = new Set<string>();
		const probes: [string, HTMLElement, HTMLElement, HTMLElement][] = [];
		for (const f of todo) {
			const k = key(f.latex, f.display);
			if (seen.has(k)) continue;
			seen.add(k);

			const wrap = doc.createElement("div");
			wrap.className = "xnote-math";
			const strut = doc.createElement("span");
			strut.className = "xnote-math-strut";
			const el = doc.createElement("span");
			wrap.appendChild(strut);
			wrap.appendChild(el);
			host.appendChild(wrap);

			try {
				katex.render(source(f.latex, f.display), el, {
					displayMode: false,
					throwOnError: true,
					output: "html",
				});
			} catch {
				this.metrics.set(k, null);
				wrap.remove();
				continue;
			}
			probes.push([k, wrap, strut, el]);
		}

		// Ensure KaTeX web fonts are loaded before reading bounding boxes.
		if (doc.fonts?.ready) {
			await doc.fonts.ready;
		}

		for (const [k, wrap, strut, el] of probes) {
			if (el.querySelector(".katex-error")) {
				this.metrics.set(k, null);
				continue;
			}
			const box = (el.querySelector(".katex-html") ?? el).getBoundingClientRect();
			const w = wrap.getBoundingClientRect();
			const baseline = strut.getBoundingClientRect().bottom;
			this.metrics.set(k, {
				width: box.width / MEASURE_PX,
				ascent: (baseline - box.top) / MEASURE_PX,
				descent: (box.bottom - baseline) / MEASURE_PX,
				dx: (box.left - w.left) / MEASURE_PX,
				base: (baseline - w.top) / MEASURE_PX,
			});
		}
		host.remove();
	}

	// The formula's size at sizePx, or null when it is not measured or will not set.
	measure(latex: string, sizePx: number, display: boolean): MathBox | null {
		const m = this.metrics.get(key(latex, display));
		if (!m) return null;
		return { width: m.width * sizePx, ascent: m.ascent * sizePx, descent: m.descent * sizePx };
	}

	mount(layer: HTMLElement, p: MathPlacement): void {
		const m = this.metrics.get(key(p.latex, p.display));
		if (!m) return;
		const doc = layer.ownerDocument;
		const wrap = doc.createElement("div");
		wrap.className = "xnote-math";
		const strut = doc.createElement("span");
		strut.className = "xnote-math-strut";
		const el = doc.createElement("span");
		katex.render(source(p.latex, p.display), el, {
			displayMode: false,
			throwOnError: false,
			output: "html",
		});
		wrap.appendChild(strut);
		wrap.appendChild(el);
		Object.assign(wrap.style, {
			left: `${p.x - m.dx * p.sizePx}px`,
			top: `${p.baseline - m.base * p.sizePx}px`,
			fontSize: `${p.sizePx}px`,
			color: `rgba(${p.color[0]}, ${p.color[1]}, ${p.color[2]}, ${(p.color[3] ?? 255) / 255})`,
		});
		layer.appendChild(wrap);
	}
}
