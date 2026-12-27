/** What {@link VtScreen} shows in each cell an iTerm2 inline image covers. */
export const IMAGE_CELL = "▓";

/**
 * Minimal VT screen for replaying Ink's terminal writes in tests (#780).
 * Models what a real xterm-like terminal shows: deferred (pending) wrap at
 * the last column, ONLCR newlines, scrolling at the bottom, and the cursor,
 * erase, and SGR sequences Ink's log-update emits. Styling is discarded.
 * An iTerm2 inline image fills its cell box with {@link IMAGE_CELL}, so later
 * text or an erase over those cells removes it, as in the terminal.
 */
export class VtScreen {
	private grid: string[][];
	private x = 0;
	private y = 0;
	private pendingWrap = false;
	private saved: { grid: string[][]; x: number; y: number } | null = null;
	private savedCursor = { x: 0, y: 0, pendingWrap: false };

	constructor(
		public rows: number,
		public columns: number,
	) {
		this.grid = Array.from({ length: rows }, () => this.blankRow());
	}

	private blankRow(): string[] {
		return Array.from({ length: this.columns }, () => " ");
	}

	resize(rows: number, columns: number): void {
		const next = Array.from({ length: rows }, (_, r) => {
			const src = this.grid[r + Math.max(0, this.rows - rows)];
			const row = Array.from({ length: columns }, (_, c) => src?.[c] ?? " ");
			return row;
		});
		this.y = Math.min(rows - 1, Math.max(0, this.y - Math.max(0, this.rows - rows)));
		this.rows = rows;
		this.columns = columns;
		this.grid = next;
		this.x = Math.min(this.x, columns - 1);
		this.pendingWrap = false;
	}

	private lineFeed(): void {
		if (this.y === this.rows - 1) {
			this.grid.shift();
			this.grid.push(this.blankRow());
		} else {
			this.y++;
		}
	}

	private put(ch: string): void {
		if (this.pendingWrap) {
			this.x = 0;
			this.lineFeed();
			this.pendingWrap = false;
		}
		this.grid[this.y][this.x] = ch;
		if (this.x === this.columns - 1) this.pendingWrap = true;
		else this.x++;
	}

	/** Draw an iTerm2 image at the cursor; `doNotMoveCursor=1` leaves the cursor there. */
	private osc(payload: string): void {
		const image = /^1337;File=[^:]*width=(\d+);height=(\d+);[^:]*doNotMoveCursor=1/.exec(payload);
		if (!image) return;
		const right = Math.min(this.columns, this.x + Number(image[1]));
		const bottom = Math.min(this.rows, this.y + Number(image[2]));
		for (let r = this.y; r < bottom; r++) {
			for (let c = this.x; c < right; c++) this.grid[r][c] = IMAGE_CELL;
		}
	}

	private csi(params: string, final: string): void {
		if (params.startsWith("?")) {
			if (params === "?1049" && final === "h" && !this.saved) {
				this.saved = { grid: this.grid, x: this.x, y: this.y };
				this.grid = Array.from({ length: this.rows }, () => this.blankRow());
			} else if (params === "?1049" && final === "l" && this.saved) {
				({ grid: this.grid, x: this.x, y: this.y } = this.saved);
				this.saved = null;
			}
			return;
		}
		const nums = params.split(";").map((p) => (p === "" ? Number.NaN : Number(p)));
		const n = Number.isNaN(nums[0]) ? 1 : nums[0];
		this.pendingWrap = false;
		switch (final) {
			case "A":
				this.y = Math.max(0, this.y - n);
				break;
			case "B":
				this.y = Math.min(this.rows - 1, this.y + n);
				break;
			case "C":
				this.x = Math.min(this.columns - 1, this.x + n);
				break;
			case "D":
				this.x = Math.max(0, this.x - n);
				break;
			case "E":
				this.x = 0;
				this.y = Math.min(this.rows - 1, this.y + n);
				break;
			case "F":
				this.x = 0;
				this.y = Math.max(0, this.y - n);
				break;
			case "G":
				this.x = Math.min(this.columns - 1, Math.max(0, n - 1));
				break;
			case "H": {
				const col = Number.isNaN(nums[1]) || nums[1] === undefined ? 1 : nums[1];
				this.y = Math.min(this.rows - 1, Math.max(0, n - 1));
				this.x = Math.min(this.columns - 1, Math.max(0, col - 1));
				break;
			}
			case "J": {
				const mode = Number.isNaN(nums[0]) ? 0 : nums[0];
				if (mode === 0) {
					for (let c = this.x; c < this.columns; c++) this.grid[this.y][c] = " ";
					for (let r = this.y + 1; r < this.rows; r++) this.grid[r] = this.blankRow();
				} else if (mode === 2 || mode === 3) {
					for (let r = 0; r < this.rows; r++) this.grid[r] = this.blankRow();
				}
				break;
			}
			case "K": {
				const mode = Number.isNaN(nums[0]) ? 0 : nums[0];
				const from = mode === 0 ? this.x : 0;
				const to = mode === 1 ? this.x + 1 : this.columns;
				for (let c = from; c < to; c++) this.grid[this.y][c] = " ";
				break;
			}
			default:
				break;
		}
	}

	write(data: string): void {
		const chars = Array.from(data);
		for (let i = 0; i < chars.length; i++) {
			const ch = chars[i];
			if (ch === "\u001B") {
				const next = chars[i + 1];
				if (next === "[") {
					let j = i + 2;
					let params = "";
					while (j < chars.length && !/[@-~]/.test(chars[j])) params += chars[j++];
					this.csi(params, chars[j] ?? "");
					i = j;
				} else if (next === "]" || next === "_" || next === "P") {
					let j = i + 2;
					while (j < chars.length) {
						if (chars[j] === "\u0007") break;
						if (chars[j] === "\u001B" && chars[j + 1] === "\\") {
							j++;
							break;
						}
						j++;
					}
					if (next === "]") this.osc(chars.slice(i + 2, j).join(""));
					i = j;
				} else {
					if (next === "7") {
						this.savedCursor = { x: this.x, y: this.y, pendingWrap: this.pendingWrap };
					} else if (next === "8") {
						({ x: this.x, y: this.y, pendingWrap: this.pendingWrap } = this.savedCursor);
					}
					i++;
				}
				continue;
			}
			if (ch === "\n") {
				this.pendingWrap = false;
				this.x = 0;
				this.lineFeed();
				continue;
			}
			if (ch === "\r") {
				this.pendingWrap = false;
				this.x = 0;
				continue;
			}
			if (ch < " ") continue;
			this.put(ch);
		}
	}

	lines(): string[] {
		return this.grid.map((row) => row.join("").replace(/\s+$/, ""));
	}
}
