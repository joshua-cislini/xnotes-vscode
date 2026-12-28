import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import {
	collectRenderAssetNames,
	readXNoteArchive,
	writeXNoteArchive,
	type XNoteArchive,
} from "./core/archive.ts";
import { applyEdit, editLabel, revertEdit, type XNoteEdit } from "./core/edits.ts";
import type { Manifest } from "./core/manifestTypes.ts";

const CONFIG_SECTION = "xnotes";
const RENDER_SCALE_KEY = "renderScale";
const RELOAD_DEBOUNCE_MS = 250;
const SELF_WRITE_SUPPRESS_MS = 1000;
const DIRTY_WARN_COOLDOWN_MS = 10000;

function isAssetReferenced(manifest: Manifest, assetName: string): boolean {
	const norm = assetName.replace(/\\/g, "/");
	if (manifest.has_pdf && norm === "assets/source.pdf") return true;
	for (const page of manifest.pages) {
		if (!Array.isArray(page.items)) continue;
		for (const item of page.items) {
			if (item && (item.kind === "image" || item.kind === "audio") && typeof item.asset === "string") {
				if (item.asset.replace(/\\/g, "/") === norm) return true;
			}
		}
	}
	return false;
}

export class XNoteCustomDocument implements vscode.CustomDocument {
	readonly uri: vscode.Uri;
	private _archive: XNoteArchive;
	private _edits: XNoteEdit[] = [];
	private _cursor = 0;
	private _savedCursor = 0;
	private _inFlightSaves = 0;
	private _suppressWatcherUntil = 0;

	private constructor(uri: vscode.Uri, archive: XNoteArchive) {
		this.uri = uri;
		this._archive = archive;
	}

	static async create(uri: vscode.Uri, backupId: string | undefined): Promise<XNoteCustomDocument> {
		const source = backupId ? vscode.Uri.parse(backupId) : uri;
		const bytes = await vscode.workspace.fs.readFile(source);
		const archive = readXNoteArchive(bytes);
		const doc = new XNoteCustomDocument(uri, archive);
		if (backupId) {
			// Restored from hot-exit backup: mark dirty until explicitly saved.
			doc._savedCursor = -1;
		}
		return doc;
	}

	get archive(): XNoteArchive {
		return this._archive;
	}

	get isDirty(): boolean {
		return this._cursor !== this._savedCursor;
	}

	get canUndo(): boolean {
		return this._cursor > 0;
	}

	get canRedo(): boolean {
		return this._cursor < this._edits.length;
	}

	get isSuppressingWatcher(): boolean {
		return this._inFlightSaves > 0 || Date.now() < this._suppressWatcherUntil;
	}

	private addAssetsFromEdit(edit: XNoteEdit): void {
		if (edit.type !== "addItems" || !edit.addedAssets) return;
		for (const [name, b64] of Object.entries(edit.addedAssets)) {
			if (typeof b64 !== "string") continue;
			this._archive.entries.set(name, new Uint8Array(Buffer.from(b64, "base64")));
		}
	}

	private pruneAssetsFromEdit(edit: XNoteEdit): void {
		if (edit.type !== "addItems" || !edit.addedAssets) return;
		for (const name of Object.keys(edit.addedAssets)) {
			if (!isAssetReferenced(this._archive.manifest, name)) {
				this._archive.entries.delete(name);
			}
		}
	}

	applyNewEdit(edit: XNoteEdit): void {
		applyEdit(this._archive.manifest, edit);
		this.addAssetsFromEdit(edit);
		if (edit.type === "setFlowXml") {
			this._archive.flowXml = edit.nextFlowXml;
		}
		this._edits.length = this._cursor;
		this._edits.push(edit);
		this._cursor++;
		if (this._savedCursor > this._cursor - 1) {
			// Saved state was on the discarded redo branch.
			this._savedCursor = -1;
		}
	}

	undoEdit(edit: XNoteEdit): void {
		revertEdit(this._archive.manifest, edit);
		this.pruneAssetsFromEdit(edit);
		if (edit.type === "setFlowXml") {
			this._archive.flowXml = edit.prevFlowXml;
		}
		this._cursor = Math.max(0, this._cursor - 1);
	}

	redoEdit(edit: XNoteEdit): void {
		applyEdit(this._archive.manifest, edit);
		this.addAssetsFromEdit(edit);
		if (edit.type === "setFlowXml") {
			this._archive.flowXml = edit.nextFlowXml;
		}
		this._cursor = Math.min(this._edits.length, this._cursor + 1);
	}

	async save(cancellation: vscode.CancellationToken): Promise<void> {
		const savedAt = this._cursor;
		await this.saveAs(this.uri, cancellation);
		if (!cancellation.isCancellationRequested) {
			this._savedCursor = savedAt;
		}
	}

