import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { zipSync, strToU8 } from "fflate";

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
	const mockVscode = {
		window: {
			registerCustomEditorProvider(viewType, provider, options) {
				registered.push({ viewType, provider, options });
				return { dispose() {} };
			},
			showWarningMessage() {},
			showErrorMessage() {},
		},
		workspace: {
			fs: { readFile: async () => new Uint8Array() },
			getConfiguration: () => ({ get: (_k, d) => d }),
			onDidChangeConfiguration: () => ({ dispose() {} }),
			createFileSystemWatcher: () => ({
				onDidChange: () => ({ dispose() {} }),
				onDidCreate: () => ({ dispose() {} }),
				dispose() {},
			}),
		},
		Uri: {
			joinPath: (base, ...segs) => ({ fsPath: path.join(base.fsPath, ...segs), path: path.posix.join(base.path, ...segs) }),
			file: (p) => ({ fsPath: p, path: p.replace(/\\/g, "/") }),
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
		if (request === "vscode") return mockVscode;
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
		ext.activate(context);
		assert.equal(registered.length, 1, "Expected 1 custom editor registration");
		assert.equal(registered[0].viewType, "xnotes.viewer", "Expected viewType xnotes.viewer");
		assert.equal(registered[0].options.webviewOptions.retainContextWhenHidden, true);
		assert.equal(context.subscriptions.length, 1, "Registration disposable should be added to context.subscriptions");
	} finally {
		Module._load = origLoad;
	}
	console.log("   OK");
	console.log("\nAll smoke tests passed!");
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
