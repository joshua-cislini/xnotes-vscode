import type { AudioItem } from "../core/manifestTypes.ts";
import { audioMimeForPath, formatAudioTime } from "../core/tapeAudio.ts";

// Floating webview audio player controller for embedded .xnote audio pills.
// Lazily fetches audio bytes on demand from the extension host via onRequestAsset.

export interface AudioPlaybackSnapshot {
	item: AudioItem;
	pageIndex: number;
	playing: boolean;
	playheadMs: number;
}

const SPEED_OPTIONS = [1, 1.25, 1.5, 2] as const;

export class AudioPlayerController {
	readonly el: HTMLElement;
	private readonly audio: HTMLAudioElement;
	private readonly playBtn: HTMLButtonElement;
	private readonly titleEl: HTMLElement;
	private readonly timeEl: HTMLElement;
	private readonly scrubInput: HTMLInputElement;
	private readonly speedBtn: HTMLButtonElement;
	private readonly closeBtn: HTMLButtonElement;

	private readonly blobUrls = new Map<string, string>();
	private readonly pendingAssets = new Map<
		string,
		Array<{ resolve: (url: string | null) => void }>
	>();

	private currentItem: AudioItem | null = null;
	private currentPageIndex = -1;
	private currentDurationMs = 0;
	private speedIndex = 0;
	private scrubbing = false;
	private tickRaf: number | null = null;
	private lastTickAt = 0;

	private readonly onRequestAsset: (asset: string) => void;
	private readonly onChange: (pageIndex: number) => void;
	private readonly onError: (message: string) => void;

