import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";

const CONFIG_SECTION = "xnotes";
const RENDER_SCALE_KEY = "renderScale";
const RELOAD_DEBOUNCE_MS = 250;

class XNoteCustomDocument implements vscode.CustomDocument {
	readonly uri: vscode.Uri;

	constructor(uri: vscode.Uri) {
		this.uri = uri;
	}

	dispose(): void {
		// Nothing to clean up for read-only documents.
	}
}

type WebviewMessage =
	| { type: "ready" }
	| { type: "reload" }
	| { type: "notify"; level?: "warning" | "error"; message?: string };

function getRenderScale(): number {
	const raw = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>(RENDER_SCALE_KEY, 1);
	if (typeof raw !== "number" || !Number.isFinite(raw)) return 1;
	return Math.min(3, Math.max(1, Math.round(raw)));
}

export class XNoteEditorProvider implements vscode.CustomReadonlyEditorProvider<XNoteCustomDocument> {
	static readonly viewType = "xnotes.viewer";

	private readonly extensionUri: vscode.Uri;

	constructor(extensionUri: vscode.Uri) {
		this.extensionUri = extensionUri;
	}

	static register(context: vscode.ExtensionContext): vscode.Disposable {
		const provider = new XNoteEditorProvider(context.extensionUri);
		return vscode.window.registerCustomEditorProvider(XNoteEditorProvider.viewType, provider, {
			webviewOptions: {
				retainContextWhenHidden: true,
			},
			supportsMultipleEditorsPerDocument: false,
		});
	}

	openCustomDocument(uri: vscode.Uri): XNoteCustomDocument {
		return new XNoteCustomDocument(uri);
	}

	resolveCustomEditor(document: XNoteCustomDocument, webviewPanel: vscode.WebviewPanel): void {
		const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
		const webview = webviewPanel.webview;
		webview.options = {
			enableScripts: true,
			localResourceRoots: [webviewRoot],
		};

		webview.html = this.getHtmlForWebview(webview, webviewRoot);

		let disposed = false;
		const sendDocument = async () => {
			try {
				const bytes = await vscode.workspace.fs.readFile(document.uri);
				if (disposed) return;
				const base64 = Buffer.from(bytes).toString("base64");
				await webview.postMessage({
					type: "load",
					base64,
					renderScale: getRenderScale(),
					fileName: path.basename(document.uri.path),
				});
			} catch (err) {
				if (disposed) return;
				const message = `Could not read file: ${err instanceof Error ? err.message : String(err)}`;
				await webview.postMessage({ type: "error", message });
			}
		};

		const disposables: vscode.Disposable[] = [];

		disposables.push(
			webview.onDidReceiveMessage((msg: WebviewMessage) => {
				if (!msg || typeof msg !== "object") return;
				switch (msg.type) {
					case "ready":
					case "reload":
						void sendDocument();
						break;
					case "notify":
						if (typeof msg.message === "string" && msg.message.length > 0) {
							if (msg.level === "error") {
								void vscode.window.showErrorMessage(msg.message);
							} else {
								void vscode.window.showWarningMessage(msg.message);
							}
						}
						break;
				}
			}),
		);

		disposables.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration(`${CONFIG_SECTION}.${RENDER_SCALE_KEY}`)) {
					void webview.postMessage({
						type: "config",
						renderScale: getRenderScale(),
					});
				}
			}),
		);

		let reloadTimer: NodeJS.Timeout | undefined;
		if (document.uri.scheme === "file") {
			const fsPath = document.uri.fsPath;
			const pattern = new vscode.RelativePattern(vscode.Uri.file(path.dirname(fsPath)), path.basename(fsPath));
			const watcher = vscode.workspace.createFileSystemWatcher(pattern);
			const scheduleReload = () => {
				if (reloadTimer) clearTimeout(reloadTimer);
				reloadTimer = setTimeout(() => {
					reloadTimer = undefined;
					if (!disposed) void sendDocument();
				}, RELOAD_DEBOUNCE_MS);
			};
			disposables.push(
				watcher,
				watcher.onDidChange(scheduleReload),
				watcher.onDidCreate(scheduleReload),
			);
		}

		webviewPanel.onDidDispose(() => {
			disposed = true;
			if (reloadTimer) {
				clearTimeout(reloadTimer);
				reloadTimer = undefined;
			}
			for (const d of disposables) d.dispose();
		});
	}

	private getHtmlForWebview(webview: vscode.Webview, webviewRoot: vscode.Uri): string {
		const nonce = crypto.randomBytes(16).toString("base64");
		const cspSource = webview.cspSource;

		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "main.js"));
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "styles.css"));
		const katexStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "katex", "katex.min.css"));
		const pdfWorkerUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "pdf.worker.min.mjs"));

		const csp = [
			"default-src 'none'",
			`img-src ${cspSource} blob: data:`,
			`font-src ${cspSource} data: blob:`,
			`style-src ${cspSource} 'unsafe-inline'`,
			`script-src 'nonce-${nonce}'`,
			`worker-src ${cspSource} blob:`,
			`connect-src ${cspSource}`,
		].join("; ");

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="${csp}">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>xnotes Viewer</title>
	<link rel="stylesheet" href="${katexStyleUri}">
	<link rel="stylesheet" href="${styleUri}">
</head>
<body data-pdf-worker-uri="${pdfWorkerUri}">
	<div id="root"></div>
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}