	async saveAs(targetResource: vscode.Uri, cancellation: vscode.CancellationToken): Promise<void> {
		const bytes = writeXNoteArchive(this._archive);
		if (cancellation.isCancellationRequested) return;
		const isSelf = targetResource.toString() === this.uri.toString();
		if (isSelf) this._inFlightSaves++;
		try {
			await vscode.workspace.fs.writeFile(targetResource, bytes);
		} finally {
			if (isSelf) {
				this._inFlightSaves = Math.max(0, this._inFlightSaves - 1);
				this._suppressWatcherUntil = Date.now() + SELF_WRITE_SUPPRESS_MS;
			}
		}
	}

	async revert(cancellation?: vscode.CancellationToken): Promise<void> {
		const bytes = await vscode.workspace.fs.readFile(this.uri);
		if (cancellation?.isCancellationRequested) return;
		this._archive = readXNoteArchive(bytes);
		this._edits = [];
		this._cursor = 0;
		this._savedCursor = 0;
	}

	async backup(destination: vscode.Uri, cancellation: vscode.CancellationToken): Promise<vscode.CustomDocumentBackup> {
		const bytes = writeXNoteArchive(this._archive);
		if (!cancellation.isCancellationRequested) {
			await vscode.workspace.fs.writeFile(destination, bytes);
		}
		return {
			id: destination.toString(),
			delete: async () => {
				try {
					await vscode.workspace.fs.delete(destination);
				} catch {
					// Ignore cleanup errors for backups that were already removed.
				}
			},
		};
	}

	dispose(): void {
		// Nothing to clean up beyond releasing references.
	}
}

type WebviewMessage =
	| { type: "ready" }
	| { type: "reload" }
	| { type: "edit"; edit: XNoteEdit }
	| { type: "undo" }
	| { type: "redo" }
	| { type: "requestAsset"; asset: string }
	| { type: "notify"; level?: "warning" | "error"; message?: string };