	constructor(opts: {
		onRequestAsset: (asset: string) => void;
		onChange: (pageIndex: number) => void;
		onError: (message: string) => void;
	}) {
		this.onRequestAsset = opts.onRequestAsset;
		this.onChange = opts.onChange;
		this.onError = opts.onError;

		this.audio = document.createElement("audio");
		this.audio.preload = "metadata";

		const bar = document.createElement("div");
		bar.className = "xnote-audio-bar";
		bar.hidden = true;
		bar.setAttribute("role", "region");
		bar.setAttribute("aria-label", "Audio playback controls");

		this.playBtn = document.createElement("button");
		this.playBtn.type = "button";
		this.playBtn.className = "xnote-btn xnote-audio-play-btn";
		this.playBtn.setAttribute("aria-label", "Play or pause audio");
		this.playBtn.textContent = "Play";
		this.playBtn.addEventListener("click", () => {
			if (!this.currentItem) return;
			if (this.audio.paused) {
				void this.audio.play().catch((err) => {
					this.onError(`Could not play audio: ${err instanceof Error ? err.message : String(err)}`);
				});
			} else {
				this.audio.pause();
			}
		});

		this.titleEl = document.createElement("span");
		this.titleEl.className = "xnote-audio-title";

		this.scrubInput = document.createElement("input");
		this.scrubInput.type = "range";
		this.scrubInput.className = "xnote-audio-scrub";
		this.scrubInput.min = "0";
		this.scrubInput.max = "1000";
		this.scrubInput.step = "1";
		this.scrubInput.value = "0";
		this.scrubInput.setAttribute("aria-label", "Seek audio position");
		this.scrubInput.addEventListener("pointerdown", () => {
			this.scrubbing = true;
		});
		this.scrubInput.addEventListener("pointerup", () => {
			this.scrubbing = false;
		});
		this.scrubInput.addEventListener("input", () => {
			const dur = this.effectiveDurationMs();
			if (dur > 0) {
				const ms = (Number(this.scrubInput.value) / 1000) * dur;
				this.audio.currentTime = ms / 1000;
				this.updateUi(ms);
				if (this.currentPageIndex >= 0) this.onChange(this.currentPageIndex);
			}
		});

		this.timeEl = document.createElement("span");
		this.timeEl.className = "xnote-audio-time";

		this.speedBtn = document.createElement("button");
		this.speedBtn.type = "button";
		this.speedBtn.className = "xnote-btn xnote-mini-btn";
		this.speedBtn.title = "Playback speed";
		this.speedBtn.setAttribute("aria-label", "Cycle playback speed");
		this.speedBtn.textContent = "1×";
		this.speedBtn.addEventListener("click", () => {
			this.speedIndex = (this.speedIndex + 1) % SPEED_OPTIONS.length;
			const rate = SPEED_OPTIONS[this.speedIndex];
			this.audio.playbackRate = rate;
			this.speedBtn.textContent = `${rate}×`;
		});

		this.closeBtn = document.createElement("button");
		this.closeBtn.type = "button";
		this.closeBtn.className = "xnote-btn xnote-mini-btn";
		this.closeBtn.title = "Close audio player";
		this.closeBtn.setAttribute("aria-label", "Close audio player");
		this.closeBtn.textContent = "×";
		this.closeBtn.addEventListener("click", () => this.stop());

		bar.append(this.playBtn, this.titleEl, this.scrubInput, this.timeEl, this.speedBtn, this.closeBtn);
		this.el = bar;

		this.audio.addEventListener("play", () => {
			this.syncPlayingUi();
			this.startTickLoop();
			if (this.currentPageIndex >= 0) this.onChange(this.currentPageIndex);
		});
		this.audio.addEventListener("pause", () => {
			this.stopTickLoop();
			this.syncPlayingUi();
			this.updateUi();
			if (this.currentPageIndex >= 0) this.onChange(this.currentPageIndex);
		});
		this.audio.addEventListener("ended", () => {
			this.stopTickLoop();
			this.syncPlayingUi();
			this.updateUi(0);
			if (this.currentPageIndex >= 0) this.onChange(this.currentPageIndex);
		});
		this.audio.addEventListener("loadedmetadata", () => {
			if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
				this.currentDurationMs = Math.max(this.currentDurationMs, Math.round(this.audio.duration * 1000));
			}
			this.updateUi();
		});
		this.audio.addEventListener("timeupdate", () => {
			if (!this.scrubbing) this.updateUi();
		});
		this.audio.addEventListener("error", () => {
			if (!this.currentItem) return;
			this.stopTickLoop();
			this.syncPlayingUi();
			this.onError(`Could not decode audio "${this.currentItem.name || this.currentItem.asset}".`);
		});
	}

	private effectiveDurationMs(): number {
		if (this.currentDurationMs > 0) return this.currentDurationMs;
		if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
			return Math.round(this.audio.duration * 1000);
		}
		return this.currentItem?.duration_ms ?? 0;
	}

	private syncPlayingUi(): void {
		const playing = !this.audio.paused && !this.audio.ended;
		this.playBtn.textContent = playing ? "Pause" : "Play";
		this.playBtn.setAttribute("aria-pressed", String(playing));
	}

	private updateUi(overrideMs?: number): void {
		const dur = this.effectiveDurationMs();
		const ms = overrideMs !== undefined ? overrideMs : Math.round((this.audio.currentTime || 0) * 1000);
		this.timeEl.textContent = `${formatAudioTime(ms, dur >= 3_600_000)} / ${formatAudioTime(dur, dur >= 3_600_000)}`;
		if (dur > 0 && !this.scrubbing) {
			this.scrubInput.value = String(Math.round(Math.min(1, Math.max(0, ms / dur)) * 1000));
		}
	}

	private startTickLoop(): void {
		if (this.tickRaf !== null) return;
		this.lastTickAt = 0;
		const tick = (now: number) => {
			if (this.audio.paused || this.audio.ended || !this.currentItem) {
				this.tickRaf = null;
				return;
			}
			// Throttle canvas redraws to ~15 fps while playing.
			if (now - this.lastTickAt >= 66) {
				this.lastTickAt = now;
				if (!this.scrubbing) this.updateUi();
				if (this.currentPageIndex >= 0) this.onChange(this.currentPageIndex);
			}
			this.tickRaf = requestAnimationFrame(tick);
		};
		this.tickRaf = requestAnimationFrame(tick);
	}

	private stopTickLoop(): void {
		if (this.tickRaf !== null) {
			cancelAnimationFrame(this.tickRaf);
			this.tickRaf = null;
		}
	}

	private async ensureAssetUrl(asset: string): Promise<string | null> {
		const cached = this.blobUrls.get(asset);
		if (cached) return cached;
		return new Promise<string | null>((resolve) => {
			const list = this.pendingAssets.get(asset);
			if (list) {
				list.push({ resolve });
				return;
			}
			this.pendingAssets.set(asset, [{ resolve }]);
			this.onRequestAsset(asset);
		});
	}

	provideAssetData(asset: string, bytes: Uint8Array | null, error?: string): void {
		const waiters = this.pendingAssets.get(asset);
		if (bytes && bytes.length > 0) {
			const mime = audioMimeForPath(asset);
			const url = URL.createObjectURL(new Blob([bytes.slice()], { type: mime }));
			this.blobUrls.set(asset, url);
			if (waiters) {
				this.pendingAssets.delete(asset);
				for (const w of waiters) w.resolve(url);
			}
			return;
		}
		if (error) {
			this.onError(error);
		}
		if (waiters) {
			this.pendingAssets.delete(asset);
			for (const w of waiters) w.resolve(null);
		}
	}

	getPlaybackState(): AudioPlaybackSnapshot | null {
		if (!this.currentItem || this.currentPageIndex < 0) return null;
		return {
			item: this.currentItem,
			pageIndex: this.currentPageIndex,
			playing: !this.audio.paused && !this.audio.ended,
			playheadMs: Math.round((this.audio.currentTime || 0) * 1000),
		};
	}

	async toggle(pageIndex: number, item: AudioItem): Promise<void> {
		if (this.currentItem === item) {
			if (this.audio.paused) {
				try {
					await this.audio.play();
				} catch (err) {
					this.onError(`Could not play audio: ${err instanceof Error ? err.message : String(err)}`);
				}
			} else {
				this.audio.pause();
			}
			return;
		}
		await this.loadAndPlay(pageIndex, item, 0);
	}

	async seek(pageIndex: number, item: AudioItem, ms: number): Promise<void> {
		const clamped = Math.max(0, ms);
		if (this.currentItem === item) {
			this.audio.currentTime = clamped / 1000;
			this.updateUi(clamped);
			if (this.audio.paused) {
				try {
					await this.audio.play();
				} catch (err) {
					this.onError(`Could not play audio: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			this.onChange(pageIndex);
			return;
		}
		await this.loadAndPlay(pageIndex, item, clamped);
	}

	private async loadAndPlay(pageIndex: number, item: AudioItem, startMs: number): Promise<void> {
		const prevPage = this.currentPageIndex;
		this.stopTickLoop();
		this.audio.pause();
		this.currentItem = item;
		this.currentPageIndex = pageIndex;
		this.currentDurationMs = typeof item.duration_ms === "number" && item.duration_ms > 0 ? item.duration_ms : 0;
		this.titleEl.textContent = item.name || "Audio";
		this.el.hidden = false;
		this.syncPlayingUi();
		this.updateUi(startMs);
		if (prevPage >= 0 && prevPage !== pageIndex) this.onChange(prevPage);
		this.onChange(pageIndex);

		const url = await this.ensureAssetUrl(item.asset);
		if (this.currentItem !== item) return;
		if (!url) {
			this.onError(`Embedded audio "${item.name || item.asset}" could not be loaded.`);
			this.stop();
			return;
		}
		this.audio.src = url;
		this.audio.playbackRate = SPEED_OPTIONS[this.speedIndex];
		if (startMs > 0) {
			try {
				this.audio.currentTime = startMs / 1000;
			} catch {
				// Some decoders require loadedmetadata before seeking.
				this.audio.addEventListener(
					"loadedmetadata",
					() => {
						if (this.currentItem === item) this.audio.currentTime = startMs / 1000;
					},
					{ once: true },
				);
			}
		}
		try {
			await this.audio.play();
		} catch (err) {
			this.onError(`Could not play audio: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	stop(): void {
		const prevPage = this.currentPageIndex;
		this.stopTickLoop();
		this.audio.pause();
		this.audio.removeAttribute("src");
		this.audio.load();
		this.currentItem = null;
		this.currentPageIndex = -1;
		this.currentDurationMs = 0;
		this.el.hidden = true;
		this.syncPlayingUi();
		if (prevPage >= 0) this.onChange(prevPage);
	}

	clearCache(): void {
		this.stop();
		for (const url of this.blobUrls.values()) {
			URL.revokeObjectURL(url);
		}
		this.blobUrls.clear();
		for (const waiters of this.pendingAssets.values()) {
			for (const w of waiters) w.resolve(null);
		}
		this.pendingAssets.clear();
	}

	dispose(): void {
		this.clearCache();
	}
}
