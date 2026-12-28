import type { Item, Manifest, Page, PageStyle, StrokeItem } from "./manifestTypes.ts";

// Pure, serializable, invertible edit commands shared by the extension host and webview.
// Zero DOM dependencies.

export type XNoteEdit =
	| { type: "addStroke"; pageIndex: number; itemIndex: number; stroke: StrokeItem }
	| { type: "removeItems"; pageIndex: number; removed: Array<{ index: number; item: Item }> }
	| {
			type: "addItems";
			pageIndex: number;
			items: Array<{ index: number; item: Item }>;
			addedAssets?: Record<string, string>;
			label?: string;
	  }
	| {
			type: "replaceItems";
			pageIndex: number;
			prev: Array<{ index: number; item: Item }>;
			next: Array<{ index: number; item: Item }>;
			label?: string;
	  }
	| {
			type: "replacePageItems";
			pageIndex: number;
			prevItems: Item[];
			nextItems: Item[];
			label?: string;
	  }
	| { type: "addPage"; pageIndex: number; page: Page; prevBookmarks?: unknown[]; nextBookmarks?: unknown[] }
	| { type: "deletePage"; pageIndex: number; page: Page; prevBookmarks?: unknown[]; nextBookmarks?: unknown[] }
	| { type: "reorderPage"; fromIndex: number; toIndex: number; prevBookmarks?: unknown[]; nextBookmarks?: unknown[] }
	| {
			type: "setPageStyle";
			target: "page" | "document";
			pageIndex?: number;
			prevStyle?: PageStyle;
			nextStyle?: PageStyle;
			label?: string;
	  }
	| { type: "setFlowXml"; prevFlowXml: string | null; nextFlowXml: string | null; label?: string }
	| { type: "setBookmarks"; prevBookmarks?: unknown[]; nextBookmarks?: unknown[]; label?: string };

function cloneValue<T>(v: T): T {
	return structuredClone(v);
}

function movePage(manifest: Manifest, from: number, to: number): void {
	if (from === to) return;
	if (from < 0 || from >= manifest.pages.length) return;
	if (to < 0 || to >= manifest.pages.length) return;
	const [page] = manifest.pages.splice(from, 1);
	manifest.pages.splice(to, 0, page);
}

function assignStyle(target: { style?: PageStyle }, style: PageStyle | undefined): void {
	if (style === undefined) {
		delete target.style;
	} else {
		target.style = cloneValue(style);
	}
}

export function applyEdit(manifest: Manifest, edit: XNoteEdit): void {
	switch (edit.type) {
		case "addStroke": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			const idx = Math.min(Math.max(0, edit.itemIndex), page.items.length);
			page.items.splice(idx, 0, cloneValue(edit.stroke));
			break;
		}
		case "removeItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			const desc = [...edit.removed].sort((a, b) => b.index - a.index);
			for (const entry of desc) {
				if (entry.index >= 0 && entry.index < page.items.length) {
					page.items.splice(entry.index, 1);
				}
			}
			break;
		}
		case "addItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			const asc = [...edit.items].sort((a, b) => a.index - b.index);
			for (const entry of asc) {
				const idx = Math.min(Math.max(0, entry.index), page.items.length);
				page.items.splice(idx, 0, cloneValue(entry.item));
			}
			break;
		}
		case "replaceItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			for (const entry of edit.next) {
				if (entry.index >= 0 && entry.index < page.items.length) {
					page.items[entry.index] = cloneValue(entry.item);
				}
			}
			break;
		}
		case "replacePageItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			page.items = cloneValue(edit.nextItems);
			break;
		}
		case "addPage": {
			const idx = Math.min(Math.max(0, edit.pageIndex), manifest.pages.length);
			manifest.pages.splice(idx, 0, cloneValue(edit.page));
			if (edit.nextBookmarks !== undefined) {
				manifest.bookmarks = cloneValue(edit.nextBookmarks);
			}
			break;
		}
		case "deletePage": {
			if (manifest.pages.length <= 1) return;
			if (edit.pageIndex >= 0 && edit.pageIndex < manifest.pages.length) {
				manifest.pages.splice(edit.pageIndex, 1);
			}
			if (edit.nextBookmarks !== undefined) {
				manifest.bookmarks = cloneValue(edit.nextBookmarks);
			}
			break;
		}
		case "reorderPage": {
			movePage(manifest, edit.fromIndex, edit.toIndex);
			if (edit.nextBookmarks !== undefined) {
				manifest.bookmarks = cloneValue(edit.nextBookmarks);
			}
			break;
		}
		case "setPageStyle": {
			if (edit.target === "document") {
				assignStyle(manifest, edit.nextStyle);
			} else if (edit.pageIndex !== undefined) {
				const page = manifest.pages[edit.pageIndex];
				if (page) assignStyle(page, edit.nextStyle);
			}
			break;
		}
		case "setFlowXml":
			// Applied to archive.flowXml on the host and doc.flow in the webview.
			break;
		case "setBookmarks":
			if (edit.nextBookmarks === undefined) {
				delete manifest.bookmarks;
			} else {
				manifest.bookmarks = cloneValue(edit.nextBookmarks);
			}
			break;
	}
}

