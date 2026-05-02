import { parentPort } from "worker_threads";

// これらの定数と型は、メインスレッドとワーカースレッドで共有されます
const bytesPerPixel = 3;
const CHAR_ASPECT_RATIO = 2;
// 輝度順に並べた70段階のASCII文字セット（明るい→暗い）
const ASCII_CHARS = " `.-':_,^=;><+!rc*/z?sLTv)J7(|Fi{C}fI31tlu[neoZ5Yxjya]2ESwqkP6h9d4VpOGbUAKXHm8RD#$Bg0MNWQ%&@";

interface PixelState {
	char: string;
	r: number;
	g: number;
	b: number;
}

/**
 * メインスレッドから移動してきた、CPU負荷の高い差分描画関数
 * @param currentFrame 現在のフレームのBufferデータ
 * @param previousState 前のフレームの状態を保持する2次元配列
 * @param width フレームの幅
 * @param height フレームの高さ
 * @returns ターミナルを更新するためのANSIエスケープコード文字列
 */
function renderDiffFrame(
	currentFrame: Buffer,
	previousState: (PixelState | null)[][],
	width: number,
	height: number,
): string {
	const commands: string[] = [];
	let lastSetR = -1;
	let lastSetG = -1;
	let lastSetB = -1;

	const displayHeight = Math.floor(height / CHAR_ASPECT_RATIO);

	for (let y = 0; y < displayHeight; y++) {
		if (!previousState[y]) {
			previousState[y] = [];
		}
		for (let x = 0; x < width; x++) {
			const bufferY = y * CHAR_ASPECT_RATIO;
			const offset = (bufferY * width + x) * bytesPerPixel;
			const r = currentFrame[offset]!;
			const g = currentFrame[offset + 1]!;
			const b = currentFrame[offset + 2]!;

			const brightness = 0.299 * r + 0.587 * g + 0.114 * b;
			const charIndex = Math.floor(
				(brightness / 255) * (ASCII_CHARS.length - 1),
			);
			const char = ASCII_CHARS[charIndex]!;

			const previousPixel = previousState[y]![x];

			if (
				!previousPixel ||
				char !== previousPixel.char ||
				r !== previousPixel.r ||
				g !== previousPixel.g ||
				b !== previousPixel.b
			) {
				commands.push(`\x1B[${y + 1};${x + 1}H`);

				if (r !== lastSetR || g !== lastSetG || b !== lastSetB) {
					commands.push(`\x1B[38;2;${r};${g};${b}m`);
					lastSetR = r;
					lastSetG = g;
					lastSetB = b;
				}
				commands.push(char);
				previousState[y]![x] = { char, r, g, b };
			}
		}
	}
	return commands.join("");
}

// ワーカースレッドは、差分比較のために自身の状態を保持します
let previousFrameState: (PixelState | null)[][] = [];

if (!parentPort) {
	throw new Error("This script must be run as a worker thread.");
}

// メインスレッドからのメッセージを待ち受けます
parentPort.on(
	"message",
	(msg: { frame: Buffer; width: number; height: number }) => {
		const { frame, width, height } = msg;

		// CPU負荷の高い処理を実行します
		const asciiCommands = renderDiffFrame(
			frame,
			previousFrameState,
			width,
			height,
		);

		// 処理結果をメインスレッドに返します
		parentPort!.postMessage(asciiCommands);
	},
);
