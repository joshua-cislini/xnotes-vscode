// Pure, zero-DOM types mirroring the xnote manifest.json schema (format "xnote", version 1).
// Index signatures preserve unknown fields written by xnotes-android and Sponka on round-trip.

export type Rgba = [number, number, number, number];
export type Point = [number, number];

export interface StrokeConfig {
	base_width: number;
	pressure_enabled: boolean;
	pressure_min_factor: number;
	direction_strength: number;
	rgba?: Rgba; // absent on old strokes, which load as the legacy green
	speed_strength?: number;
	speed_smoothing?: number; // blur of the speed pen's width along the path, in pen widths
	speed_top?: number; // speed in dp/ms where the speed pen is thinnest
	taper_enabled?: boolean;
	taper_min_factor?: number;
	neon?: boolean;
	neon_strength?: number;
	dash_length?: number;
	dash_gap?: number;
	highlighter_alpha?: number;
	highlighter_inverse?: boolean;
	highlighter_square_tip?: boolean;
	highlighter_behind?: boolean;
	opacity?: number;
	[key: string]: unknown;
}

export interface StrokeItem {
	kind: "stroke";
	tool: string; // "pen", "dashed", "calligraphy", "speed", "taper", "highlighter"
	config: StrokeConfig;
	samples: number[][]; // [x, y, p], or [x, y, p, t, w] on the speed pen, w its kept width factor
	smooth_scale?: number;
	straight?: boolean;
	speed_scale?: number;
	cuts?: number[][]; // [x, y, nx, ny] edges Insert space cut the ink along; it shows only behind each normal
	id?: number;
	locked?: boolean;
	group?: number;
	link?: string;
	rec?: number;
	rec_ms?: number;
	[key: string]: unknown;
}

export interface ShapeItem {
	kind: "shape";
	shape: string; // "line", "arrow", "rectangle", "ellipse", "triangle", "polygon", "axes", "numberline", "spline", "function", ...
	start: Point;
	end: Point;
	stroke_rgba: Rgba | null;
	stroke_width: number;
	fill_rgba: Rgba | null;
	points?: number[][]; // absolute px vertices for polygon / polyline / curve / function (an empty point breaks the run), control points for spline
	neon?: boolean;
	neon_strength?: number;
	dashed?: boolean;
	dash_length?: number;
	dash_gap?: number;
	angle?: number; // radians, clockwise, about the box center; axes only
	id?: number;
	locked?: boolean;
	group?: number;
	link?: string;
	rec?: number;
	rec_ms?: number;
	[key: string]: unknown;
}

export interface ImageItem {
	kind: "image";
	asset: string; // path inside the zip, e.g. "assets/image-000.png"
	rect: [number, number, number, number]; // x, y, w, h
	src_w: number;
	src_h: number;
	angle: number; // radians, clockwise, about the rect center
	orientation?: number; // extra quarter-turn in degrees (0/90/180/270)
	flip?: string; // "x", "y" or "xy", mirrored after orientation and before angle
	part?: [number, number, number, number]; // x, y, w, h fractions of the image the rect shows
	id?: number;
	locked?: boolean;
	group?: number;
	link?: string;
	rec?: number;
	rec_ms?: number;
	[key: string]: unknown;
}

export interface TableItem {
	kind: "table";
	rect: [number, number, number, number]; // x, y, w, h
	cols: number[]; // fractions of width, sum ~= 1
	rows: number[]; // fractions of height, sum ~= 1
	stroke_rgba: Rgba | null;
	stroke_width: number;
	id?: number;
	locked?: boolean;
	group?: number;
	link?: string;
	rec?: number;
	rec_ms?: number;
	[key: string]: unknown;
}

export type TextAlign = "left" | "center" | "right";

export interface TextItem {
	kind: "text";
	pos: Point; // top-left
	width: number; // word-wrap box width
	text: string;
	rgba: Rgba;
	point_size: number;
	height?: number;
	font_face?: string; // "mono" (default) | "sans" | "serif" | "hand"
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strike?: boolean;
	align?: TextAlign;
	math?: boolean; // text is LaTeX, drawn as a formula
	link?: string; // "xnotes-doc:..." links to a stored document and draw a paperclip
	id?: number;
	locked?: boolean;
	group?: number;
	rec?: number;
	rec_ms?: number;
	[key: string]: unknown;
}

// A dropped colour's area: an SVG path in the unit box, stretched over rect.
export interface FillItem {
	kind: "fill";
	rect: [number, number, number, number]; // x, y, w, h
	path?: string;
	fill_rgba: Rgba | null;
	flip?: string; // "x", "y" or "xy", mirrored in the box
	angle?: number; // radians, clockwise, about the box center
	id?: number;
	locked?: boolean;
	group?: number;
	link?: string;
	rec?: number;
	rec_ms?: number;
	[key: string]: unknown;
}

export type TapeMode = "straight" | "rectangle" | "freehand";
export type TapePattern = "solid" | "stripes" | "dots" | "grid";

// Study tape laid over the page to cover content; peeling state is view-only and never saved.
export interface TapeItem {
	kind: "tape";
	mode: TapeMode;
	points: Point[]; // 2 points for straight/rectangle axis; polyline for freehand
	width: number;
	rgba: Rgba;
	pattern?: TapePattern;
	id?: number;
	locked?: boolean;
	group?: number;
	link?: string;
	rec?: number;
	rec_ms?: number;
	[key: string]: unknown;
}

// Embedded audio recording pill pointing to an asset inside assets/.
export interface AudioItem {
	kind: "audio";
	asset: string;
	rect: [number, number, number, number]; // x, y, w, h
	rid?: number;
	name?: string;
	duration_ms?: number;
	peaks?: string; // base64-encoded waveform peak bytes
	id?: number;
	locked?: boolean;
	group?: number;
	link?: string;
	[key: string]: unknown;
}

export type Item = StrokeItem | ShapeItem | ImageItem | TableItem | TextItem | FillItem | TapeItem | AudioItem;

// Blank room Insert space opened: a band `size` px tall from `at` px down, or wide from `at` px across when sideways.
export interface Room {
	at: number;
	size: number;
	sideways?: boolean;
	[key: string]: unknown;
}

export interface PageStyle {
	page_color?: Rgba;
	pattern?: string; // "grid", "lines", "dots", "none"
	template?: string; // any other template, which only the app draws
	spacing?: number;
	pattern_color?: Rgba; // defaults to grey 50% (150,150,150,128)
	text_color?: Rgba; // the page's own flow text colour
	[key: string]: unknown;
}

export interface Bookmark {
	page: number;
	label: string;
	[key: string]: unknown;
}

export interface Page {
	width: number;
	height: number;
	pdf_page: number | null;
	pdf_turn?: number; // clockwise quarter turns of the PDF page
	cover?: boolean;
	items: Item[];
	style?: PageStyle; // per-field override; missing fields inherit from the document style
	margins?: Record<string, unknown>;
	text_margins?: Record<string, unknown>;
	rooms?: Room[];
	deleted?: number;
	deleted_from?: number;
	deleted_bookmarks?: string[];
	[key: string]: unknown;
}

export interface Manifest {
	format: string;
	version: number;
	writer?: number;
	created?: string;
	dpi?: number;
	has_pdf?: boolean;
	bookmarks?: (Bookmark | unknown)[];
	style?: PageStyle;
	margins?: Record<string, unknown>;
	new_page_size?: Record<string, unknown>;
	new_page_style?: string;
	pages: Page[];
	[key: string]: unknown;
}
