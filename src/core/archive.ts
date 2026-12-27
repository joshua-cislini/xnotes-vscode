import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import type { Manifest } from "./manifestTypes.ts";

// Lossless .xnote ZIP codec compatible with xnotes-android and Sponka.
// Zero DOM dependencies so both the Node extension host and browser webview can share it.

export interface XNoteArchive {
	manifest: Manifest;
	flowXml: string | null;
	/** Every ZIP entry other than manifest.json and flow.xml, preserving exact bytes & order. */
	entries: Map<string, Uint8Array>;
}

export function readXNoteArchive(data: Uint8Array): XNoteArchive {
	const files = unzipSync(data);

	const manifestBytes = files["manifest.json"];
	if (!manifestBytes) {
		throw new Error("Not a valid .xnote file: manifest.json is missing.");
	}

	let manifest: Manifest;
	try {
		manifest = JSON.parse(strFromU8(manifestBytes)) as Manifest;
	} catch (e) {
		throw new Error(`Could not parse manifest.json: ${(e as Error).message}`);
	}

	if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.pages)) {
		throw new Error("Not a valid .xnote file: manifest has no pages array.");
	}

	const flowBytes = files["flow.xml"];
	const flowXml = flowBytes ? strFromU8(flowBytes) : null;

	const entries = new Map<string, Uint8Array>();
	for (const [name, bytes] of Object.entries(files)) {
		if (name === "manifest.json" || name === "flow.xml" || name.endsWith("/")) continue;
		// Copy into an independent buffer so callers own the bytes cleanly.
		entries.set(name, bytes.slice());
	}

	return { manifest, flowXml, entries };
}

// Writes entries in DocumentCodec.kt / ZipTail.kt order:
// 1. assets/* STORED (level 0)
// 2. flow.xml DEFLATED (level 1)
// 3. other entries (templates/*, markups.xfdf, unknown) DEFLATED (level 1)
// 4. manifest.json LAST, DEFLATED (level 1)
export function writeXNoteArchive(archive: XNoteArchive): Uint8Array {
	const files: Zippable = {};

	for (const [name, bytes] of archive.entries) {
		if (name.startsWith("assets/")) {
			files[name] = [bytes, { level: 0 }];
		}
	}

	if (archive.flowXml !== null) {
		files["flow.xml"] = [strToU8(archive.flowXml), { level: 1 }];
	}

	for (const [name, bytes] of archive.entries) {
		if (!name.startsWith("assets/") && name !== "manifest.json" && name !== "flow.xml") {
			files[name] = [bytes, { level: 1 }];
		}
	}

	files["manifest.json"] = [strToU8(JSON.stringify(archive.manifest)), { level: 1 }];

	return zipSync(files);
}

// Collect the ZIP asset paths the webview needs to render a document (images + source PDF).
export function collectRenderAssetNames(manifest: Manifest): Set<string> {
	const names = new Set<string>();
	for (const page of manifest.pages) {
		if (!Array.isArray(page.items)) continue;
		for (const item of page.items) {
			if (item && item.kind === "image" && typeof item.asset === "string" && item.asset.length > 0) {
				names.add(item.asset);
				names.add(item.asset.replace(/\\/g, "/"));
			}
		}
	}
	if (manifest.has_pdf) {
		names.add("assets/source.pdf");
	}
	return names;
}

// Allocate the lowest unused assets/image-NNN.<ext> path across the archive and manifest.
export function nextImageAssetName(
	manifest: Manifest,
	existingKeys: Iterable<string>,
	ext: string,
): string {
	const used = new Set<string>();
	for (const k of existingKeys) {
		used.add(k.replace(/\\/g, "/"));
	}
	for (const page of manifest.pages) {
		if (!Array.isArray(page.items)) continue;
		for (const item of page.items) {
			if (item && item.kind === "image" && typeof item.asset === "string") {
				used.add(item.asset.replace(/\\/g, "/"));
			}
		}
	}
	const raw = ext.toLowerCase().replace(/^\./, "");
	const cleanExt = raw === "jpeg" ? "jpg" : raw === "png" || raw === "jpg" || raw === "webp" || raw === "gif" ? raw : "png";
	const usedNumbers = new Set<number>();
	for (const name of used) {
		const m = /^assets\/image-(\d+)\.[^/]+$/.exec(name);
		if (m) usedNumbers.add(parseInt(m[1], 10));
	}
	let idx = 0;
	while (usedNumbers.has(idx)) idx++;
	return `assets/image-${String(idx).padStart(3, "0")}.${cleanExt}`;
}
