import type { XNoteEdit } from "../core/edits.ts";
import type { Manifest } from "../core/manifestTypes.ts";
import { XNoteViewer } from "./viewer.ts";

interface VsCodeApi {
	postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

type HostMessage =
	| {
			type: "load";
			manifest: Manifest;
			flowXml: string | null;
			assets: Record<string, string>;
			renderScale: number;
			fileName?: string;
			canUndo?: boolean;
			canRedo?: boolean;
	  }
	| { type: "applyEdit"; direction: "undo" | "redo"; edit: XNoteEdit; canUndo: boolean; canRedo: boolean }
	| { type: "historyState"; canUndo: boolean; canRedo: boolean }
	| { type: "config"; renderScale: number }
	| { type: "assetData"; asset: string; base64: string | null; error?: string }
	| { type: "error"; message: string };

function decodeBase64Bytes(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

const vscode = acquireVsCodeApi();
const root = document.getElementById("root") ?? document.body;
const pdfWorkerUri = document.body.dataset.pdfWorkerUri ?? "";

const viewer = new XNoteViewer(root, {
	pdfWorkerUri,
	onEdit: (edit) => vscode.postMessage({ type: "edit", edit }),
	onUndo: () => vscode.postMessage({ type: "undo" }),
	onRedo: () => vscode.postMessage({ type: "redo" }),
	onReload: () => vscode.postMessage({ type: "reload" }),
	onRequestAsset: (asset) => vscode.postMessage({ type: "requestAsset", asset }),
	onNotify: (level, message) => vscode.postMessage({ type: "notify", level, message }),
});

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
	const msg = event.data;
	if (!msg || typeof msg !== "object") return;
	switch (msg.type) {
		case "load": {
			const assetMap = new Map<string, Uint8Array>();
			if (msg.assets && typeof msg.assets === "object") {
				for (const [name, b64] of Object.entries(msg.assets)) {
					assetMap.set(name, decodeBase64Bytes(b64));
				}
			}
			void viewer.loadParts(
				msg.manifest,
				msg.flowXml ?? null,
				assetMap,
				msg.renderScale,
				Boolean(msg.canUndo),
				Boolean(msg.canRedo),
			);
			break;
		}
		case "applyEdit":
			void viewer.applyRemoteEdit(msg.direction, msg.edit, msg.canUndo, msg.canRedo);
			break;
		case "historyState":
			viewer.setHistoryState(msg.canUndo, msg.canRedo);
			break;
		case "config":
			void viewer.setRenderScale(msg.renderScale);
			break;
		case "assetData":
			viewer.handleAssetData(msg.asset, msg.base64 ? decodeBase64Bytes(msg.base64) : null, msg.error);
			break;
		case "error":
			viewer.showError(msg.message);
			break;
	}
});

window.addEventListener("unload", () => viewer.dispose());

vscode.postMessage({ type: "ready" });