function isNonNegativeInt(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isValidEdit(v: unknown): v is XNoteEdit {
	if (!v || typeof v !== "object") return false;
	const e = v as Record<string, unknown>;
	switch (e.type) {
		case "addStroke":
			return (
				isNonNegativeInt(e.pageIndex) &&
				typeof e.itemIndex === "number" &&
				Boolean(e.stroke && typeof e.stroke === "object")
			);
		case "removeItems":
			return isNonNegativeInt(e.pageIndex) && Array.isArray(e.removed);
		case "addItems":
			return isNonNegativeInt(e.pageIndex) && Array.isArray(e.items);
		case "replaceItems":
			return isNonNegativeInt(e.pageIndex) && Array.isArray(e.prev) && Array.isArray(e.next);
		case "replacePageItems":
			return isNonNegativeInt(e.pageIndex) && Array.isArray(e.prevItems) && Array.isArray(e.nextItems);
		case "addPage":
		case "deletePage":
			return isNonNegativeInt(e.pageIndex) && Boolean(e.page && typeof e.page === "object");
		case "reorderPage":
			return isNonNegativeInt(e.fromIndex) && isNonNegativeInt(e.toIndex);
		case "setPageStyle":
			if (e.target === "document") return true;
			return e.target === "page" && isNonNegativeInt(e.pageIndex);
		case "setFlowXml":
			return (
				(e.prevFlowXml === null || typeof e.prevFlowXml === "string") &&
				(e.nextFlowXml === null || typeof e.nextFlowXml === "string")
			);
		case "setBookmarks":
			return (
				(e.prevBookmarks === undefined || Array.isArray(e.prevBookmarks)) &&
				(e.nextBookmarks === undefined || Array.isArray(e.nextBookmarks))
			);
		default:
			return false;
	}
}

function getRenderScale(): number {
	const raw = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>(RENDER_SCALE_KEY, 1);
	if (typeof raw !== "number" || !Number.isFinite(raw)) return 1;
	return Math.min(3, Math.max(1, Math.round(raw)));
}

export class XNoteEditorProvider implements vscode.CustomEditorProvider<XNoteCustomDocument> {
	static readonly viewType = "xnotes.viewer";

	private readonly extensionUri: vscode.Uri;
	private readonly _onDidChangeCustomDocument = new vscode.EventEmitter<
		vscode.CustomDocumentEditEvent<XNoteCustomDocument>
	>();
	readonly onDidChangeCustomDocument = this._onDidChangeCustomDocument.event;

	private readonly webviews = new Map<XNoteCustomDocument, vscode.Webview>();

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

	async openCustomDocument(
		uri: vscode.Uri,
		openContext: vscode.CustomDocumentOpenContext,
		_token: vscode.CancellationToken,
	): Promise<XNoteCustomDocument> {
		return XNoteCustomDocument.create(uri, openContext.backupId);
	}

	async saveCustomDocument(document: XNoteCustomDocument, cancellation: vscode.CancellationToken): Promise<void> {
		await document.save(cancellation);
	}

	async saveCustomDocumentAs(
		document: XNoteCustomDocument,
		destination: vscode.Uri,
		cancellation: vscode.CancellationToken,
	): Promise<void> {
		await document.saveAs(destination, cancellation);
	}

	async revertCustomDocument(document: XNoteCustomDocument, cancellation: vscode.CancellationToken): Promise<void> {
		await document.revert(cancellation);
		const webview = this.webviews.get(document);
		if (webview) {
			await this.sendDocument(document, webview);
		}
	}

	async backupCustomDocument(
		document: XNoteCustomDocument,
		context: vscode.CustomDocumentBackupContext,
		cancellation: vscode.CancellationToken,
	): Promise<vscode.CustomDocumentBackup> {
		return document.backup(context.destination, cancellation);
	}

	private async sendDocument(document: XNoteCustomDocument, webview: vscode.Webview): Promise<void> {
		try {
			const archive = document.archive;
			const needed = collectRenderAssetNames(archive.manifest);
			const assets: Record<string, string> = {};
			for (const [name, bytes] of archive.entries) {
				if (needed.has(name) || needed.has(name.replace(/\\/g, "/"))) {
					assets[name] = Buffer.from(bytes).toString("base64");
				}
			}
			await webview.postMessage({
				type: "load",
				manifest: archive.manifest,
				flowXml: archive.flowXml,
				assets,
				renderScale: getRenderScale(),
				fileName: path.basename(document.uri.path),
				canUndo: document.canUndo,
				canRedo: document.canRedo,
			});
		} catch (err) {
			const message = `Could not load document: ${err instanceof Error ? err.message : String(err)}`;
			await webview.postMessage({ type: "error", message });
		}
	}

	resolveCustomEditor(document: XNoteCustomDocument, webviewPanel: vscode.WebviewPanel): void {
		const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
		const webview = webviewPanel.webview;
		webview.options = {
			enableScripts: true,
			localResourceRoots: [webviewRoot],
		};

		webview.html = this.getHtmlForWebview(webview, webviewRoot);
		this.webviews.set(document, webview);

		let disposed = false;
		let lastDirtyWarnAt = 0;

		const safeSendDocument = async () => {
			if (disposed) return;
			await this.sendDocument(document, webview);
		};

		const postApplyEdit = (direction: "undo" | "redo", edit: XNoteEdit) => {
			if (disposed) return;
			void webview.postMessage({
				type: "applyEdit",
				direction,
				edit,
				canUndo: document.canUndo,
				canRedo: document.canRedo,
			});
		};

		const disposables: vscode.Disposable[] = [];

		disposables.push(
			webview.onDidReceiveMessage((msg: WebviewMessage) => {
				if (!msg || typeof msg !== "object") return;
				switch (msg.type) {
					case "ready":
						void safeSendDocument();
						break;
					case "reload":
						void (async () => {
							if (document.isDirty) {
								const choice = await vscode.window.showWarningMessage(
									"Discard unsaved changes and reload from disk?",
									{ modal: true },
									"Discard & Reload",
								);
								if (choice !== "Discard & Reload" || disposed) return;
							}
							try {
								await document.revert();
								await safeSendDocument();
							} catch (err) {
								const message = `Could not reload file: ${err instanceof Error ? err.message : String(err)}`;
								if (!disposed) await webview.postMessage({ type: "error", message });
							}
						})();
						break;
					case "edit": {
						if (!isValidEdit(msg.edit)) return;
						const edit = msg.edit;
						document.applyNewEdit(edit);
						this._onDidChangeCustomDocument.fire({
							document,
							label: editLabel(edit),
							undo: () => {
								document.undoEdit(edit);
								postApplyEdit("undo", edit);
							},
							redo: () => {
								document.redoEdit(edit);
								postApplyEdit("redo", edit);
							},
						});
						if (!disposed) {
							void webview.postMessage({
								type: "historyState",
								canUndo: document.canUndo,
								canRedo: document.canRedo,
							});
						}
						break;
					}
					case "undo":
						void vscode.commands.executeCommand("undo");
						break;
					case "redo":
						void vscode.commands.executeCommand("redo");
						break;
					case "requestAsset": {
						if (typeof msg.asset !== "string" || msg.asset.length === 0) break;
						const norm = msg.asset.replace(/\\/g, "/");
						const bytes = document.archive.entries.get(msg.asset) ?? document.archive.entries.get(norm);
						if (!disposed) {
							void webview.postMessage({
								type: "assetData",
								asset: msg.asset,
								base64: bytes ? Buffer.from(bytes).toString("base64") : null,
								...(bytes ? {} : { error: `Asset not found: ${msg.asset}` }),
							});
						}
						break;
					}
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
					if (disposed || document.isSuppressingWatcher) return;
					if (document.isDirty) {
						const now = Date.now();
						if (now - lastDirtyWarnAt > DIRTY_WARN_COOLDOWN_MS) {
							lastDirtyWarnAt = now;
							void vscode.window.showWarningMessage(
								"The .xnote file changed on disk while you have unsaved edits. Save to overwrite or click Reload to discard local changes.",
							);
						}
						return;
					}
					void (async () => {
						try {
							await document.revert();
							await safeSendDocument();
						} catch (err) {
							const message = `Could not reload file: ${err instanceof Error ? err.message : String(err)}`;
							if (!disposed) await webview.postMessage({ type: "error", message });
						}
					})();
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
			this.webviews.delete(document);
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
			`media-src ${cspSource} blob: data:`,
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
	<title>xnotes Editor</title>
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
