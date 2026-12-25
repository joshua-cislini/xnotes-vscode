import * as vscode from "vscode";
import { XNoteEditorProvider } from "./xnoteEditorProvider";

export function activate(context: vscode.ExtensionContext): void {
	context.subscriptions.push(XNoteEditorProvider.register(context));
}

export function deactivate(): void {
	// Nothing to tear down beyond context.subscriptions.
}
