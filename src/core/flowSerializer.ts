import {
	DEFAULT_STYLE,
	headingStyle,
	INDENT_MM_PER_LEVEL,
	isDefaultFlowSettings,
	isEmptyFlow,
	type CharStyle,
	type FlowTable,
	type ParaAlign,
	type Paragraph,
	type TextFlow,
} from "./flowModel.ts";
import type { Rgba } from "./manifestTypes.ts";

// Deterministic zero-DOM serializer mirroring xnotes-android and Sponka FlowXml.kt.

const REL_WIDTH_SCALE = 10000;

interface ParaProps {
	align: ParaAlign;
	indent: number;
	breakBefore: boolean;
}

function hex(c: Rgba): string {
	const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
	return `#${h(c[0])}${h(c[1])}${h(c[2])}`;
}

function escapeAttr(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

function encodeText(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === "\t") {
			out += "<text:tab/>";
			i++;
		} else if (c === " ") {
			let j = i;
			while (j < text.length && text[j] === " ") j++;
			const n = j - i;
			if (i === 0 || j === text.length) {
				out += `<text:s text:c="${n}"/>`;
			} else if (n === 1) {
				out += " ";
			} else {
				out += ` <text:s text:c="${n - 1}"/>`;
			}
			i = j;
		} else if (c === "&") {
			out += "&amp;";
			i++;
		} else if (c === "<") {
			out += "&lt;";
			i++;
		} else if (c === ">") {
			out += "&gt;";
			i++;
		} else {
			out += c;
			i++;
		}
	}
	return out;
}

function isPlainCharStyle(s: CharStyle): boolean {
	return (
		!s.bold &&
		!s.italic &&
		!s.underline &&
		!s.strike &&
		!s.code &&
		!s.math &&
		!s.mathDisplay &&
		s.color === null &&
		s.highlight === null &&
		s.sizePt === null &&
		s.face === null
	);
}

function writtenStyle(flow: TextFlow, para: Paragraph, style: CharStyle): CharStyle {
	const s: CharStyle = style.link !== null ? { ...style, link: null } : style;
	if (para.headingLevel > 0 && s.sizePt === null) {
		const hs = headingStyle(para.headingLevel, flow.defaultSizePt);
		return { ...s, sizePt: hs.sizePt };
	}
	return s;
}

function charStyleKey(s: CharStyle): string {
	return JSON.stringify([
		s.bold,
		s.italic,
		s.underline,
		s.strike,
		s.code,
		s.math,
		s.mathDisplay,
		s.face,
		s.color ? hex(s.color) : null,
		s.highlight ? hex(s.highlight) : null,
		s.sizePt,
	]);
}

function paraPropsKey(p: ParaProps): string {
	return `${p.align}|${p.indent}|${p.breakBefore ? 1 : 0}`;
}

function isPlainParaProps(p: ParaProps): boolean {
	return p.align === "left" && p.indent === 0 && !p.breakBefore;
}

function relWidthPercent(w: number): string {
	return String(Math.round(Math.max(0.05, Math.min(1, w)) * 100));
}

function registerParagraphStyles(
	flow: TextFlow,
	para: Paragraph,
	charStyles: Map<string, { name: string; style: CharStyle }>,
	paraStyles: Map<string, { name: string; props: ParaProps }>,
	state: { hasLinks: boolean },
): void {
	const props: ParaProps = { align: para.align, indent: para.indent, breakBefore: para.breakBefore };
	if (!isPlainParaProps(props)) {
		const pk = paraPropsKey(props);
		if (!paraStyles.has(pk)) {
			paraStyles.set(pk, { name: `P${paraStyles.size + 1}`, props });
		}
	}
	for (const run of para.runs) {
		if (run.style.link !== null) state.hasLinks = true;
		const ws = writtenStyle(flow, para, run.style);
		if (!isPlainCharStyle(ws)) {
			const ck = charStyleKey(ws);
			if (!charStyles.has(ck)) {
				charStyles.set(ck, { name: `T${charStyles.size + 1}`, style: ws });
			}
		}
	}
}

function appendTextStyle(name: string, s: CharStyle): string {
	let out = `  <style:style style:name="${name}" style:family="text">\n   <style:text-properties`;
	if (s.bold) out += ' fo:font-weight="bold"';
	if (s.italic) out += ' fo:font-style="italic"';
	if (s.underline) out += ' style:text-underline-style="solid"';
	if (s.strike) out += ' style:text-line-through-style="solid"';
	if (s.code) out += ' xnotes:code="true"';
	if (s.math) out += ' xnotes:math="true"';
	if (s.mathDisplay) out += ' xnotes:math-display="true"';
	if (s.face) out += ` style:font-name="${escapeAttr(s.face)}"`;
	if (s.color) out += ` fo:color="${hex(s.color)}"`;
	if (s.highlight) out += ` fo:background-color="${hex(s.highlight)}"`;
	if (s.sizePt !== null) out += ` fo:font-size="${s.sizePt}pt"`;
	out += "/>\n  </style:style>\n";
	return out;
}

