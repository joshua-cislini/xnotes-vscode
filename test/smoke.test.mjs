import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";

const root = path.resolve(import.meta.dirname, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xnotes-vscode-test-"));

async function bundleAndImport(entryRel, outName) {
	const outFile = path.join(tmpDir, outName);
	await esbuild.build({
		entryPoints: [path.join(root, entryRel)],
		bundle: true,
		outfile: outFile,
		format: "esm",
		platform: "node",
		target: "node18",
		external: ["katex", "pdfjs-dist"],
	});
	return import(pathToFileURL(outFile).href);
}

// Parse local file headers directly from a ZIP buffer to verify entry order and compression method.
function readZipLocalHeaders(u8) {
	const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const headers = [];
	let off = 0;
	while (off + 30 <= u8.byteLength) {
		const sig = view.getUint32(off, true);
		if (sig !== 0x04034b50) break;
		const method = view.getUint16(off + 8, true);
		const compSize = view.getUint32(off + 18, true);
		const nameLen = view.getUint16(off + 26, true);
		const extraLen = view.getUint16(off + 28, true);
		const name = strFromU8(u8.subarray(off + 30, off + 30 + nameLen));
		headers.push({ name, method, compSize });
		off = off + 30 + nameLen + extraLen + compSize;
	}
	return headers;
}

class MockEventEmitter {
	constructor() {
		this._listeners = [];
		this.event = (listener) => {
			this._listeners.push(listener);
			return {
				dispose: () => {
					const i = this._listeners.indexOf(listener);
					if (i >= 0) this._listeners.splice(i, 1);
				},
			};
		};
	}
	fire(data) {
		for (const l of [...this._listeners]) l(data);
	}
	dispose() {
		this._listeners = [];
	}
}

try {
	// 1. Verify dist/ output exists and is non-empty
	console.log("1. Checking dist/ build artifacts...");
	const requiredFiles = [
		"dist/extension.js",
		"dist/webview/main.js",
		"dist/webview/styles.css",
		"dist/webview/pdf.worker.min.mjs",
		"dist/webview/katex/katex.min.css",
	];
	for (const rel of requiredFiles) {
		const full = path.join(root, rel);
		assert.ok(fs.existsSync(full), `Missing build artifact: ${rel}`);
		assert.ok(fs.statSync(full).size > 0, `Empty build artifact: ${rel}`);
	}
	const fontsDir = path.join(root, "dist/webview/katex/fonts");
	const woff2Fonts = fs.readdirSync(fontsDir).filter((f) => f.endsWith(".woff2"));
	assert.ok(woff2Fonts.length >= 10, `Expected KaTeX woff2 fonts, found ${woff2Fonts.length}`);
	console.log(`   OK (${requiredFiles.length} core artifacts + ${woff2Fonts.length} KaTeX fonts)`);

	// 2. Test parseXNote with synthetic .xnote ZIP (manifest + PNG asset)
	console.log("2. Testing parseXNote()...");
	const { parseXNote } = await bundleAndImport("src/core/parser.ts", "parser.mjs");
	const manifest = {
		format: "xnote",
		version: 1,
		writer: 70,
		dpi: 150,
		style: {
			page_color: [255, 255, 255, 255],
			pattern: "grid",
			spacing: 48,
			pattern_color: [180, 180, 180, 128],
		},
		pages: [
			{
				width: 1240,
				height: 1754,
				pdf_page: null,
				items: [
					{
						kind: "image",
						asset: "assets/image-000.png",
						rect: [10, 10, 100, 100],
						src_w: 1,
						src_h: 1,
						angle: 0,
					},
				],
			},
		],
	};
	const png1x1 = Uint8Array.from(
		Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
	);
	const zipped = zipSync({
		"manifest.json": strToU8(JSON.stringify(manifest)),
		"assets/image-000.png": png1x1,
	});
	const ab = zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);
	const doc = parseXNote(ab);
	assert.equal(doc.manifest.format, "xnote");
	assert.equal(doc.manifest.pages.length, 1);
	assert.equal(doc.flow, null);
	assert.ok(doc.assets.has("assets/image-000.png"), "PNG asset should be extracted");
	assert.equal(doc.assets.get("assets/image-000.png").type, "image/png");
	console.log("   OK");

	// 3. Test buildStrokeGeometry across all stroke tools
	console.log("3. Testing buildStrokeGeometry() across tools...");
	const { buildStrokeGeometry } = await bundleAndImport("src/core/strokeEngine.ts", "strokeEngine.mjs");
	const samplePath = [
		[0, 0, 0.2, 0],
		[10, 4, 0.5, 10],
		[20, 12, 0.8, 22],
		[35, 18, 0.9, 36],
		[50, 20, 0.4, 52],
	];
	for (const tool of ["pen", "calligraphy", "speed", "taper", "dashed", "highlighter"]) {
		const geom = buildStrokeGeometry({
			kind: "stroke",
			tool,
			config: {
				base_width: 4,
				pressure_enabled: true,
				pressure_min_factor: 0.3,
				direction_strength: tool === "calligraphy" ? 0.6 : 0,
				rgba: [20, 20, 20, 255],
			},
			samples: samplePath,
		});
		assert.equal(geom.halfWidths.length, samplePath.length, `${tool}: halfWidths length mismatch`);
		assert.equal(geom.centerline.length, samplePath.length * 2, `${tool}: centerline length mismatch`);
		for (const hw of geom.halfWidths) {
			assert.ok(Number.isFinite(hw) && hw >= 0, `${tool}: invalid halfWidth ${hw}`);
		}
	}
	console.log("   OK");

	// 4. Test resolvePageStyle for pre-67 and post-67 writers
	console.log("4. Testing resolvePageStyle()...");
	const { resolvePageStyle } = await bundleAndImport("src/core/renderer.ts", "renderer.mjs");
	const noteStyle = {
		page_color: [255, 255, 255, 255],
		pattern: "grid",
		spacing: 64,
		pattern_color: [100, 100, 100, 128],
	};
	const pageOverride = { pattern: "lines" };
	const legacy = resolvePageStyle(noteStyle, pageOverride, 66);
	assert.equal(legacy.spacing, 64, "Pre-67 writer should inherit spacing between built-in patterns");
	assert.deepEqual(legacy.pattern_color, [100, 100, 100, 128], "Pre-67 writer should inherit pattern_color");
	const modern = resolvePageStyle(noteStyle, pageOverride, 67);
	assert.equal(modern.spacing, undefined, "Writer >= 67 should not inherit spacing for different template");
	assert.equal(modern.pattern_color, undefined, "Writer >= 67 should not inherit pattern_color for different template");
	assert.deepEqual(modern.page_color, [255, 255, 255, 255], "Writer >= 67 should still inherit page_color");
	const sameTemplate = resolvePageStyle(noteStyle, { pattern: "grid" }, 67);
	assert.equal(sameTemplate.spacing, 64, "Same template should inherit spacing");
	console.log("   OK");

	// 5. Verify dist/extension.js activates and registers xnotes.viewer cleanly with mocked vscode
	console.log("5. Testing dist/extension.js activation...");
	const registered = [];
	const mockVscodeBase = {
		EventEmitter: MockEventEmitter,
		window: {
			registerCustomEditorProvider(viewType, provider, options) {
				registered.push({ viewType, provider, options });
				return { dispose() {} };
			},
			showWarningMessage: async () => undefined,
			showErrorMessage: async () => undefined,
		},
		workspace: {
			fs: {
				readFile: async () => new Uint8Array(),
				writeFile: async () => {},
				delete: async () => {},
			},
			getConfiguration: () => ({ get: (_k, d) => d }),
			onDidChangeConfiguration: () => ({ dispose() {} }),
			createFileSystemWatcher: () => ({
				onDidChange: () => ({ dispose() {} }),
				onDidCreate: () => ({ dispose() {} }),
				dispose() {},
			}),
		},
		commands: {
			executeCommand: async () => {},
		},
		Uri: {
			joinPath: (base, ...segs) => ({
				fsPath: path.join(base.fsPath, ...segs),
				path: path.posix.join(base.path, ...segs),
				scheme: "file",
				toString() {
					return `file://${this.path}`;
				},
			}),
			file: (p) => ({
				fsPath: p,
				path: p.replace(/\\/g, "/"),
				scheme: "file",
				toString() {
					return `file://${this.path}`;
				},
			}),
			parse: (s) => {
				const p = s.replace(/^file:\/\//, "");
				return {
					fsPath: p,
					path: p,
					scheme: "file",
					toString() {
						return s;
					},
				};
			},
		},
		RelativePattern: class RelativePattern {
			constructor(base, pattern) {
				this.base = base;
				this.pattern = pattern;
			}
		},
	};

	const origLoad = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return mockVscodeBase;
		return origLoad.call(this, request, parent, isMain);
	};
	try {
		const extPath = path.join(root, "dist/extension.js");
		const require = Module.createRequire(import.meta.url);
		const ext = require(extPath);
		assert.equal(typeof ext.activate, "function", "activate must be exported");
		const context = {
			extensionUri: { fsPath: root, path: root.replace(/\\/g, "/") },
			subscriptions: [],
		};
		const registeredCommands = new Map();
		const mockVscodeCommands = {
			executeCommand: async () => {},
			registerCommand: (id, cb) => {
				registeredCommands.set(id, cb);
				return { dispose() {} };
			},
		};
		mockVscodeBase.commands = mockVscodeCommands;
		ext.activate(context);
		assert.equal(registered.length, 1, "Expected 1 custom editor registration");
		assert.equal(registered[0].viewType, "xnotes.viewer", "Expected viewType xnotes.viewer");
		assert.equal(registered[0].options.webviewOptions.retainContextWhenHidden, true);
		assert.ok(registeredCommands.has("xnotes.newNote"), "Expected xnotes.newNote command registration");
		assert.equal(context.subscriptions.length, 2, "Custom editor and command disposables should be added to context.subscriptions");
	} finally {
		Module._load = origLoad;
	}
	console.log("   OK");

	// 6. Test archive.ts lossless round-trip + entry order & compression method
	console.log("6. Testing archive.ts lossless round-trip...");
	const { readXNoteArchive, writeXNoteArchive, collectRenderAssetNames } = await bundleAndImport(
		"src/core/archive.ts",
		"archive.mjs",
	);
	const richManifest = {
		format: "xnote",
		version: 1,
		writer: 67,
		dpi: 150,
		has_pdf: true,
		margins: { left: 0.05, right: 0.05 },
		new_page_size: { size: "a4", orientation: "portrait", custom_width_mm: 210, custom_height_mm: 297 },
		new_page_style: "previous",
		bookmarks: [{ page: 0, label: "Intro" }],
		pages: [
			{
				width: 1240,
				height: 1754,
				pdf_page: 0,
				text_margins: { left: 10, top: 10, right: 10, bottom: 10 },
				deleted: 123456,
				deleted_from: 2,
				deleted_bookmarks: ["Old"],
				items: [
					{ kind: "image", asset: "assets/image-000.png", rect: [0, 0, 50, 50], src_w: 1, src_h: 1, angle: 0, id: 1, locked: true, group: 7 },
					{ kind: "audio", asset: "assets/audio-000.m4a", rect: [10, 10, 120, 40], rid: 3, name: "Lecture" },
					{ kind: "tape", mode: "straight", points: [[0, 0], [50, 0]], width: 35, rgba: [200, 100, 50, 255] },
					{
						kind: "shape",
						shape: "polyline",
						start: [0, 0],
						end: [10, 10],
						stroke_rgba: [0, 0, 0, 255],
						stroke_width: 2,
						fill_rgba: null,
						id: 2,
						locked: false,
						group: 7,
						connector: { routing: "straight", from: { at: [0, 0], item: 1, point: 0 }, to: { at: [10, 10] } },
					},
				],
			},
		],
	};
	const flowXmlBytes = strToU8('<?xml version="1.0" encoding="UTF-8"?><office:document-content/>');
	const xfdfBytes = strToU8('<?xml version="1.0" encoding="UTF-8"?><xfdf/>');
	const tplBytes = strToU8("template: cornell\n");
	const audioBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
	const fakePdfBytes = strToU8("%PDF-1.4\n%fake\n");
	const origZip = zipSync({
		"manifest.json": strToU8(JSON.stringify(richManifest)),
		"flow.xml": flowXmlBytes,
		"markups.xfdf": xfdfBytes,
		"templates/cornell.xtemplate": tplBytes,
		"assets/image-000.png": png1x1,
		"assets/audio-000.m4a": audioBytes,
		"assets/source.pdf": fakePdfBytes,
	});
	const parsedArch = readXNoteArchive(origZip);
	parsedArch.manifest.pages[0].items.push({
		kind: "stroke",
		tool: "pen",
		config: { base_width: 3, pressure_enabled: false, pressure_min_factor: 0.35, direction_strength: 0, rgba: [0, 0, 0, 255] },
		samples: [[1, 2, 1], [3, 4, 1]],
	});
	const roundTrippedBytes = writeXNoteArchive(parsedArch);
	const headers = readZipLocalHeaders(roundTrippedBytes);
	assert.ok(headers.length === 7, `Expected 7 zip entries, got ${headers.length}`);
	assert.equal(headers[headers.length - 1].name, "manifest.json", "manifest.json must be written LAST");
	assert.equal(headers[headers.length - 1].method, 8, "manifest.json must be DEFLATED (method 8)");
	for (const h of headers) {
		if (h.name.startsWith("assets/")) {
			assert.equal(h.method, 0, `${h.name} must be STORED (method 0)`);
		}
	}
	const assetHeadersEnd = headers.findIndex((h) => !h.name.startsWith("assets/"));
	assert.equal(assetHeadersEnd, 3, "All 3 assets/* entries must precede non-asset entries");
	const unzipped = unzipSync(roundTrippedBytes);
	assert.deepEqual(unzipped["flow.xml"], flowXmlBytes, "flow.xml must round-trip byte-identically");
	assert.deepEqual(unzipped["markups.xfdf"], xfdfBytes, "markups.xfdf must round-trip byte-identically");
	assert.deepEqual(unzipped["templates/cornell.xtemplate"], tplBytes, "template must round-trip byte-identically");
	assert.deepEqual(unzipped["assets/image-000.png"], png1x1, "image must round-trip byte-identically");
	assert.deepEqual(unzipped["assets/audio-000.m4a"], audioBytes, "audio must round-trip byte-identically");
	assert.deepEqual(unzipped["assets/source.pdf"], fakePdfBytes, "source.pdf must round-trip byte-identically");
	const rtManifest = JSON.parse(strFromU8(unzipped["manifest.json"]));
	assert.equal(rtManifest.writer, 67);
	assert.deepEqual(rtManifest.margins, richManifest.margins);
	assert.equal(rtManifest.new_page_style, "previous");
	assert.equal(rtManifest.pages[0].deleted, 123456);
	assert.deepEqual(rtManifest.pages[0].text_margins, richManifest.pages[0].text_margins);
	assert.equal(rtManifest.pages[0].items.length, 5);
	assert.equal(rtManifest.pages[0].items[1].kind, "audio");
	assert.equal(rtManifest.pages[0].items[2].kind, "tape");
	assert.deepEqual(rtManifest.pages[0].items[3].connector, richManifest.pages[0].items[3].connector);
	const renderNames = collectRenderAssetNames(rtManifest);
	assert.ok(renderNames.has("assets/image-000.png"));
	assert.ok(renderNames.has("assets/source.pdf"));
	assert.ok(!renderNames.has("assets/audio-000.m4a"));
	console.log("   OK");

	// 7. Test edits.ts apply/revert symmetry & bookmark shifting & rounding
	console.log("7. Testing edits.ts apply/revert symmetry...");
	const {
		applyEdit,
		revertEdit,
		shiftBookmarksForInsert,
		shiftBookmarksForDelete,
		createBlankPage,
		roundStrokeSamples,
	} = await bundleAndImport("src/core/edits.ts", "edits.mjs");
	const editDoc = {
		format: "xnote",
		version: 1,
		dpi: 150,
		bookmarks: [
			{ page: 0, label: "P1" },
			{ page: 1, label: "P2" },
			"opaque-bookmark",
		],
		pages: [
			{ width: 1000, height: 1400, pdf_page: null, items: [] },
			{ width: 1000, height: 1400, pdf_page: null, items: [] },
		],
	};
	const strokeA = {
		kind: "stroke",
		tool: "pen",
		config: { base_width: 3, pressure_enabled: false, pressure_min_factor: 0.35, direction_strength: 0, rgba: [0, 0, 0, 255] },
		samples: [[1, 1, 1], [5, 5, 1]],
	};
	const strokeB = { ...strokeA, samples: [[10, 10, 1], [20, 20, 1]] };
	const addA = { type: "addStroke", pageIndex: 0, itemIndex: 0, stroke: strokeA };
	const addB = { type: "addStroke", pageIndex: 0, itemIndex: 1, stroke: strokeB };
	applyEdit(editDoc, addA);
	applyEdit(editDoc, addB);
	assert.equal(editDoc.pages[0].items.length, 2);
	const rem = { type: "removeItems", pageIndex: 0, removed: [{ index: 0, item: strokeA }, { index: 1, item: strokeB }] };
	applyEdit(editDoc, rem);
	assert.equal(editDoc.pages[0].items.length, 0);
	revertEdit(editDoc, rem);
	assert.equal(editDoc.pages[0].items.length, 2);
	assert.deepEqual(editDoc.pages[0].items[0], strokeA);
	assert.deepEqual(editDoc.pages[0].items[1], strokeB);

	const blank = createBlankPage(editDoc);
	assert.equal(blank.width, 1000);
	assert.equal(blank.height, 1400);
	assert.equal(blank.pdf_page, null);
	const origBms = structuredClone(editDoc.bookmarks);
	const afterInsBms = shiftBookmarksForInsert(origBms, 1);
	const insPage = { type: "addPage", pageIndex: 1, page: blank, prevBookmarks: origBms, nextBookmarks: afterInsBms };
	applyEdit(editDoc, insPage);
	assert.equal(editDoc.pages.length, 3);
	assert.equal(editDoc.bookmarks[0].page, 0);
	assert.equal(editDoc.bookmarks[1].page, 2);
	assert.equal(editDoc.bookmarks[2], "opaque-bookmark");
	revertEdit(editDoc, insPage);
	assert.equal(editDoc.pages.length, 2);
	assert.deepEqual(editDoc.bookmarks, origBms);

	const afterDelBms = shiftBookmarksForDelete(origBms, 1);
	const delPage = {
		type: "deletePage",
		pageIndex: 1,
		page: structuredClone(editDoc.pages[1]),
		prevBookmarks: origBms,
		nextBookmarks: afterDelBms,
	};
	applyEdit(editDoc, delPage);
	assert.equal(editDoc.pages.length, 1);
	assert.equal(editDoc.bookmarks.length, 2);
	revertEdit(editDoc, delPage);
	assert.equal(editDoc.pages.length, 2);
	assert.deepEqual(editDoc.bookmarks, origBms);

	assert.deepEqual(roundStrokeSamples([[1.23456, 7.89123, 0.45678, 12.6, 0.8765]], false), [[1.23, 7.89, 0.457]]);
	assert.deepEqual(roundStrokeSamples([[1.23456, 7.89123, 0.45678, 12.6, 0.8765]], true), [[1.23, 7.89, 0.457, 13, 0.877]]);
	console.log("   OK");

	// 8. Test hitTest.ts stroke eraser hit-testing
	console.log("8. Testing hitTest.ts stroke eraser...");
	const { strokeIntersectsCircle, findHitStrokeIndices } = await bundleAndImport(
		"src/core/hitTest.ts",
		"hitTest.mjs",
	);
	const baseStroke = {
		kind: "stroke",
		tool: "pen",
		config: { base_width: 4, pressure_enabled: false, pressure_min_factor: 1, direction_strength: 0 },
		samples: [[0, 0, 1], [100, 0, 1]],
	};
	assert.equal(strokeIntersectsCircle(baseStroke, 50, 5, 6), true, "segment hit");
	assert.equal(strokeIntersectsCircle(baseStroke, 50, 50, 6), false, "miss");
	assert.equal(strokeIntersectsCircle({ ...baseStroke, samples: [[10, 10, 1]] }, 14, 10, 4), true, "single-dot hit");
	assert.equal(strokeIntersectsCircle({ ...baseStroke, locked: true }, 50, 0, 10), false, "locked must be skipped");
	const cutStroke = { ...baseStroke, cuts: [[40, 0, 1, 0]] }; // keeps x <= 40 + reach
	assert.equal(strokeIntersectsCircle(cutStroke, 20, 0, 6), true, "kept side of cut");
	assert.equal(strokeIntersectsCircle(cutStroke, 80, 0, 6), false, "clipped side of cut");
	assert.deepEqual(findHitStrokeIndices([baseStroke, { ...baseStroke, locked: true }], 50, 0, 5), [0]);
	assert.deepEqual(findHitStrokeIndices([baseStroke], 50, 0, 5, new Set([0])), []);
	console.log("   OK");

	// 9. Test tools.ts config & smoothScaleFor
	console.log("9. Testing tools.ts config & smoothScaleFor()...");
	const { createDefaultToolState, createStrokeItem, smoothScaleFor } = await bundleAndImport(
		"src/core/tools.ts",
		"tools.mjs",
	);
	assert.equal(smoothScaleFor(0.5), 1);
	assert.equal(smoothScaleFor(2), 0.5);
	assert.equal(smoothScaleFor(0), 1);
	assert.equal(smoothScaleFor(NaN), 1);

	const state = createDefaultToolState();
	state.activeTool = "pen";
	for (const tip of ["pen", "calligraphy", "taper", "dashed"]) {
		state.penTip = tip;
		state.penNeon = tip === "pen";
		const item = createStrokeItem(state, [[0, 0, 0.5], [10, 10, 0.8]], { zoom: 2, isStylus: true, roundSamples: true });
		assert.equal(item.tool, tip);
		assert.equal(item.smooth_scale, 0.5);
		assert.equal(item.config.pressure_enabled, tip !== "dashed");
		if (tip === "calligraphy") assert.equal(item.config.direction_strength, 0.6);
		if (tip === "taper") assert.equal(item.config.taper_enabled, true);
		if (tip === "dashed") {
			assert.equal(item.config.dash_length, 10);
			assert.equal(item.config.dash_gap, 8);
		}
		if (tip === "pen") assert.equal(item.config.neon, true);
	}
	state.activeTool = "highlighter";
	state.highlighterInverse = true;
	const hl = createStrokeItem(state, [[0, 0, 1], [10, 0, 1]], { zoom: 1, isStylus: false, roundSamples: true });
	assert.equal(hl.tool, "highlighter");
	assert.equal(hl.config.highlighter_inverse, true);
	assert.equal(hl.config.pressure_enabled, false);
	assert.equal(hl.smooth_scale, undefined);
	console.log("   OK");

	// 10. Full XNoteEditorProvider CustomEditorProvider lifecycle test
	console.log("10. Testing XNoteEditorProvider full lifecycle...");
	const fsStore = new Map();
	const noteUri = mockVscodeBase.Uri.file("/virtual/note.xnote");
	const copyUri = mockVscodeBase.Uri.file("/virtual/copy.xnote");
	const backupUri = mockVscodeBase.Uri.file("/virtual/backup.xnote");
	fsStore.set(noteUri.toString(), origZip);

	let watcherChangeCb = null;
	let warnings = [];
	let executedCommands = [];
	let providerRef = null;
	const lifecycleVscode = {
		...mockVscodeBase,
		window: {
			...mockVscodeBase.window,
			registerCustomEditorProvider(_viewType, provider) {
				providerRef = provider;
				return { dispose() {} };
			},
			showWarningMessage: async (msg) => {
				warnings.push(msg);
				return undefined;
			},
		},
		workspace: {
			...mockVscodeBase.workspace,
			fs: {
				readFile: async (uri) => {
					const b = fsStore.get(uri.toString());
					if (!b) throw new Error(`ENOENT: ${uri.toString()}`);
					return b;
				},
				writeFile: async (uri, bytes) => {
					fsStore.set(uri.toString(), bytes.slice());
				},
				delete: async (uri) => {
					fsStore.delete(uri.toString());
				},
			},
			createFileSystemWatcher: () => ({
				onDidChange: (cb) => {
					watcherChangeCb = cb;
					return { dispose() {} };
				},
				onDidCreate: () => ({ dispose() {} }),
				dispose() {},
			}),
		},
		commands: {
			executeCommand: async (cmd) => {
				executedCommands.push(cmd);
			},
			registerCommand: () => ({ dispose() {} }),
		},
	};

	const origLoad2 = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return lifecycleVscode;
		return origLoad2.call(this, request, parent, isMain);
	};
	try {
		const extPath = path.join(root, "dist/extension.js");
		const require = Module.createRequire(import.meta.url);
		delete require.cache[require.resolve(extPath)];
		const ext = require(extPath);
		ext.activate({
			extensionUri: { fsPath: root, path: root.replace(/\\/g, "/") },
			subscriptions: [],
		});
		assert.ok(providerRef, "provider must be registered");

		const editEvents = [];
		providerRef.onDidChangeCustomDocument((ev) => editEvents.push(ev));

		const customDoc = await providerRef.openCustomDocument(noteUri, { backupId: undefined }, { isCancellationRequested: false });
		assert.equal(customDoc.isDirty, false);

		const sentMessages = [];
		let onWebviewMsg = null;
		let onPanelDispose = null;
		const fakePanel = {
			webview: {
				cspSource: "vscode-resource:",
				options: {},
				html: "",
				asWebviewUri: (u) => u,
				postMessage: async (m) => {
					sentMessages.push(m);
					return true;
				},
				onDidReceiveMessage: (cb) => {
					onWebviewMsg = cb;
					return { dispose() {} };
				},
			},
			onDidDispose: (cb) => {
				onPanelDispose = cb;
			},
		};

		providerRef.resolveCustomEditor(customDoc, fakePanel);
		onWebviewMsg({ type: "ready" });
		await new Promise((r) => setTimeout(r, 20));

		const loadMsg = sentMessages.find((m) => m.type === "load");
		assert.ok(loadMsg, "Expected load message after ready");
		assert.ok("assets/image-000.png" in loadMsg.assets, "Image asset should be sent");
		assert.ok("assets/source.pdf" in loadMsg.assets, "Source PDF should be sent");
		assert.ok(!("assets/audio-000.m4a" in loadMsg.assets), "Audio asset must NOT be sent");
		assert.ok(!("templates/cornell.xtemplate" in loadMsg.assets), "Template must NOT be sent");

		// Emit edit
		const newStroke = {
			kind: "stroke",
			tool: "pen",
			config: { base_width: 3, pressure_enabled: false, pressure_min_factor: 0.35, direction_strength: 0, rgba: [10, 20, 30, 255] },
			samples: [[5, 5, 1], [15, 15, 1]],
		};
		const edit = { type: "addStroke", pageIndex: 0, itemIndex: customDoc.archive.manifest.pages[0].items.length, stroke: newStroke };
		onWebviewMsg({ type: "edit", edit });
		assert.equal(editEvents.length, 1);
		assert.equal(customDoc.isDirty, true);
		assert.equal(sentMessages[sentMessages.length - 1].type, "historyState");
		assert.equal(sentMessages[sentMessages.length - 1].canUndo, true);

		// Undo & redo
		editEvents[0].undo();
		assert.equal(customDoc.isDirty, false);
		assert.equal(sentMessages[sentMessages.length - 1].type, "applyEdit");
		assert.equal(sentMessages[sentMessages.length - 1].direction, "undo");

		editEvents[0].redo();
		assert.equal(customDoc.isDirty, true);
		assert.equal(sentMessages[sentMessages.length - 1].direction, "redo");

		// undo/redo command forwarding
		onWebviewMsg({ type: "undo" });
		onWebviewMsg({ type: "redo" });
		assert.deepEqual(executedCommands, ["undo", "redo"]);

		// Save
		await providerRef.saveCustomDocument(customDoc, { isCancellationRequested: false });
		assert.equal(customDoc.isDirty, false);
		const savedArchive = readXNoteArchive(fsStore.get(noteUri.toString()));
		assert.equal(savedArchive.manifest.pages[0].items.length, 5);
		assert.ok(savedArchive.entries.has("assets/audio-000.m4a"));
		assert.ok(savedArchive.entries.has("templates/cornell.xtemplate"));

		// Watcher suppression right after save
		const msgCountBeforeSelfChange = sentMessages.length;
		watcherChangeCb?.();
		await new Promise((r) => setTimeout(r, 320));
		assert.equal(sentMessages.length, msgCountBeforeSelfChange, "Self-write must not trigger reload");

		// Save As
		await providerRef.saveCustomDocumentAs(customDoc, copyUri, { isCancellationRequested: false });
		assert.ok(fsStore.has(copyUri.toString()));

		// Backup & delete
		const backup = await providerRef.backupCustomDocument(customDoc, { destination: backupUri }, { isCancellationRequested: false });
		assert.ok(fsStore.has(backupUri.toString()));
		await backup.delete();
		assert.ok(!fsStore.has(backupUri.toString()));

		// Dirty state warning on external change (wait past self-write suppression)
		const edit2 = { type: "addStroke", pageIndex: 0, itemIndex: customDoc.archive.manifest.pages[0].items.length, stroke: newStroke };
		onWebviewMsg({ type: "edit", edit: edit2 });
		assert.equal(customDoc.isDirty, true);
		await new Promise((r) => setTimeout(r, 1050));
		warnings = [];
		watcherChangeCb?.();
		await new Promise((r) => setTimeout(r, 320));
		assert.ok(warnings.some((w) => w.includes("changed on disk")), "Expected dirty conflict warning");
		assert.equal(customDoc.archive.manifest.pages[0].items.length, 6, "Dirty edits must not be clobbered");

		// Revert
		await providerRef.revertCustomDocument(customDoc, { isCancellationRequested: false });
		assert.equal(customDoc.isDirty, false);
		assert.equal(customDoc.archive.manifest.pages[0].items.length, 5);

		// Clean external change reloads automatically
		fsStore.set(noteUri.toString(), origZip);
		const msgCountBeforeExtReload = sentMessages.length;
		watcherChangeCb?.();
		await new Promise((r) => setTimeout(r, 320));
		assert.ok(sentMessages.slice(msgCountBeforeExtReload).some((m) => m.type === "load"), "Clean external change should reload");
		assert.equal(customDoc.archive.manifest.pages[0].items.length, 4);

		onPanelDispose?.();
	} finally {
		Module._load = origLoad2;
	}
	console.log("   OK");

	// 11. Test hitTest.ts area eraser (eraseStrokeByCircle)
	console.log("11. Testing hitTest.ts eraseStrokeByCircle()...");
	const { eraseStrokeByCircle } = await bundleAndImport("src/core/hitTest.ts", "hitTest-m2.mjs");
	const longStroke = {
		kind: "stroke",
		tool: "pen",
		config: { base_width: 4, pressure_enabled: false, pressure_min_factor: 1, direction_strength: 0 },
		samples: [
			[0, 0, 1],
			[100, 0, 1],
		],
	};
	// Miss
	assert.equal(eraseStrokeByCircle(longStroke, 50, 40, 10), null, "miss must return null");
	// Locked
	assert.equal(eraseStrokeByCircle({ ...longStroke, locked: true }, 50, 0, 10), null, "locked must return null");
	// Full erase
	const fullErase = eraseStrokeByCircle(longStroke, 50, 0, 60);
	assert.ok(Array.isArray(fullErase) && fullErase.length === 0, "full erase must return []");
	// End trim -> 1 fragment
	const endTrim = eraseStrokeByCircle(longStroke, 100, 0, 20);
	assert.ok(Array.isArray(endTrim) && endTrim.length === 1, "end trim must return 1 fragment");
	assert.ok(endTrim[0].samples[endTrim[0].samples.length - 1][0] <= 80.01, "trimmed end should stop at circle boundary");
	// Mid-stroke split -> 2 fragments
	const split = eraseStrokeByCircle(longStroke, 50, 0, 10);
	assert.ok(Array.isArray(split) && split.length === 2, "mid-stroke cut must return 2 fragments");
	assert.ok(split[0].samples[split[0].samples.length - 1][0] <= 40.01);
	assert.ok(split[1].samples[0][0] >= 60 - 0.01);
	// Respects cuts
	const cutOnly = { ...longStroke, cuts: [[30, 0, 1, 0]] }; // keeps x <= 30 + 2
	assert.equal(eraseStrokeByCircle(cutOnly, 70, 0, 10), null, "circle wholly past cut edge must return null");
	console.log("   OK");

	// 12. Test geometry.ts bounds, hit-testing, marquee, translate, scale, recolor
	console.log("12. Testing geometry.ts...");
	const {
		itemBounds,
		unionBounds,
		pointInItem,
		findTopmostItemAt,
		itemIntersectsRect,
		translateItem,
		scaleItem,
		recolorItem,
	} = await bundleAndImport("src/core/geometry.ts", "geometry.mjs");
	const gStroke = {
		kind: "stroke",
		tool: "pen",
		config: { base_width: 4, pressure_enabled: false, pressure_min_factor: 1, direction_strength: 0, rgba: [0, 0, 0, 255] },
		samples: [[10, 10, 1], [50, 30, 1]],
	};
	const gShape = {
		kind: "shape",
		shape: "rectangle",
		start: [100, 100],
		end: [200, 160],
		stroke_rgba: [0, 0, 0, 255],
		stroke_width: 2,
		fill_rgba: null,
	};
	const gText = {
		kind: "text",
		pos: [20, 200],
		width: 200,
		text: "Hello world",
		rgba: [0, 0, 0, 255],
		point_size: 14,
	};
	const gImage = {
		kind: "image",
		asset: "assets/image-000.png",
		rect: [300, 50, 80, 60],
		src_w: 800,
		src_h: 600,
		angle: 0,
	};
	const gTable = {
		kind: "table",
		rect: [10, 300, 120, 80],
		cols: [0.5, 0.5],
		rows: [0.5, 0.5],
		stroke_rgba: [0, 0, 0, 255],
		stroke_width: 1,
	};
	const gFill = {
		kind: "fill",
		rect: [200, 300, 50, 50],
		path: "M0 0L1 0L1 1L0 1Z",
		fill_rgba: [255, 0, 0, 128],
	};
	const gItems = [gStroke, gShape, gText, gImage, gTable, gFill];
	for (const it of gItems) {
		const b = itemBounds(it);
		assert.ok(b && b.w > 0 && b.h > 0, `itemBounds failed for ${it.kind}`);
	}
	const u = unionBounds(gItems, [0, 1]);
	assert.ok(u && u.x <= 10 && u.y <= 10 && u.x + u.w >= 200 && u.y + u.h >= 160);
	assert.equal(pointInItem(gStroke, 30, 20, 6), true);
	assert.equal(pointInItem(gShape, 150, 130, 2), true);
	assert.equal(pointInItem(gText, 40, 210, 2), true);
	assert.equal(findTopmostItemAt(gItems, 150, 130, 2), 1);
	assert.equal(findTopmostItemAt([{ ...gShape, locked: true }], 150, 130, 2), -1);
	assert.equal(itemIntersectsRect(gStroke, { x: 25, y: 15, w: 10, h: 10 }), true);
	assert.equal(itemIntersectsRect(gStroke, { x: 200, y: 200, w: 20, h: 20 }), false);

	const movedShape = translateItem(gShape, 15, -10);
	assert.deepEqual(movedShape.start, [115, 90]);
	assert.deepEqual(movedShape.end, [215, 150]);

	const textBounds = itemBounds(gText);
	const horizText = scaleItem(gText, textBounds, { ...textBounds, w: textBounds.w * 1.5 });
	assert.equal(horizText.point_size, 14, "horizontal-only resize must preserve text point_size");
	const diagText = scaleItem(gText, textBounds, { x: textBounds.x, y: textBounds.y, w: textBounds.w * 2, h: textBounds.h * 2 });
	assert.equal(diagText.point_size, 28, "diagonal resize must scale text point_size");

	const red = [255, 0, 0, 255];
	assert.deepEqual(recolorItem(gStroke, red).config.rgba, red);
	assert.deepEqual(recolorItem(gShape, red).stroke_rgba, red);
	assert.deepEqual(recolorItem(gText, red).rgba, red);
	assert.deepEqual(recolorItem(gTable, red).stroke_rgba, red);
	assert.deepEqual(recolorItem(gFill, red).fill_rgba, red);
	assert.equal(recolorItem(gImage, red), null);
	console.log("   OK");

	// 13. Test Milestone 2 edits.ts, tools.ts, and archive.ts helpers
	console.log("13. Testing Milestone 2 edits, tools, and archive helpers...");
	const { nextImageAssetName } = await bundleAndImport("src/core/archive.ts", "archive-m2.mjs");
	const { createShapeItem, createTextItem } = await bundleAndImport("src/core/tools.ts", "tools-m2.mjs");
	assert.equal(nextImageAssetName(richManifest, ["assets/image-000.png"], "png"), "assets/image-001.png");
	assert.equal(nextImageAssetName(richManifest, ["assets/image-000.png", "assets/image-001.jpg"], "jpeg"), "assets/image-002.jpg");

	const m2State = createDefaultToolState();
	m2State.shapeKind = "rectangle";
	m2State.shapeFillEnabled = true;
	const sq = createShapeItem(m2State, [10, 10], [110, 50], true);
	assert.equal(sq.end[0] - sq.start[0], sq.end[1] - sq.start[1], "Shift must constrain rectangle to square");
	assert.ok(Array.isArray(sq.fill_rgba), "Closed filled shape should set fill_rgba");
	m2State.shapeKind = "line";
	const ln = createShapeItem(m2State, [0, 0], [100, 10], true);
	assert.equal(ln.fill_rgba, null, "Open shape must not set fill_rgba");
	assert.equal(ln.end[1], 0, "Shift should snap near-horizontal line to 0 degrees");

	m2State.textMath = true;
	m2State.textBold = true;
	const tx = createTextItem(m2State, [30, 40], "x^2 + y^2 = r^2", 220);
	assert.equal(tx.math, true);
	assert.equal(tx.bold, true);
	assert.equal(tx.width, 220);

	const m2Doc = { format: "xnote", version: 1, pages: [{ width: 800, height: 1000, pdf_page: null, items: [gStroke] }] };
	const addIt = { type: "addItems", pageIndex: 0, items: [{ index: 1, item: sq }], label: "Add shape" };
	applyEdit(m2Doc, addIt);
	assert.equal(m2Doc.pages[0].items.length, 2);
	revertEdit(m2Doc, addIt);
	assert.equal(m2Doc.pages[0].items.length, 1);

	const repIt = {
		type: "replaceItems",
		pageIndex: 0,
		prev: [{ index: 0, item: gStroke }],
		next: [{ index: 0, item: translateItem(gStroke, 10, 10) }],
	};
	applyEdit(m2Doc, repIt);
	assert.equal(m2Doc.pages[0].items[0].samples[0][0], 20);
	revertEdit(m2Doc, repIt);
	assert.equal(m2Doc.pages[0].items[0].samples[0][0], 10);

	const repPage = {
		type: "replacePageItems",
		pageIndex: 0,
		prevItems: [gStroke],
		nextItems: [sq, tx],
	};
	applyEdit(m2Doc, repPage);
	assert.equal(m2Doc.pages[0].items.length, 2);
	revertEdit(m2Doc, repPage);
	assert.equal(m2Doc.pages[0].items.length, 1);
	console.log("   OK");

	// 14. Test XNoteEditorProvider Milestone 2 asset syncing lifecycle
	console.log("14. Testing XNoteEditorProvider Milestone 2 asset sync...");
	fsStore.set(noteUri.toString(), origZip);
	let providerM2 = null;
	const m2Vscode = {
		...lifecycleVscode,
		window: {
			...lifecycleVscode.window,
			registerCustomEditorProvider(_vt, provider) {
				providerM2 = provider;
				return { dispose() {} };
			},
		},
	};
	const origLoad3 = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return m2Vscode;
		return origLoad3.call(this, request, parent, isMain);
	};
	try {
		const extPath = path.join(root, "dist/extension.js");
		const require = Module.createRequire(import.meta.url);
		delete require.cache[require.resolve(extPath)];
		const ext = require(extPath);
		ext.activate({
			extensionUri: { fsPath: root, path: root.replace(/\\/g, "/") },
			subscriptions: [],
		});
		const events = [];
		providerM2.onDidChangeCustomDocument((ev) => events.push(ev));
		const doc2 = await providerM2.openCustomDocument(noteUri, { backupId: undefined }, { isCancellationRequested: false });
		let onMsg = null;
		let onDisp = null;
		providerM2.resolveCustomEditor(doc2, {
			webview: {
				cspSource: "vscode-resource:",
				options: {},
				html: "",
				asWebviewUri: (u) => u,
				postMessage: async () => true,
				onDidReceiveMessage: (cb) => {
					onMsg = cb;
					return { dispose() {} };
				},
			},
			onDidDispose: (cb) => {
				onDisp = cb;
			},
		});
		const imgB64 = Buffer.from(png1x1).toString("base64");
		const insertImgEdit = {
			type: "addItems",
			pageIndex: 0,
			items: [
				{
					index: doc2.archive.manifest.pages[0].items.length,
					item: { kind: "image", asset: "assets/image-001.png", rect: [10, 10, 50, 50], src_w: 1, src_h: 1, angle: 0 },
				},
			],
			addedAssets: { "assets/image-001.png": imgB64 },
			label: "Insert image",
		};
		onMsg({ type: "edit", edit: insertImgEdit });
		assert.equal(events.length, 1);
		assert.equal(events[0].label, "Insert image");
		assert.ok(doc2.archive.entries.has("assets/image-001.png"), "Inserted image asset must be stored in archive");

		// Undo removes unreferenced asset
		events[0].undo();
		assert.ok(!doc2.archive.entries.has("assets/image-001.png"), "Undo should prune unreferenced inserted image");

		// Redo restores asset
		events[0].redo();
		assert.ok(doc2.archive.entries.has("assets/image-001.png"), "Redo should restore inserted image");

		// Save verifies STORED asset entry in output ZIP
		await providerM2.saveCustomDocument(doc2, { isCancellationRequested: false });
		const savedBytes = fsStore.get(noteUri.toString());
		const savedHeaders = readZipLocalHeaders(savedBytes);
		const imgHdr = savedHeaders.find((h) => h.name === "assets/image-001.png");
		assert.ok(imgHdr && imgHdr.method === 0, "assets/image-001.png must be STORED (method 0)");

		onDisp?.();
	} finally {
		Module._load = origLoad3;
	}
	console.log("   OK");

	// 15. Test flowSerializer.ts (writeFlowXml / serializeFlowOrNull)
	console.log("15. Testing flowSerializer.ts...");
	const { createEmptyFlow, DEFAULT_STYLE } = await bundleAndImport("src/core/flowModel.ts", "flowModel.mjs");
	const { writeFlowXml, serializeFlowOrNull } = await bundleAndImport("src/core/flowSerializer.ts", "flowSerializer.mjs");
	const emptyFlow = createEmptyFlow();
	assert.equal(serializeFlowOrNull(emptyFlow), null, "empty default flow must serialize to null");
	const sampleFlow = createEmptyFlow({ defaultFace: "serif", defaultSizePt: 13 });
	sampleFlow.blocks = [
		{
			kind: "para",
			para: {
				runs: [{ text: "Title", style: { ...DEFAULT_STYLE } }],
				align: "left",
				indent: 0,
				list: "none",
				checked: false,
				codeLang: null,
				headingLevel: 1,
				rule: false,
				breakBefore: false,
				breakToPage: null,
				listStart: null,
			},
		},
		{
			kind: "para",
			para: {
				runs: [
					{ text: "  indented\t", style: { ...DEFAULT_STYLE } },
					{ text: "click", style: { ...DEFAULT_STYLE, bold: true, link: "https://example.com" } },
				],
				align: "left",
				indent: 0,
				list: "ordered",
				checked: false,
				codeLang: null,
				headingLevel: 0,
				rule: false,
				breakBefore: false,
				breakToPage: null,
				listStart: 3,
				quoteId: 1,
				callout: "note",
			},
		},
		{
			kind: "table",
			table: {
				widths: [0.5, 0.5],
				minHeightsPt: [0, 0],
				style: { paddingPt: 4, lineColor: null, lineWidthPt: 0.75, borders: "all", headerRow: true, banded: false, tint: null },
				width: 1,
				cells: [
					[[{ runs: [{ text: "A", style: { ...DEFAULT_STYLE } }], align: "left", indent: 0, list: "none", checked: false, codeLang: null, headingLevel: 0, rule: false, breakBefore: false, breakToPage: null, listStart: null }],
					 [{ runs: [{ text: "B", style: { ...DEFAULT_STYLE } }], align: "left", indent: 0, list: "none", checked: false, codeLang: null, headingLevel: 0, rule: false, breakBefore: false, breakToPage: null, listStart: null }]],
				],
			},
		},
	];
	const xml = writeFlowXml(sampleFlow);
	assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
	assert.ok(xml.includes('xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"'));
	assert.ok(xml.includes('xmlns:xlink="http://www.w3.org/1999/xlink"'));
	assert.ok(xml.includes('xnotes:heading="1"'));
	assert.ok(xml.includes('fo:font-size="26pt"'), "heading size should be spelled out for older readers");
	assert.ok(xml.includes('<text:list xnotes:list="ordered">'));
	assert.ok(xml.includes('text:start-value="3"'));
	assert.ok(xml.includes('<text:a xlink:type="simple" xlink:href="https://example.com">'));
	assert.ok(xml.includes('<text:s text:c="2"/>'));
	assert.ok(xml.includes("<text:tab/>"));
	assert.ok(xml.includes('xnotes:quote="1"'));
	assert.ok(xml.includes('xnotes:callout="note"'));
	assert.ok(xml.includes("<table:table-header-rows>"));
	console.log("   OK");

	// 16. Test flowMarkdown.ts round-trip
	console.log("16. Testing flowMarkdown.ts round-trip...");
	const { markdownToFlow, flowToMarkdown, normalizeCodeLang } = await bundleAndImport(
		"src/core/flowMarkdown.ts",
		"flowMarkdown.mjs",
	);
	assert.equal(normalizeCodeLang("js"), "javascript");
	assert.equal(normalizeCodeLang("py"), "python");
	assert.equal(normalizeCodeLang("ts"), "typescript");
	const sampleMd = [
		"# Lecture Notes",
		"",
		"Plain **bold** *italic* ~~strike~~ ==mark== `code` <u>under</u> [link](https://example.com) $x^2$ $$y^2$$",
		"",
		"- item 1",
		"  - nested",
		"- [x] done",
		"- [ ] todo",
		"",
		"> [!TIP]",
		"> Remember this",
		"",
		"```py",
		"print('hi')",
		"```",
		"",
		"| H1 | H2 |",
		"| --- | --- |",
		"| C1 | C2 |",
		"",
		"---",
		"",
		"\\pagebreak",
		"Next page",
	].join("\n");
	const parsedMdFlow = markdownToFlow(sampleMd);
	const mdXml = writeFlowXml(parsedMdFlow);
	assert.ok(mdXml.includes('xnotes:code-lang="python"'));
	assert.ok(mdXml.includes('xnotes:checked="true"'));
	assert.ok(mdXml.includes('xnotes:math="true"'));
	assert.ok(mdXml.includes('xnotes:math-display="true"'));
	assert.ok(mdXml.includes('xnotes:rule="true"'));
	assert.ok(mdXml.includes('fo:break-before="page"'));
	assert.ok(mdXml.includes('xnotes:callout="tip"'));
	const backMd = flowToMarkdown(parsedMdFlow);
	assert.ok(backMd.includes("# Lecture Notes"));
	assert.ok(backMd.includes("```python"));
	assert.ok(backMd.includes("- [x] done"));
	assert.ok(backMd.includes("\\pagebreak"));
	assert.ok(backMd.includes("| H1 | H2 |"));
	console.log("   OK");

	// 17. Test Milestone 3 edits.ts (reorderPage, setPageStyle, setFlowXml)
	console.log("17. Testing Milestone 3 edits.ts...");
	const { shiftBookmarksForReorder, editLabel } = await bundleAndImport("src/core/edits.ts", "edits-m3.mjs");
	const m3Doc = {
		format: "xnote",
		version: 1,
		bookmarks: [
			{ page: 0, label: "P0" },
			{ page: 1, label: "P1" },
			{ page: 2, label: "P2" },
		],
		pages: [
			{ width: 100, height: 100, pdf_page: null, items: [], style: { pattern: "grid", template: "custom", params: { a: 1 } } },
			{ width: 200, height: 200, pdf_page: null, items: [] },
			{ width: 300, height: 300, pdf_page: null, items: [] },
		],
	};
	const origM3Bms = structuredClone(m3Doc.bookmarks);
	const fwdBms = shiftBookmarksForReorder(origM3Bms, 0, 2);
	const reordFwd = { type: "reorderPage", fromIndex: 0, toIndex: 2, prevBookmarks: origM3Bms, nextBookmarks: fwdBms };
	applyEdit(m3Doc, reordFwd);
	assert.equal(m3Doc.pages[2].width, 100);
	assert.equal(m3Doc.bookmarks[0].page, 2);
	assert.equal(m3Doc.bookmarks[1].page, 0);
	assert.equal(m3Doc.bookmarks[2].page, 1);
	revertEdit(m3Doc, reordFwd);
	assert.equal(m3Doc.pages[0].width, 100);
	assert.deepEqual(m3Doc.bookmarks, origM3Bms);

	const styleEdit = {
		type: "setPageStyle",
		target: "page",
		pageIndex: 0,
		prevStyle: structuredClone(m3Doc.pages[0].style),
		nextStyle: { ...structuredClone(m3Doc.pages[0].style), page_color: [20, 20, 20, 255] },
	};
	applyEdit(m3Doc, styleEdit);
	assert.deepEqual(m3Doc.pages[0].style.page_color, [20, 20, 20, 255]);
	assert.deepEqual(m3Doc.pages[0].style.params, { a: 1 }, "unknown style keys must be preserved");
	revertEdit(m3Doc, styleEdit);
	assert.equal(m3Doc.pages[0].style.page_color, undefined);

	const docStyleEdit = {
		type: "setPageStyle",
		target: "document",
		prevStyle: undefined,
		nextStyle: { pattern: "lines", spacing: 48 },
	};
	applyEdit(m3Doc, docStyleEdit);
	assert.deepEqual(m3Doc.style, { pattern: "lines", spacing: 48 });
	revertEdit(m3Doc, docStyleEdit);
	assert.equal(m3Doc.style, undefined);
	assert.equal(editLabel({ type: "setFlowXml", prevFlowXml: null, nextFlowXml: "<x/>" }), "Edit flowing text");
	console.log("   OK");

	// 18. Test XNoteEditorProvider Milestone 3 lifecycle (setFlowXml, reorderPage, setPageStyle)
	console.log("18. Testing XNoteEditorProvider Milestone 3 lifecycle...");
	fsStore.set(noteUri.toString(), origZip);
	let providerM3 = null;
	const m3Vscode = {
		...lifecycleVscode,
		window: {
			...lifecycleVscode.window,
			registerCustomEditorProvider(_vt, provider) {
				providerM3 = provider;
				return { dispose() {} };
			},
		},
	};
	const origLoad4 = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return m3Vscode;
		return origLoad4.call(this, request, parent, isMain);
	};
	try {
		const extPath = path.join(root, "dist/extension.js");
		const require = Module.createRequire(import.meta.url);
		delete require.cache[require.resolve(extPath)];
		const ext = require(extPath);
		ext.activate({
			extensionUri: { fsPath: root, path: root.replace(/\\/g, "/") },
			subscriptions: [],
		});
		const events = [];
		providerM3.onDidChangeCustomDocument((ev) => events.push(ev));
		const doc3 = await providerM3.openCustomDocument(noteUri, { backupId: undefined }, { isCancellationRequested: false });
		let onMsg = null;
		let onDisp = null;
		providerM3.resolveCustomEditor(doc3, {
			webview: {
				cspSource: "vscode-resource:",
				options: {},
				html: "",
				asWebviewUri: (u) => u,
				postMessage: async () => true,
				onDidReceiveMessage: (cb) => {
					onMsg = cb;
					return { dispose() {} };
				},
			},
			onDidDispose: (cb) => {
				onDisp = cb;
			},
		});
		const oldXml = doc3.archive.flowXml;
		const newXml = writeFlowXml(parsedMdFlow);
		onMsg({ type: "edit", edit: { type: "setFlowXml", prevFlowXml: oldXml, nextFlowXml: newXml } });
		assert.equal(events.length, 1);
		assert.equal(doc3.archive.flowXml, newXml);
		events[0].undo();
		assert.equal(doc3.archive.flowXml, oldXml);
		events[0].redo();
		assert.equal(doc3.archive.flowXml, newXml);

		onMsg({ type: "edit", edit: { type: "setPageStyle", target: "document", prevStyle: undefined, nextStyle: { pattern: "dots", spacing: 32 } } });
		assert.equal(events.length, 2);
		assert.deepEqual(doc3.archive.manifest.style, { pattern: "dots", spacing: 32 });

		await providerM3.saveCustomDocument(doc3, { isCancellationRequested: false });
		const saved3 = readXNoteArchive(fsStore.get(noteUri.toString()));
		assert.equal(saved3.flowXml, newXml);
		assert.deepEqual(saved3.manifest.style, { pattern: "dots", spacing: 32 });

		// Setting flowXml to null removes flow.xml entry from saved ZIP
		onMsg({ type: "edit", edit: { type: "setFlowXml", prevFlowXml: newXml, nextFlowXml: null } });
		await providerM3.saveCustomDocument(doc3, { isCancellationRequested: false });
		const savedNull = readXNoteArchive(fsStore.get(noteUri.toString()));
		assert.equal(savedNull.flowXml, null);

		onDisp?.();
	} finally {
		Module._load = origLoad4;
	}
	console.log("   OK");

	// 19. Test tapeAudio.ts (tape geometry, peeling hit test, audio helpers)
	console.log("19. Testing tapeAudio.ts...");
	const {
		buildTapeFromDrag,
		tapeBounds,
		tapeDistance,
		tapeIntersectsCircle,
		tapePrintColor,
		formatAudioTime,
		decodeBase64Peaks,
		audioPeakAt,
		audioHitRegion,
	} = await bundleAndImport("src/core/tapeAudio.ts", "tapeAudio.mjs");
	// Straight 5° snap
	const snappedStraight = buildTapeFromDrag("straight", [0, 0], [100, 5], [], 36, false);
	assert.equal(snappedStraight.points[1][1], 0, "straight tape within 5° should snap horizontal");
	assert.equal(snappedStraight.width, 36);
	// Rectangle mode stores horizontal axis + width = height
	const rectTapeDrag = buildTapeFromDrag("rectangle", [10, 20], [110, 70], [], 36, false);
	assert.deepEqual(rectTapeDrag.points, [[10, 45], [110, 45]]);
	assert.equal(rectTapeDrag.width, 50);
	// Freehand RDP simplification
	const linePts = Array.from({ length: 20 }, (_, i) => [i * 10, 0]);
	const simplified = buildTapeFromDrag("freehand", [0, 0], [190, 0], linePts, 24, false);
	assert.equal(simplified.points.length, 2, "collinear freehand points should simplify to endpoints");
	// Bounds, distance, covered vs peeled intersection
	const testTape = { kind: "tape", mode: "rectangle", points: [[0, 50], [100, 50]], width: 40, rgba: [255, 200, 80, 120] };
	const tb = tapeBounds(testTape);
	assert.deepEqual(tb, { x: 0, y: 30, w: 100, h: 40 });
	assert.equal(tapeDistance(testTape, 50, 50), 0);
	assert.ok(tapeIntersectsCircle(testTape, 50, 50, 4, false), "covered tape hit in center");
	assert.ok(!tapeIntersectsCircle(testTape, 50, 50, 4, true), "peeled tape NOT hit in center");
	assert.ok(tapeIntersectsCircle(testTape, 50, 30, 4, true), "peeled tape hit on dashed edge");
	// Print color contrast
	const lightPrint = tapePrintColor([240, 240, 240, 128]);
	assert.equal(lightPrint[3], 255);
	assert.ok(lightPrint[0] < 200, "light tape print color should be darkened");
	const darkPrint = tapePrintColor([20, 20, 20, 128]);
	assert.ok(darkPrint[0] > 60, "dark tape print color should be lightened");
	// Audio formatting, peaks, hit regions
	assert.equal(formatAudioTime(0), "00:00");
	assert.equal(formatAudioTime(192_000), "03:12");
	assert.equal(formatAudioTime(3_792_000), "1:03:12");
	const peaks = decodeBase64Peaks(Buffer.from([10, 200, 50, 150]).toString("base64"));
	assert.deepEqual(Array.from(peaks), [10, 200, 50, 150]);
	assert.equal(audioPeakAt(peaks, 0, 2), 200);
	assert.equal(audioPeakAt(peaks, 1, 2), 150);
	const audioPill = { kind: "audio", asset: "assets/audio-000.m4a", rect: [100, 100, 240, 60], duration_ms: 10000 };
	assert.deepEqual(audioHitRegion(audioPill, 130, 130), { region: "disc" });
	const waveHit = audioHitRegion(audioPill, 200, 130);
	assert.ok(waveHit && waveHit.region === "wave" && waveHit.seekMs > 0 && waveHit.seekMs < 10000);
	assert.equal(audioHitRegion(audioPill, 10, 10), null);
	console.log("   OK");

	// 20. Test tools.ts (speed pen & tape factory)
	console.log("20. Testing tools.ts (speed pen & tape)...");
	const {
		createDefaultToolState: createToolStateM4,
		createStrokeItem: createStrokeItemM4,
		createTapeItem,
	} = await bundleAndImport("src/core/tools.ts", "tools-m4.mjs");
	const speedState = createToolStateM4();
	speedState.activeTool = "pen";
	speedState.penTip = "speed";
	const speedStroke = createStrokeItemM4(speedState, [[1.234, 2.567, 0.5, 0], [10.89, 12.11, 0.8, 42.6]], {
		zoom: 1.5,
		speedScale: 1.5,
		isStylus: true,
		roundSamples: true,
	});
	assert.equal(speedStroke.tool, "speed");
	assert.equal(speedStroke.speed_scale, 1.5);
	assert.equal(speedStroke.config.speed_strength, 0.8);
	assert.equal(speedStroke.config.speed_smoothing, 0.25);
	assert.equal(speedStroke.config.speed_top, 0.6);
	assert.equal(speedStroke.samples[1].length, 4, "speed pen must preserve timestamp");
	assert.equal(speedStroke.samples[1][3], 43);

	speedState.tapeMode = "straight";
	speedState.tapePattern = "solid";
	speedState.tapeColor = [200, 100, 50, 100];
	const solidTape = createTapeItem(speedState, [0, 0], [80, 0], []);
	assert.equal(solidTape.pattern, undefined, "solid tape should omit pattern");
	assert.equal(solidTape.rgba[3], 255, "tape alpha must be forced opaque");
	speedState.tapePattern = "stripes";
	const stripedTape = createTapeItem(speedState, [0, 0], [80, 0], []);
	assert.equal(stripedTape.pattern, "stripes");
	console.log("   OK");

	// 21. Test geometry.ts & hitTest.ts (lasso polygon, tape/audio transform, findHitErasableIndices)
	console.log("21. Testing geometry.ts & hitTest.ts (Milestone 4)...");
	const {
		pointInPolygon,
		itemIntersectsPolygon,
		translateItem: translateItemM4,
		scaleItem: scaleItemM4,
		recolorItem: recolorItemM4,
	} = await bundleAndImport("src/core/geometry.ts", "geometry-m4.mjs");
	const { findHitErasableIndices } = await bundleAndImport("src/core/hitTest.ts", "hitTest-m4.mjs");
	const tri = [[0, 0], [100, 0], [50, 100]];
	assert.equal(pointInPolygon(50, 30, tri), true);
	assert.equal(pointInPolygon(10, 90, tri), false);
	const innerStroke = {
		kind: "stroke",
		tool: "pen",
		config: { base_width: 2, pressure_enabled: false, pressure_min_factor: 1, direction_strength: 0 },
		samples: [[40, 20, 1], [60, 20, 1]],
	};
	const lockedStroke = { ...innerStroke, locked: true };
	assert.equal(itemIntersectsPolygon(innerStroke, tri), true);
	assert.equal(itemIntersectsPolygon(lockedStroke, tri), false);
	assert.equal(itemIntersectsPolygon({ ...audioPill, rect: [40, 20, 20, 10] }, tri), true);
	assert.equal(itemIntersectsPolygon(testTape, tri), true);
	// Translate/scale/recolor tape & audio
	const movedTape = translateItemM4(testTape, 10, -5);
	assert.deepEqual(movedTape.points, [[10, 45], [110, 45]]);
	assert.deepEqual(recolorItemM4(testTape, [10, 20, 30, 50]).rgba, [10, 20, 30, 255]);
	assert.equal(recolorItemM4(audioPill, [10, 20, 30, 255]), null);
	const tinyAudio = scaleItemM4(audioPill, { x: 100, y: 100, w: 240, h: 60 }, { x: 100, y: 100, w: 10, h: 8 });
	assert.equal(tinyAudio.rect[3], 16, "audio height must clamp to AUDIO_MIN_HEIGHT (16)");
	assert.ok(tinyAudio.rect[2] >= 16 * 2.4 - 0.01, "audio width must clamp to height * AUDIO_MIN_ASPECT");
	// findHitErasableIndices matches EraseRule.kt
	const erasableList = [
		innerStroke,
		testTape,
		audioPill,
		{ kind: "image", asset: "assets/image-000.png", rect: [0, 0, 100, 100], src_w: 10, src_h: 10, angle: 0 },
		{ kind: "text", pos: [0, 0], width: 100, text: "hi", rgba: [0, 0, 0, 255], point_size: 12 },
		lockedStroke,
	];
	assert.deepEqual(findHitErasableIndices(erasableList, 50, 50, 5), [1], "covered tape hit whole; audio/image/text ignored");
	assert.deepEqual(findHitErasableIndices(erasableList, 50, 50, 5, undefined, new Set([testTape])), [], "peeled tape interior ignored");
	assert.deepEqual(findHitErasableIndices(erasableList, 50, 30, 5, undefined, new Set([testTape])), [1], "peeled tape edge erased");
	console.log("   OK");

	// 22. Test edits.ts (setBookmarks) & noteFactory.ts
	console.log("22. Testing edits.ts (setBookmarks) & noteFactory.ts...");
	const { getIndexedBookmarks } = await bundleAndImport("src/core/edits.ts", "edits-m4.mjs");
	const { createBlankXNoteArchive, pageSizePixels } = await bundleAndImport("src/core/noteFactory.ts", "noteFactory.mjs");
	const bmDoc = { format: "xnote", version: 1, pages: [{ width: 100, height: 100, pdf_page: null, items: [] }] };
	const bmEdit = {
		type: "setBookmarks",
		prevBookmarks: undefined,
		nextBookmarks: [{ page: 0, label: "Start" }],
		label: "Add bookmark",
	};
	applyEdit(bmDoc, bmEdit);
	assert.deepEqual(getIndexedBookmarks(bmDoc), [{ arrayIndex: 0, page: 0, label: "Start" }]);
	revertEdit(bmDoc, bmEdit);
	assert.equal(bmDoc.bookmarks, undefined);
	assert.deepEqual(getIndexedBookmarks(bmDoc), []);

	const a4Px = pageSizePixels("a4", "portrait", 150);
	assert.equal(a4Px.width, 1240);
	assert.equal(a4Px.height, 1754);
	const slideArchive = createBlankXNoteArchive({ size: "slide_16_9", orientation: "landscape", pattern: "grid", pageColor: [26, 27, 33, 255] });
	assert.equal(slideArchive.manifest.writer, 67);
	const slideRT = readXNoteArchive(writeXNoteArchive(slideArchive));
	assert.equal(slideRT.manifest.format, "xnote");
	assert.equal(slideRT.manifest.writer, 67);
	assert.equal(slideRT.manifest.style.pattern, "grid");
	assert.ok(slideRT.manifest.pages[0].width > slideRT.manifest.pages[0].height);
	console.log("   OK");

	// 23. Test XNoteEditorProvider Milestone 4 lifecycle (requestAsset, CSP media-src, setBookmarks)
	console.log("23. Testing XNoteEditorProvider Milestone 4 lifecycle...");
	fsStore.set(noteUri.toString(), origZip);
	let providerM4 = null;
	const m4Vscode = {
		...lifecycleVscode,
		window: {
			...lifecycleVscode.window,
			registerCustomEditorProvider(_vt, provider) {
				providerM4 = provider;
				return { dispose() {} };
			},
		},
	};
	const origLoad5 = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return m4Vscode;
		return origLoad5.call(this, request, parent, isMain);
	};
	try {
		const extPath = path.join(root, "dist/extension.js");
		const require = Module.createRequire(import.meta.url);
		delete require.cache[require.resolve(extPath)];
		const ext = require(extPath);
		ext.activate({
			extensionUri: { fsPath: root, path: root.replace(/\\/g, "/") },
			subscriptions: [],
		});
		const events = [];
		providerM4.onDidChangeCustomDocument((ev) => events.push(ev));
		const doc4 = await providerM4.openCustomDocument(noteUri, { backupId: undefined }, { isCancellationRequested: false });
		let onMsg = null;
		let onDisp = null;
		const msgs = [];
		const wv = {
			cspSource: "vscode-resource:",
			options: {},
			html: "",
			asWebviewUri: (u) => u,
			postMessage: async (m) => {
				msgs.push(m);
				return true;
			},
			onDidReceiveMessage: (cb) => {
				onMsg = cb;
				return { dispose() {} };
			},
		};
		providerM4.resolveCustomEditor(doc4, {
			webview: wv,
			onDidDispose: (cb) => {
				onDisp = cb;
			},
		});
		assert.ok(wv.html.includes("media-src"), "Webview CSP must include media-src for embedded audio");
		onMsg({ type: "ready" });
		await new Promise((r) => setTimeout(r, 20));
		const loadMsg = msgs.find((m) => m.type === "load");
		assert.ok(loadMsg && !("assets/audio-000.m4a" in loadMsg.assets), "Initial load must not include audio bytes");
		onMsg({ type: "requestAsset", asset: "assets/audio-000.m4a" });
		await new Promise((r) => setTimeout(r, 20));
		const assetMsg = msgs.find((m) => m.type === "assetData" && m.asset === "assets/audio-000.m4a");
		assert.ok(assetMsg, "Expected assetData response");
		assert.deepEqual(Buffer.from(assetMsg.base64, "base64"), Buffer.from(audioBytes));

		onMsg({
			type: "edit",
			edit: {
				type: "setBookmarks",
				prevBookmarks: doc4.archive.manifest.bookmarks,
				nextBookmarks: [{ page: 0, label: "Updated BM" }],
			},
		});
		assert.equal(events.length, 1);
		events[0].undo();
		assert.equal(doc4.archive.manifest.bookmarks[0].label, "Intro");
		events[0].redo();
		assert.equal(doc4.archive.manifest.bookmarks[0].label, "Updated BM");
		await providerM4.saveCustomDocument(doc4, { isCancellationRequested: false });
		const saved4 = readXNoteArchive(fsStore.get(noteUri.toString()));
		assert.equal(saved4.manifest.bookmarks[0].label, "Updated BM");
		onDisp?.();
	} finally {
		Module._load = origLoad5;
	}
	console.log("   OK");

	// 24. Test xnotes.newNote command
	console.log("24. Testing xnotes.newNote command...");
	let newNoteHandler = null;
	const createdFiles = new Map();
	const openedWith = [];
	let pickStep = 0;
	const newNoteUri = { fsPath: "/tmp/created.xnote", path: "/tmp/created.xnote", scheme: "file", toString: () => "file:///tmp/created.xnote" };
	const cmdVscode = {
		...lifecycleVscode,
		workspace: {
			...lifecycleVscode.workspace,
			workspaceFolders: [],
			fs: {
				...lifecycleVscode.workspace.fs,
				writeFile: async (uri, bytes) => {
					createdFiles.set(uri.toString(), bytes);
				},
			},
		},
		window: {
			...lifecycleVscode.window,
			registerCustomEditorProvider: () => ({ dispose() {} }),
			showQuickPick: async (items) => {
				pickStep++;
				return pickStep === 1 ? items[0] : items[2]; // A4 Portrait + Grid
			},
			showSaveDialog: async () => newNoteUri,
		},
		commands: {
			executeCommand: async (...args) => {
				openedWith.push(args);
			},
			registerCommand: (id, cb) => {
				if (id === "xnotes.newNote") newNoteHandler = cb;
				return { dispose() {} };
			},
		},
	};
	const origLoad6 = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return cmdVscode;
		return origLoad6.call(this, request, parent, isMain);
	};
	try {
		const extPath = path.join(root, "dist/extension.js");
		const require = Module.createRequire(import.meta.url);
		delete require.cache[require.resolve(extPath)];
		const ext = require(extPath);
		ext.activate({
			extensionUri: { fsPath: root, path: root.replace(/\\/g, "/") },
			subscriptions: [],
		});
		assert.equal(typeof newNoteHandler, "function", "xnotes.newNote must be registered");
		await newNoteHandler();
		assert.ok(createdFiles.has(newNoteUri.toString()), "newNote must write target .xnote file");
		const createdArch = readXNoteArchive(createdFiles.get(newNoteUri.toString()));
		assert.equal(createdArch.manifest.writer, 67);
		assert.equal(createdArch.manifest.style.pattern, "grid");
		assert.equal(openedWith[0][0], "vscode.openWith");
		assert.equal(openedWith[0][2], "xnotes.viewer");
	} finally {
		Module._load = origLoad6;
	}
	console.log("   OK");

	console.log("\nAll smoke tests passed!");
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
