import {
	createEmptyFlow,
	DEFAULT_STYLE,
	emptyParagraph,
	MAX_HEADING,
	MAX_INDENT,
	normalizedWidths,
	plainText,
	type CharStyle,
	type FlowBlock,
	type FlowTable,
	type Paragraph,
	type Run,
	type TextFlow,
} from "./flowModel.ts";

// Bidirectional zero-DOM Markdown <-> TextFlow bridge matching xnotes-android MarkdownParser.kt conventions.

const LANG_ALIASES: Record<string, string> = {
	js: "javascript",
	jsx: "javascript",
	py: "python",
	kt: "kotlin",
	kts: "kotlin",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	"c++": "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	ts: "typescript",
	mts: "typescript",
	cts: "typescript",
	golang: "go",
	rs: "rust",
	htm: "html",
	xhtml: "html",
	yml: "yaml",
	patch: "diff",
	docker: "dockerfile",
	containerfile: "dockerfile",
	svg: "xml",
};

const HIGHLIGHT_COLOR: [number, number, number, number] = [255, 235, 118, 255];

export function normalizeCodeLang(id: string): string {
	const key = id.trim().toLowerCase();
	return LANG_ALIASES[key] ?? key;
}

// ── TextFlow → Markdown ────────────────────────────────────────────────────

function runsToMarkdown(runs: Run[]): string {
	let out = "";
	for (const r of runs) {
		if (!r.text) continue;
		const s = r.style;
		if (s.math) {
			out += s.mathDisplay ? `$$${r.text}$$` : `$${r.text}$`;
			continue;
		}
		if (s.code) {
			const tick = r.text.includes("`") ? "``" : "`";
			out += `${tick}${r.text}${tick}`;
			continue;
		}
		let seg = r.text;
		if (s.underline) seg = `<u>${seg}</u>`;
		if (s.highlight) seg = `==${seg}==`;
		if (s.strike) seg = `~~${seg}~~`;
		if (s.bold && s.italic) seg = `***${seg}***`;
		else if (s.bold) seg = `**${seg}**`;
		else if (s.italic) seg = `*${seg}*`;
		if (s.link) seg = `[${seg}](${s.link})`;
		out += seg;
	}
	return out;
}

function tableToMarkdown(table: FlowTable): string[] {
	const lines: string[] = [];
	const cols = table.widths.length;
	const formatRow = (row: Paragraph[][]) =>
		`| ${Array.from({ length: cols }, (_, c) => {
			const cell = row[c] ?? [];
			return cell.map((p) => runsToMarkdown(p.runs).replace(/\|/g, "\\|")).join(" ");
		}).join(" | ")} |`;

	if (table.cells.length === 0) return lines;
	lines.push(formatRow(table.cells[0]));
	lines.push(`| ${Array.from({ length: cols }, () => "---").join(" | ")} |`);
	for (let r = 1; r < table.cells.length; r++) {
		lines.push(formatRow(table.cells[r]));
	}
	return lines;
}

export function flowToMarkdown(flow: TextFlow): string {
	const lines: string[] = [];
	let i = 0;
	let lastQuoteId: number | null = null;

	while (i < flow.blocks.length) {
		const b = flow.blocks[i];
		if (b.kind === "table") {
			lastQuoteId = null;
			if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
			lines.push(...tableToMarkdown(b.table));
			lines.push("");
			i++;
			continue;
		}

		const p = b.para;
		if (p.breakBefore) {
			lines.push("\\pagebreak");
		}

		// Group consecutive code lines with the same language into a fenced block.
		if (p.codeLang !== null) {
			lastQuoteId = null;
			const lang = p.codeLang;
			lines.push(`\`\`\`${lang}`);
			while (i < flow.blocks.length) {
				const cur = flow.blocks[i];
				if (cur.kind !== "para" || cur.para.codeLang !== lang) break;
				lines.push(plainText(cur.para));
				i++;
			}
			lines.push("```");
			continue;
		}

		if (p.rule) {
			lastQuoteId = null;
			lines.push("---");
			i++;
			continue;
		}

		if (p.quoteId != null || p.callout) {
			const qid = p.quoteId ?? -1;
			if (p.callout && lastQuoteId !== qid) {
				lines.push(`> [!${p.callout.toUpperCase()}]`);
			}
			lastQuoteId = qid;
			lines.push(`> ${runsToMarkdown(p.runs)}`);
			i++;
			continue;
		}
		lastQuoteId = null;

		if (p.headingLevel > 0) {
			const lvl = Math.min(MAX_HEADING, Math.max(1, p.headingLevel));
			lines.push(`${"#".repeat(lvl)} ${runsToMarkdown(p.runs)}`);
			i++;
			continue;
		}

		const indent = "  ".repeat(Math.min(MAX_INDENT, Math.max(0, p.indent)));
		if (p.list === "bullet") {
			lines.push(`${indent}- ${runsToMarkdown(p.runs)}`);
		} else if (p.list === "ordered") {
			const num = p.listStart ?? 1;
			lines.push(`${indent}${num}. ${runsToMarkdown(p.runs)}`);
		} else if (p.list === "check") {
			lines.push(`${indent}- [${p.checked ? "x" : " "}] ${runsToMarkdown(p.runs)}`);
		} else {
			lines.push(`${indent}${runsToMarkdown(p.runs)}`);
		}
		i++;
	}

	return lines.join("\n").replace(/\n+$/, "");
}