export function revertEdit(manifest: Manifest, edit: XNoteEdit): void {
	switch (edit.type) {
		case "addStroke": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			if (edit.itemIndex >= 0 && edit.itemIndex < page.items.length) {
				page.items.splice(edit.itemIndex, 1);
			}
			break;
		}
		case "removeItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			const asc = [...edit.removed].sort((a, b) => a.index - b.index);
			for (const entry of asc) {
				const idx = Math.min(Math.max(0, entry.index), page.items.length);
				page.items.splice(idx, 0, cloneValue(entry.item));
			}
			break;
		}
		case "addItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			const desc = [...edit.items].sort((a, b) => b.index - a.index);
			for (const entry of desc) {
				if (entry.index >= 0 && entry.index < page.items.length) {
					page.items.splice(entry.index, 1);
				}
			}
			break;
		}
		case "replaceItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			for (const entry of edit.prev) {
				if (entry.index >= 0 && entry.index < page.items.length) {
					page.items[entry.index] = cloneValue(entry.item);
				}
			}
			break;
		}
		case "replacePageItems": {
			const page = manifest.pages[edit.pageIndex];
			if (!page) return;
			page.items = cloneValue(edit.prevItems);
			break;
		}
		case "addPage": {
			if (manifest.pages.length <= 1) return;
			if (edit.pageIndex >= 0 && edit.pageIndex < manifest.pages.length) {
				manifest.pages.splice(edit.pageIndex, 1);
			}
			if (edit.prevBookmarks !== undefined) {
				manifest.bookmarks = cloneValue(edit.prevBookmarks);
			}
			break;
		}
		case "deletePage": {
			const idx = Math.min(Math.max(0, edit.pageIndex), manifest.pages.length);
			manifest.pages.splice(idx, 0, cloneValue(edit.page));
			if (edit.prevBookmarks !== undefined) {
				manifest.bookmarks = cloneValue(edit.prevBookmarks);
			}
			break;
		}
		case "reorderPage": {
			movePage(manifest, edit.toIndex, edit.fromIndex);
			if (edit.prevBookmarks !== undefined) {
				manifest.bookmarks = cloneValue(edit.prevBookmarks);
			}
			break;
		}
		case "setPageStyle": {
			if (edit.target === "document") {
				assignStyle(manifest, edit.prevStyle);
			} else if (edit.pageIndex !== undefined) {
				const page = manifest.pages[edit.pageIndex];
				if (page) assignStyle(page, edit.prevStyle);
			}
			break;
		}
		case "setFlowXml":
			// Reverted on archive.flowXml on the host and doc.flow in the webview.
			break;
		case "setBookmarks":
			if (edit.prevBookmarks === undefined) {
				delete manifest.bookmarks;
			} else {
				manifest.bookmarks = cloneValue(edit.prevBookmarks);
			}
			break;
	}
}

function isBookmarkObject(b: unknown): b is { page: number; [key: string]: unknown } {
	return Boolean(b && typeof b === "object" && "page" in b && typeof (b as { page: unknown }).page === "number");
}

