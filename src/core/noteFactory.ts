import type { XNoteArchive } from "./archive.ts";
import type { Manifest, PageStyle, Rgba } from "./manifestTypes.ts";

// Pure, zero-DOM factory for creating blank .xnote archives compatible with xnotes-android (writer 67).
// Page sizes mirror xnotes-android PageSize.kt.

export type PageSizeId = "a4" | "a5" | "letter" | "legal" | "slide_16_9" | "slide_4_3";
export type PageOrientation = "portrait" | "landscape";

export interface PageSizeSpec {
	id: PageSizeId;
	label: string;
	shortMm: number;
	longMm: number;
}

export const PAGE_SIZE_PRESETS: Record<PageSizeId, PageSizeSpec> = {
	a4: { id: "a4", label: "A4", shortMm: 210.0, longMm: 297.0 },
	a5: { id: "a5", label: "A5", shortMm: 148.0, longMm: 210.0 },
	letter: { id: "letter", label: "Letter", shortMm: 215.9, longMm: 279.4 },
	legal: { id: "legal", label: "Legal", shortMm: 215.9, longMm: 355.6 },
	slide_16_9: { id: "slide_16_9", label: "Slide 16:9", shortMm: 190.5, longMm: 338.7 },
	slide_4_3: { id: "slide_4_3", label: "Slide 4:3", shortMm: 190.5, longMm: 254.0 },
};

export interface BlankNoteOptions {
	size?: PageSizeId;
	orientation?: PageOrientation;
	dpi?: number;
	pattern?: "none" | "lines" | "grid" | "dots";
	spacing?: number;
	pageColor?: Rgba;
	patternColor?: Rgba;
	created?: string;
}

export function pageSizePixels(
	size: PageSizeId,
	orientation: PageOrientation,
	dpi = 150,
): { width: number; height: number } {
	const spec = PAGE_SIZE_PRESETS[size] ?? PAGE_SIZE_PRESETS.a4;
	const cleanDpi = typeof dpi === "number" && Number.isFinite(dpi) && dpi > 0 ? dpi : 150;
	const shortPx = Math.round((spec.shortMm / 25.4) * cleanDpi);
	const longPx = Math.round((spec.longMm / 25.4) * cleanDpi);
	return orientation === "landscape"
		? { width: longPx, height: shortPx }
		: { width: shortPx, height: longPx };
}

export function createBlankXNoteArchive(opts: BlankNoteOptions = {}): XNoteArchive {
	const size = opts.size ?? "a4";
	const orientation = opts.orientation ?? (size.startsWith("slide_") ? "landscape" : "portrait");
	const dpi = typeof opts.dpi === "number" && Number.isFinite(opts.dpi) && opts.dpi > 0 ? opts.dpi : 150;
	const { width, height } = pageSizePixels(size, orientation, dpi);

	const style: PageStyle = {
		page_color: opts.pageColor ? [...opts.pageColor] : [255, 255, 255, 255],
		pattern: opts.pattern ?? "none",
		spacing: typeof opts.spacing === "number" && opts.spacing > 0 ? opts.spacing : 64,
	};
	if (opts.patternColor) {
		style.pattern_color = [...opts.patternColor];
	}

	const manifest: Manifest = {
		format: "xnote",
		version: 1,
		writer: 67,
		created: opts.created ?? new Date().toISOString(),
		dpi,
		has_pdf: false,
		bookmarks: [],
		style,
		pages: [
			{
				width,
				height,
				pdf_page: null,
				items: [],
			},
		],
	};

	return {
		manifest,
		flowXml: null,
		entries: new Map<string, Uint8Array>(),
	};
}