function appendParaStyle(name: string, p: ParaProps): string {
	let out = `  <style:style style:name="${name}" style:family="paragraph">\n   <style:paragraph-properties`;
	if (p.align !== "left") out += ` fo:text-align="${p.align}"`;
	if (p.indent !== 0) out += ` fo:margin-left="${p.indent * INDENT_MM_PER_LEVEL}mm" xnotes:indent="${p.indent}"`;
	if (p.breakBefore) out += ' fo:break-before="page"';
	out += "/>\n  </style:style>\n";
	return out;
}

function appendTableStyles(ordinal: number, table: FlowTable): string {
	const name = `Table${ordinal + 1}`;
	let out = "";
	if (table.width < 1 - 1e-6) {
		out += `  <style:style style:name="${name}" style:family="table">\n`;
		out += `   <style:table-properties style:rel-width="${relWidthPercent(table.width)}%" table:align="left"/>\n`;
		out += "  </style:style>\n";
	}
	for (let c = 0; c < table.widths.length; c++) {
		out += `  <style:style style:name="${name}.C${c + 1}" style:family="table-column">\n`;
		out += `   <style:table-column-properties style:rel-column-width="${Math.round(table.widths[c] * REL_WIDTH_SCALE)}*"/>\n`;
		out += "  </style:style>\n";
	}
	for (let r = 0; r < table.cells.length; r++) {
		const h = table.minHeightsPt[r] ?? 0;
		if (h <= 0) continue;
		out += `  <style:style style:name="${name}.R${r + 1}" style:family="table-row">\n`;
		out += `   <style:table-row-properties style:min-row-height="${h}pt"/>\n`;
		out += "  </style:style>\n";
	}
	return out;
}

function appendParagraph(
	flow: TextFlow,
	para: Paragraph,
	charStyles: Map<string, { name: string; style: CharStyle }>,
	paraStyles: Map<string, { name: string; props: ParaProps }>,
	pad: string,
): string {
	let out = `${pad}<text:p`;
	const props: ParaProps = { align: para.align, indent: para.indent, breakBefore: para.breakBefore };
	if (!isPlainParaProps(props)) {
		const entry = paraStyles.get(paraPropsKey(props));
		if (entry) out += ` text:style-name="${entry.name}"`;
	}
	if (para.list !== "none") out += ` xnotes:list="${para.list}"`;
	if (para.checked) out += ' xnotes:checked="true"';
	if (para.headingLevel > 0) out += ` xnotes:heading="${para.headingLevel}"`;
	if (para.codeLang !== null) out += ` xnotes:code-lang="${escapeAttr(para.codeLang)}"`;
	if (para.rule) out += ' xnotes:rule="true"';
	if (para.breakBefore && para.breakToPage != null) out += ` xnotes:break-page="${para.breakToPage}"`;
	if (para.quoteId != null) out += ` xnotes:quote="${para.quoteId}"`;
	if (para.callout) out += ` xnotes:callout="${escapeAttr(para.callout)}"`;
	out += ">";

	let activeLink: string | null = null;
	for (const run of para.runs) {
		const runLink = run.style.link ?? null;
		if (runLink !== activeLink) {
			if (activeLink !== null) out += "</text:a>";
			activeLink = runLink;
			if (activeLink !== null) {
				out += `<text:a xlink:type="simple" xlink:href="${escapeAttr(activeLink)}">`;
			}
		}
		const ws = writtenStyle(flow, para, run.style);
		const styleEntry = isPlainCharStyle(ws) ? undefined : charStyles.get(charStyleKey(ws));
		if (!styleEntry) {
			out += encodeText(run.text);
		} else {
			out += `<text:span text:style-name="${styleEntry.name}">${encodeText(run.text)}</text:span>`;
		}
	}
	if (activeLink !== null) out += "</text:a>";
	out += "</text:p>\n";
	return out;
}

