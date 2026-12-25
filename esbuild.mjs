import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";

const args = new Set(process.argv.slice(2));
const prod = args.has("--production");
const watch = args.has("--watch");

const distWebview = path.resolve("dist/webview");
const distKatex = path.join(distWebview, "katex");
const distKatexFonts = path.join(distKatex, "fonts");

function copyStaticAssets() {
	fs.mkdirSync(distKatexFonts, { recursive: true });

	// Webview stylesheet
	fs.copyFileSync(path.resolve("src/webview/styles.css"), path.join(distWebview, "styles.css"));

	// PDF.js worker
	const pdfWorkerCandidates = [
		"node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
		"node_modules/pdfjs-dist/build/pdf.worker.mjs",
	];
	const pdfWorkerSrc = pdfWorkerCandidates.find((p) => fs.existsSync(path.resolve(p)));
	if (!pdfWorkerSrc) {
		throw new Error(`Could not find pdf.js worker in: ${pdfWorkerCandidates.join(", ")}`);
	}
	fs.copyFileSync(path.resolve(pdfWorkerSrc), path.join(distWebview, "pdf.worker.min.mjs"));

	// KaTeX CSS & woff2 fonts
	fs.copyFileSync(path.resolve("node_modules/katex/dist/katex.min.css"), path.join(distKatex, "katex.min.css"));
	const katexFontsDir = path.resolve("node_modules/katex/dist/fonts");
	for (const entry of fs.readdirSync(katexFontsDir)) {
		if (entry.endsWith(".woff2")) {
			fs.copyFileSync(path.join(katexFontsDir, entry), path.join(distKatexFonts, entry));
		}
	}
}

const extensionOptions = {
	entryPoints: ["src/extension.ts"],
	bundle: true,
	outfile: "dist/extension.js",
	format: "cjs",
	platform: "node",
	target: "node18",
	external: ["vscode"],
	minify: prod,
	sourcemap: prod ? false : "inline",
	logLevel: "info",
};

const webviewOptions = {
	entryPoints: ["src/webview/main.ts"],
	bundle: true,
	outfile: "dist/webview/main.js",
	format: "iife",
	platform: "browser",
	target: "es2022",
	mainFields: ["browser", "module", "main"],
	conditions: ["browser", "import", "default"],
	minify: prod,
	sourcemap: prod ? false : "inline",
	logLevel: "info",
};

copyStaticAssets();

if (watch) {
	const [extCtx, webCtx] = await Promise.all([
		esbuild.context(extensionOptions),
		esbuild.context(webviewOptions),
	]);
	await Promise.all([extCtx.watch(), webCtx.watch()]);
	console.log("watching extension and webview...");
} else {
	await Promise.all([esbuild.build(extensionOptions), esbuild.build(webviewOptions)]);
	console.log("built dist/extension.js and dist/webview/main.js");
}
