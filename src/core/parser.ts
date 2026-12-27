import { readXNoteArchive } from "./archive.ts";
import { parseFlowXml } from "./flow.ts";
import type { Manifest, XNoteDocument } from "./types.ts";

const IMAGE_MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
};

function mimeFor(path: string): string {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	return IMAGE_MIME[ext] ?? "application/octet-stream";
}

// Build an XNoteDocument from already-separated manifest, flowXml, and renderable asset bytes.
export function parseXNoteFromParts(
	manifest: Manifest,
	flowXml: string | null,
	assetBytes: Map<string, Uint8Array>,
): XNoteDocument {
	if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.pages)) {
		throw new Error("Not a valid .xnote file: manifest has no pages array.");
	}

	const flow = flowXml ? parseFlowXml(flowXml) : null;
	const assets = new Map<string, Blob>();
	for (const [name, bytes] of assetBytes) {
		// Copy into a fresh buffer so the Blob owns its bytes independently.
		assets.set(name, new Blob([bytes.slice()], { type: mimeFor(name) }));
	}

	return { manifest, assets, flow };
}

// Parse a raw .xnote (ZIP) file into its manifest, decoded image assets and flowing text.
export function parseXNote(data: ArrayBuffer): XNoteDocument {
	const archive = readXNoteArchive(new Uint8Array(data));
	return parseXNoteFromParts(archive.manifest, archive.flowXml, archive.entries);
}
