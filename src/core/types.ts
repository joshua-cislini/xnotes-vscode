import type { TextFlow } from "./flow.ts";
import type { Manifest } from "./manifestTypes.ts";

export * from "./manifestTypes.ts";

// Parsed document: manifest, decoded image assets keyed by their in-zip path, and the flowing text.
export interface XNoteDocument {
	manifest: Manifest;
	assets: Map<string, Blob>;
	flow: TextFlow | null;
}