export function shiftBookmarksForInsert(bookmarks: unknown[] | undefined, insertAt: number): unknown[] | undefined {
	if (!bookmarks) return undefined;
	return bookmarks.map((b) => {
		if (!isBookmarkObject(b)) return cloneValue(b);
		if (b.page >= insertAt) return { ...cloneValue(b), page: b.page + 1 };
		return cloneValue(b);
	});
}

export function shiftBookmarksForDelete(bookmarks: unknown[] | undefined, deleteAt: number): unknown[] | undefined {
	if (!bookmarks) return undefined;
	const out: unknown[] = [];
	for (const b of bookmarks) {
		if (!isBookmarkObject(b)) {
			out.push(cloneValue(b));
			continue;
		}
		if (b.page === deleteAt) continue;
		out.push(b.page > deleteAt ? { ...cloneValue(b), page: b.page - 1 } : cloneValue(b));
	}
	return out;
}

export function shiftBookmarksForReorder(
	bookmarks: unknown[] | undefined,
	fromIndex: number,
	toIndex: number,
): unknown[] | undefined {
	if (!bookmarks) return undefined;
	return bookmarks.map((b) => {
		if (!isBookmarkObject(b)) return cloneValue(b);
		const p = b.page;
		if (p === fromIndex) return { ...cloneValue(b), page: toIndex };
		if (fromIndex < toIndex && p > fromIndex && p <= toIndex) return { ...cloneValue(b), page: p - 1 };
		if (fromIndex > toIndex && p >= toIndex && p < fromIndex) return { ...cloneValue(b), page: p + 1 };
		return cloneValue(b);
	});
}

export function createBlankPage(manifest: Manifest): Page {
	const last = manifest.pages[manifest.pages.length - 1];
	const dpi = typeof manifest.dpi === "number" && manifest.dpi > 0 ? manifest.dpi : 150;
	const width = last?.width ?? Math.round((210 / 25.4) * dpi);
	const height = last?.height ?? Math.round((297 / 25.4) * dpi);
	return {
		width,
		height,
		pdf_page: null,
		items: [],
	};
}

function round2(v: number): number {
	return Math.round(v * 100) / 100;
}

function round3(v: number): number {
	return Math.round(v * 1000) / 1000;
}

// Rounds samples to match DocumentCodec / JsonWrite.samplePoint: 0.01 px, 0.001 pressure/width.
export function roundStrokeSamples(samples: number[][], withTime = false): number[][] {
	return samples.map((s) => {
		const x = round2(s[0] ?? 0);
		const y = round2(s[1] ?? 0);
		const p = round3(s.length > 2 ? (s[2] ?? 1) : 1);
		if (!withTime) return [x, y, p];
		const t = Math.round(s.length > 3 ? (s[3] ?? 0) : 0);
		if (s.length > 4 && typeof s[4] === "number" && s[4] > 0) {
			return [x, y, p, t, round3(s[4])];
		}
		return [x, y, p, t];
	});
}

export function getIndexedBookmarks(manifest: Manifest): Array<{ arrayIndex: number; page: number; label: string }> {
	const list = manifest.bookmarks;
	if (!Array.isArray(list)) return [];
	const out: Array<{ arrayIndex: number; page: number; label: string }> = [];
	for (let i = 0; i < list.length; i++) {
		const b = list[i];
		if (isBookmarkObject(b)) {
			out.push({
				arrayIndex: i,
				page: b.page,
				label: typeof b.label === "string" ? b.label : "",
			});
		}
	}
	return out;
}

export function editLabel(edit: XNoteEdit): string {
	switch (edit.type) {
		case "addStroke":
			return "Draw stroke";
		case "removeItems":
			return "Erase ink";
		case "addItems":
			return edit.label ?? "Add item";
		case "replaceItems":
			return edit.label ?? "Update items";
		case "replacePageItems":
			return edit.label ?? "Edit ink";
		case "addPage":
			return "Add page";
		case "deletePage":
			return "Delete page";
		case "reorderPage":
			return "Reorder page";
		case "setPageStyle":
			return edit.label ?? "Change page style";
		case "setFlowXml":
			return edit.label ?? "Edit flowing text";
		case "setBookmarks":
			return edit.label ?? "Update bookmarks";
	}
}