function appendTable(
	flow: TextFlow,
	ordinal: number,
	table: FlowTable,
	charStyles: Map<string, { name: string; style: CharStyle }>,
	paraStyles: Map<string, { name: string; props: ParaProps }>,
): string {
	const name = `Table${ordinal + 1}`;
	const st = table.style;
	let out = `   <table:table table:name="${name}"`;
	if (table.width < 1 - 1e-6) out += ` table:style-name="${name}"`;
	out += ` xnotes:padding-pt="${st.paddingPt}"`;
	out += ` xnotes:line-width-pt="${st.lineWidthPt}"`;
	out += ` xnotes:borders="${st.borders}"`;
	if (st.lineColor) out += ` xnotes:line-color="${hex(st.lineColor)}"`;
	if (st.headerRow) out += ' xnotes:header="true"';
	if (st.banded) out += ' xnotes:banded="true"';
	if (st.tint) out += ` xnotes:tint="${hex(st.tint)}"`;
	out += ">\n";

	for (let c = 0; c < table.widths.length; c++) {
		out += `    <table:table-column table:style-name="${name}.C${c + 1}"/>\n`;
	}

	for (let r = 0; r < table.cells.length; r++) {
		const isHeader = st.headerRow && r === 0;
		if (isHeader) out += "    <table:table-header-rows>\n";
		out += "    <table:table-row";
		if ((table.minHeightsPt[r] ?? 0) > 0) out += ` table:style-name="${name}.R${r + 1}"`;
		out += ">\n";
		const row = table.cells[r];
		for (let c = 0; c < table.widths.length; c++) {
			out += '     <table:table-cell office:value-type="string">\n';
			const paras = row[c];
			if (paras && paras.length > 0) {
				for (const p of paras) {
					out += appendParagraph(flow, p, charStyles, paraStyles, "      ");
				}
			} else {
				out += "      <text:p></text:p>\n";
			}
			out += "     </table:table-cell>\n";
		}
		out += "    </table:table-row>\n";
		if (isHeader) out += "    </table:table-header-rows>\n";
	}

	out += "   </table:table>\n";
	return out;
}

export function writeFlowXml(flow: TextFlow): string {
	const charStyles = new Map<string, { name: string; style: CharStyle }>();
	const paraStyles = new Map<string, { name: string; props: ParaProps }>();
	const tables: { ordinal: number; table: FlowTable }[] = [];
	const state = { hasLinks: false };

	for (const block of flow.blocks) {
		if (block.kind === "para") {
			registerParagraphStyles(flow, block.para, charStyles, paraStyles, state);
		} else {
			tables.push({ ordinal: tables.length, table: block.table });
			for (const row of block.table.cells) {
				for (const cell of row) {
					for (const p of cell) {
						registerParagraphStyles(flow, p, charStyles, paraStyles, state);
					}
				}
			}
		}
	}

	let out = '<?xml version="1.0" encoding="UTF-8"?>\n';
	out += "<office:document-content";
	out += ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"';
	out += ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"';
	if (tables.length > 0) out += ' xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"';
	if (state.hasLinks) out += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
	out += ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
	out += ' xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"';
	out += ' xmlns:xnotes="urn:xnotes:flow:1.0"';
	out += ' office:version="1.2"';
	out += ` xnotes:margin-left-mm="${flow.margins.leftMm}"`;
	out += ` xnotes:margin-top-mm="${flow.margins.topMm}"`;
	out += ` xnotes:margin-right-mm="${flow.margins.rightMm}"`;
	out += ` xnotes:margin-bottom-mm="${flow.margins.bottomMm}"`;
	out += ` xnotes:default-face="${escapeAttr(flow.defaultFace)}"`;
	out += ` xnotes:default-size-pt="${flow.defaultSizePt}"`;
	if (flow.defaultColor) out += ` xnotes:default-color="${hex(flow.defaultColor)}"`;
	if (flow.monoFace !== "mono") out += ` xnotes:mono-face="${escapeAttr(flow.monoFace)}"`;
	out += ">\n";

	out += " <office:automatic-styles>\n";
	for (const { name, style } of charStyles.values()) out += appendTextStyle(name, style);
	for (const { name, props } of paraStyles.values()) out += appendParaStyle(name, props);
	for (const t of tables) out += appendTableStyles(t.ordinal, t.table);
	out += " </office:automatic-styles>\n";

	out += " <office:body>\n  <office:text>\n";
	let tableIdx = 0;
	let i = 0;
	while (i < flow.blocks.length) {
		const block = flow.blocks[i];
		if (block.kind === "table") {
			out += appendTable(flow, tableIdx++, block.table, charStyles, paraStyles);
			i++;
			continue;
		}
		const kind = block.para.list;
		if (kind === "none") {
			out += appendParagraph(flow, block.para, charStyles, paraStyles, "   ");
			i++;
		} else {
			out += `   <text:list xnotes:list="${kind}">\n`;
			while (i < flow.blocks.length) {
				const cur = flow.blocks[i];
				if (cur.kind !== "para" || cur.para.list !== kind) break;
				const start = cur.para.listStart;
				out +=
					start == null
						? "    <text:list-item>\n"
						: `    <text:list-item text:start-value="${start}">\n`;
				out += appendParagraph(flow, cur.para, charStyles, paraStyles, "     ");
				out += "    </text:list-item>\n";
				i++;
			}
			out += "   </text:list>\n";
		}
	}
	out += "  </office:text>\n </office:body>\n</office:document-content>\n";
	return out;
}

export function serializeFlowOrNull(flow: TextFlow): string | null {
	if (isEmptyFlow(flow) && isDefaultFlowSettings(flow)) return null;
	return writeFlowXml(flow);
}

// Keep unused DEFAULT_STYLE check clean if needed externally
export { DEFAULT_STYLE };