// ── Markdown → TextFlow ────────────────────────────────────────────────────

function appendRun(out: Run[], text: string, style: CharStyle): void {
	if (!text) return;
	const last = out[out.length - 1];
	if (last && sameStyle(last.style, style)) {
		last.text += text;
	} else {
		out.push({ text, style });
	}
}

function sameStyle(a: CharStyle, b: CharStyle): boolean {
	return (
		a.bold === b.bold &&
		a.italic === b.italic &&
		a.underline === b.underline &&
		a.strike === b.strike &&
		a.code === b.code &&
		a.math === b.math &&
		a.mathDisplay === b.mathDisplay &&
		a.link === b.link &&
		a.face === b.face &&
		a.sizePt === b.sizePt &&
		sameRgba(a.color, b.color) &&
		sameRgba(a.highlight, b.highlight)
	);
}

function sameRgba(a: CharStyle["color"], b: CharStyle["color"]): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function parseInlineRuns(text: string, base: CharStyle, out: Run[]): void {
	let i = 0;
	while (i < text.length) {
		// Display math: $$...$$
		if (text.startsWith("$$", i)) {
			const end = text.indexOf("$$", i + 2);
			if (end > i + 2) {
				appendRun(out, text.slice(i + 2, end), { ...base, math: true, mathDisplay: true });
				i = end + 2;
				continue;
			}
		}
		// Inline math: $...$
		if (text[i] === "$" && text[i + 1] !== " " && text[i + 1] !== "$") {
			const end = text.indexOf("$", i + 1);
			if (end > i + 1 && text[end - 1] !== " ") {
				appendRun(out, text.slice(i + 1, end), { ...base, math: true, mathDisplay: false });
				i = end + 1;
				continue;
			}
		}
		// Inline code: ``...`` or `...`
		if (text[i] === "`") {
			const dbl = text.startsWith("``", i);
			const delim = dbl ? "``" : "`";
			const end = text.indexOf(delim, i + delim.length);
			if (end > i + delim.length) {
				appendRun(out, text.slice(i + delim.length, end), { ...base, code: true });
				i = end + delim.length;
				continue;
			}
		}
		// Link: [label](url)
		if (text[i] === "[") {
			const closeBracket = text.indexOf("]", i + 1);
			if (closeBracket > i && text[closeBracket + 1] === "(") {
				const closeParen = text.indexOf(")", closeBracket + 2);
				if (closeParen > closeBracket + 2) {
					const label = text.slice(i + 1, closeBracket);
					const href = text.slice(closeBracket + 2, closeParen).trim();
					parseInlineRuns(label, { ...base, link: href || null }, out);
					i = closeParen + 1;
					continue;
				}
			}
		}
		// Underline: <u>...</u>
		if (text.startsWith("<u>", i)) {
			const end = text.indexOf("</u>", i + 3);
			if (end > i + 3) {
				parseInlineRuns(text.slice(i + 3, end), { ...base, underline: true }, out);
				i = end + 4;
				continue;
			}
		}
		// Bold + Italic: ***...***
		if (text.startsWith("***", i)) {
			const end = text.indexOf("***", i + 3);
			if (end > i + 3) {
				parseInlineRuns(text.slice(i + 3, end), { ...base, bold: true, italic: true }, out);
				i = end + 3;
				continue;
			}
		}
		// Bold: **...**
		if (text.startsWith("**", i)) {
			const end = text.indexOf("**", i + 2);
			if (end > i + 2) {
				parseInlineRuns(text.slice(i + 2, end), { ...base, bold: true }, out);
				i = end + 2;
				continue;
			}
		}
		// Strikethrough: ~~...~~
		if (text.startsWith("~~", i)) {
			const end = text.indexOf("~~", i + 2);
			if (end > i + 2) {
				parseInlineRuns(text.slice(i + 2, end), { ...base, strike: true }, out);
				i = end + 2;
				continue;
			}
		}
		// Highlight: ==...==
		if (text.startsWith("==", i)) {
			const end = text.indexOf("==", i + 2);
			if (end > i + 2) {
				parseInlineRuns(text.slice(i + 2, end), { ...base, highlight: HIGHLIGHT_COLOR }, out);
				i = end + 2;
				continue;
			}
		}
		// Italic: *...*
		if (text[i] === "*" && text[i + 1] !== "*" && text[i + 1] !== " ") {
			const end = text.indexOf("*", i + 1);
			if (end > i + 1 && text[end - 1] !== " ") {
				parseInlineRuns(text.slice(i + 1, end), { ...base, italic: true }, out);
				i = end + 1;
				continue;
			}
		}
		// Plain character
		appendRun(out, text[i], base);
		i++;
	}
}

