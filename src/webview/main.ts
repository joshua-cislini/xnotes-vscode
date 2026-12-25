import { XNoteViewer } from "./viewer.ts";

interface VsCodeApi {
	postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

type HostMessage =
	| { type: "load"; base64: string; renderScale: number; fileName?: string }
	| { type: "config"; renderScale: number }
	| { type: "error"; message: string };

function decodeBase64(base64: string): ArrayBuffer {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes.buffer;
}

const vscode = acquireVsCodeApi();
const root = document.getElementById("root") ?? document.body;
const pdfWorkerUri = document.body.dataset.pdfWorkerUri ?? "";

const viewer = new XNoteViewer(root, {
	pdfWorkerUri,
	onReload: () => vscode.postMessage({ type: "reload" }),
	onNotify: (level, message) => vscode.postMessage({ type: "notify", level, message }),
});

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
	const msg = event.data;
	if (!msg || typeof msg !== "object") return;
	switch (msg.type) {
		case "load":
			void viewer.load(decodeBase64(msg.base64), msg.renderScale);
			break;
		case "config":
			void viewer.setRenderScale(msg.renderScale);
			break;
		case "error":
			viewer.showError(msg.message);
			break;
	}
});

window.addEventListener("unload", () => viewer.dispose());

vscode.postMessage({ type: "ready" });
