import * as vscode from "vscode";
import { writeXNoteArchive } from "./core/archive.ts";
import { createBlankXNoteArchive, type PageOrientation, type PageSizeId } from "./core/noteFactory.ts";
import type { Rgba } from "./core/manifestTypes.ts";
import { XNoteEditorProvider } from "./xnoteEditorProvider";

const SIZE_OPTIONS: Array<{ label: string; description: string; size: PageSizeId; orientation: PageOrientation }> = [
	{ label: "A4 Portrait", description: "210 × 297 mm", size: "a4", orientation: "portrait" },
	{ label: "A4 Landscape", description: "297 × 210 mm", size: "a4", orientation: "landscape" },
	{ label: "Letter Portrait", description: "8.5 × 11 in", size: "letter", orientation: "portrait" },
	{ label: "A5 Portrait", description: "148 × 210 mm", size: "a5", orientation: "portrait" },
	{ label: "Slide 16:9", description: "338.7 × 190.5 mm", size: "slide_16_9", orientation: "landscape" },
	{ label: "Slide 4:3", description: "254 × 190.5 mm", size: "slide_4_3", orientation: "landscape" },
];

const STYLE_OPTIONS: Array<{
	label: string;
	pattern: "none" | "lines" | "grid" | "dots";
	pageColor: Rgba;
	patternColor?: Rgba;
}> = [
	{ label: "Blank (Light)", pattern: "none", pageColor: [255, 255, 255, 255] },
	{ label: "Ruled Lines", pattern: "lines", pageColor: [255, 255, 255, 255], patternColor: [150, 150, 150, 128] },
	{ label: "Grid", pattern: "grid", pageColor: [255, 255, 255, 255], patternColor: [150, 150, 150, 128] },
	{ label: "Dots", pattern: "dots", pageColor: [255, 255, 255, 255], patternColor: [140, 140, 140, 140] },
	{ label: "Dark Blank", pattern: "none", pageColor: [26, 27, 33, 255] },
	{ label: "Dark Grid", pattern: "grid", pageColor: [26, 27, 33, 255], patternColor: [120, 126, 148, 90] },
];

async function createNewNoteCommand(): Promise<void> {
	const pickedSize = await vscode.window.showQuickPick(SIZE_OPTIONS, {
		title: "New xnotes Blank Note — Page Size",
		placeHolder: "Choose page size and orientation",
	});
	if (!pickedSize) return;

	const pickedStyle = await vscode.window.showQuickPick(STYLE_OPTIONS, {
		title: "New xnotes Blank Note — Paper Style",
		placeHolder: "Choose paper background style",
	});
	if (!pickedStyle) return;

	const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
	const defaultUri = firstFolder ? vscode.Uri.joinPath(firstFolder, "untitled.xnote") : undefined;
	const targetUri = await vscode.window.showSaveDialog({
		defaultUri,
		saveLabel: "Create Note",
		filters: {
			"xnotes Notebook": ["xnote"],
		},
	});
	if (!targetUri) return;

	const archive = createBlankXNoteArchive({
		size: pickedSize.size,
		orientation: pickedSize.orientation,
		pattern: pickedStyle.pattern,
		pageColor: pickedStyle.pageColor,
		patternColor: pickedStyle.patternColor,
	});
	const bytes = writeXNoteArchive(archive);
	await vscode.workspace.fs.writeFile(targetUri, bytes);
	await vscode.commands.executeCommand("vscode.openWith", targetUri, XNoteEditorProvider.viewType);
}

export function activate(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		XNoteEditorProvider.register(context),
		vscode.commands.registerCommand("xnotes.newNote", createNewNoteCommand),
	);
}

export function deactivate(): void {
	// Nothing to tear down beyond context.subscriptions.
}