function splitTableRow(line: string): string[] {
	let s = line.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|")) s = s.slice(0, -1);
	const cells: string[] = [];
	let cur = "";
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "\\" && s[i + 1] === "|") {
			cur += "|";
			i++;
		} else if (s[i] === "|") {
			cells.push(cur.trim());
			cur = "";
		} else {
			cur += s[i];
		}
	}
	cells.push(cur.trim());
	return cells;
}

function isTableSeparator(line: string): boolean {
	const cells = splitTableRow(line);
	return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s+/g, "")));
}

export function markdownToFlow(md: string, base?: Partial<TextFlow>): TextFlow {
	const flow = createEmptyFlow(base);
	const blocks: FlowBlock[] = [];
	const lines = md.replace(/\r\n?/g, "\n").split("\n");

	let pendingBreak = false;
	let quoteCounter = 0;
	let currentQuoteId: number | null = null;
	let currentCallout: string | null = null;

	const attachBreak = (p: Paragraph) => {
		if (pendingBreak) {
			p.breakBefore = true;
			pendingBreak = false;
		}
	};

	let i = 0;
	while (i < lines.length) {
		const raw = lines[i];
		const trimmed = raw.trim();

		// Page break directive
		if (/^\\(pagebreak|newpage)$/.test(trimmed)) {
			pendingBreak = true;
			currentQuoteId = null;
			currentCallout = null;
			i++;
			continue;
		}

		// Fenced code block
		const fenceMatch = /^```(.*)$/.exec(trimmed);
		if (fenceMatch) {
			currentQuoteId = null;
			currentCallout = null;
			const lang = normalizeCodeLang(fenceMatch[1] ?? "");
			i++;
			let first = true;
			while (i < lines.length && lines[i].trim() !== "```") {
				const p = emptyParagraph();
				p.codeLang = lang;
				if (lines[i].length > 0) {
					p.runs.push({ text: lines[i], style: { ...DEFAULT_STYLE } });
				}
				if (first) {
					attachBreak(p);
					first = false;
				}
				blocks.push({ kind: "para", para: p });
				i++;
			}
			if (first) {
				const p = emptyParagraph();
				p.codeLang = lang;
				attachBreak(p);
				blocks.push({ kind: "para", para: p });
			}
			if (i < lines.length) i++; // skip closing fence
			continue;
		}

		// GitHub pipe table
		if (raw.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
			currentQuoteId = null;
			currentCallout = null;
			const headerCells = splitTableRow(raw);
			const cols = Math.max(1, headerCells.length);
			const rows: Paragraph[][][] = [];
			const toCellParas = (cellText: string): Paragraph[] => {
				const p = emptyParagraph();
				parseInlineRuns(cellText, DEFAULT_STYLE, p.runs);
				return [p];
			};
			rows.push(Array.from({ length: cols }, (_, c) => toCellParas(headerCells[c] ?? "")));
			i += 2;
			while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim().length > 0) {
				const dataCells = splitTableRow(lines[i]);
				rows.push(Array.from({ length: cols }, (_, c) => toCellParas(dataCells[c] ?? "")));
				i++;
			}
			const table: FlowTable = {
				widths: normalizedWidths(Array.from({ length: cols }, () => 1 / cols)),
				minHeightsPt: rows.map(() => 0),
				style: {
					paddingPt: 4,
					lineColor: null,
					lineWidthPt: 0.75,
					borders: "all",
					headerRow: true,
					banded: false,
					tint: null,
				},
				width: 1,
				cells: rows,
			};
			blocks.push({ kind: "table", table });
			continue;
		}

		// Horizontal rule
		if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
			currentQuoteId = null;
			currentCallout = null;
			const p = emptyParagraph();
			p.rule = true;
			attachBreak(p);
			blocks.push({ kind: "para", para: p });
			i++;
			continue;
		}

		// Quote / Callout
		if (trimmed.startsWith(">")) {
			const content = trimmed.replace(/^>\s?/, "");
			const calloutMatch = /^\[!([A-Za-z]+)\]\s*$/.exec(content);
			if (calloutMatch) {
				quoteCounter++;
				currentQuoteId = quoteCounter;
				currentCallout = calloutMatch[1].toLowerCase();
				i++;
				continue;
			}
			if (currentQuoteId === null) {
				quoteCounter++;
				currentQuoteId = quoteCounter;
				currentCallout = null;
			}
			const p = emptyParagraph();
			p.quoteId = currentQuoteId;
			if (currentCallout) p.callout = currentCallout;
			attachBreak(p);
			parseInlineRuns(content, DEFAULT_STYLE, p.runs);
			blocks.push({ kind: "para", para: p });
			i++;
			continue;
		}
		currentQuoteId = null;
		currentCallout = null;

		// Heading
		const hMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
		if (hMatch) {
			const p = emptyParagraph();
			p.headingLevel = Math.min(MAX_HEADING, hMatch[1].length);
			attachBreak(p);
			parseInlineRuns(hMatch[2], DEFAULT_STYLE, p.runs);
			blocks.push({ kind: "para", para: p });
			i++;
			continue;
		}

		// Indentation for list items
		const leadingSpaces = raw.match(/^ */)?.[0].length ?? 0;
		const indent = Math.min(MAX_INDENT, Math.floor(leadingSpaces / 2));

		// Check list: - [ ] / - [x]
		const checkMatch = /^[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(trimmed);
		if (checkMatch) {
			const p = emptyParagraph();
			p.list = "check";
			p.checked = checkMatch[1].toLowerCase() === "x";
			p.indent = indent;
			attachBreak(p);
			parseInlineRuns(checkMatch[2], DEFAULT_STYLE, p.runs);
			blocks.push({ kind: "para", para: p });
			i++;
			continue;
		}

		// Bullet list: - / * / +
		const bulletMatch = /^[-*+]\s+(.*)$/.exec(trimmed);
		if (bulletMatch) {
			const p = emptyParagraph();
			p.list = "bullet";
			p.indent = indent;
			attachBreak(p);
			parseInlineRuns(bulletMatch[1], DEFAULT_STYLE, p.runs);
			blocks.push({ kind: "para", para: p });
			i++;
			continue;
		}

		// Ordered list: 1. ...
		const ordMatch = /^(\d+)\.\s+(.*)$/.exec(trimmed);
		if (ordMatch) {
			const p = emptyParagraph();
			p.list = "ordered";
			p.indent = indent;
			const startNum = parseInt(ordMatch[1], 10);
			if (startNum !== 1) p.listStart = startNum;
			attachBreak(p);
			parseInlineRuns(ordMatch[2], DEFAULT_STYLE, p.runs);
			blocks.push({ kind: "para", para: p });
			i++;
			continue;
		}

		// Plain or blank paragraph
		const p = emptyParagraph();
		attachBreak(p);
		if (raw.trim().length > 0) {
			parseInlineRuns(raw.trim(), DEFAULT_STYLE, p.runs);
		}
		blocks.push({ kind: "para", para: p });
		i++;
	}

	flow.blocks = blocks;
	return flow;
}
