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
 * 指定された座標のピクセルの輝度を計算するヘルパー関数
 * @param px X座標
 * @param py Y座標
 * @param width フレームの幅
 * @param height フレームの高さ
 * @param frame フレームのBufferデータ
 * @returns 輝度（0-255）。範囲外の場合はnullを返す。
 */
function getBrightnessAt(px: number, py: number, width: number, height: number, frame: Buffer): number | null {
	if (px < 0 || px >= width || py < 0 || py >= height) {
		return null;
	}
	const offset = (py * width + px) * bytesPerPixel;
	if (offset + 2 >= frame.length) {
		return null;
	}
	const [r, g, b] = [frame[offset]!, frame[offset + 1]!, frame[offset + 2]!];
	return 0.299 * r + 0.587 * g + 0.114 * b;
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
			let char: string;
			let finalR: number, finalG: number, finalB: number;

			// --- ピクセル値の検証と処理 ---
			const isValidPixel = (r >= 0 && r <= 255) && (g >= 0 && g <= 255) && (b >= 0 && b <= 255);

			if (isValidPixel) {
				// --- ピクセルが有効な場合の通常の処理 ---
				const currentBrightness = 0.299 * r + 0.587 * g + 0.114 * b;
				const charIndex = Math.floor(
					(currentBrightness / 255) * (ASCII_CHARS.length - 1),
				);
				char = ASCII_CHARS[charIndex]!;

				// --- 形状を考慮した文字選択（簡易エッジ検出） ---
				const EDGE_THRESHOLD = 50; // エッジと判定する輝度差の閾値

				const rightBrightness = getBrightnessAt(x + 1, bufferY, width, height, currentFrame) ?? currentBrightness;
				const leftBrightness = getBrightnessAt(x - 1, bufferY, width, height, currentFrame) ?? currentBrightness;
				const downBrightness = getBrightnessAt(x, bufferY + CHAR_ASPECT_RATIO, width, height, currentFrame) ?? currentBrightness;
				const upBrightness = getBrightnessAt(x, bufferY - CHAR_ASPECT_RATIO, width, height, currentFrame) ?? currentBrightness;

				// 斜め方向の輝度も取得
				const topLeftBrightness = getBrightnessAt(x - 1, bufferY - CHAR_ASPECT_RATIO, width, height, currentFrame) ?? currentBrightness;
				const topRightBrightness = getBrightnessAt(x + 1, bufferY - CHAR_ASPECT_RATIO, width, height, currentFrame) ?? currentBrightness;
				const bottomLeftBrightness = getBrightnessAt(x - 1, bufferY + CHAR_ASPECT_RATIO, width, height, currentFrame) ?? currentBrightness;
				const bottomRightBrightness = getBrightnessAt(x + 1, bufferY + CHAR_ASPECT_RATIO, width, height, currentFrame) ?? currentBrightness;

				const horizontalDiff = Math.abs(rightBrightness - leftBrightness);
				const verticalDiff = Math.abs(downBrightness - upBrightness);
				const backslashDiff = Math.abs(topLeftBrightness - bottomRightBrightness); // '\'方向の差
				const forwardslashDiff = Math.abs(topRightBrightness - bottomLeftBrightness); // '/'方向の差

				const HORIZONTAL_CHARS = ".-_="; // 水平線用の文字セット（明るい→暗い）
				const VERTICAL_CHARS = ":|l!I";   // 垂直線用の文字セット（明るい→暗い）
				const FORWARD_SLASH_CHARS = "/vr"; // '/'用の文字セット
				const BACK_SLASH_CHARS = "\\zJ";  // '\'用の文字セット

				// 最も差が大きい方向を検出
				const maxDiff = Math.max(horizontalDiff, verticalDiff, backslashDiff, forwardslashDiff);

				if (maxDiff > EDGE_THRESHOLD) {
					let edgeChars: string;
					if (maxDiff === verticalDiff) { // 垂直方向の変化が最も強い -> 水平な線
						edgeChars = HORIZONTAL_CHARS;
					} else if (maxDiff === horizontalDiff) { // 水平方向の変化が最も強い -> 垂直な線
						edgeChars = VERTICAL_CHARS;
					} else if (maxDiff === backslashDiff) { // '\'方向の変化が最も強い
						edgeChars = BACK_SLASH_CHARS;
					} else { // '/'方向の変化が最も強い
						edgeChars = FORWARD_SLASH_CHARS;
					}
					const edgeCharIndex = Math.floor((currentBrightness / 255) * (edgeChars.length - 1));
					char = edgeChars[edgeCharIndex]!;
				}
				finalR = r; finalG = g; finalB = b;
			} else {
				// --- ピクセルが無効な場合の安全な処理 ---
				// ターミナルを破壊しないよう、黒いスペースとして扱う
				char = " ";
				finalR = 0; finalG = 0; finalB = 0;
			}

			const previousPixel = previousState[y]![x];

			if (
				!previousPixel ||
				char !== previousPixel.char ||
				finalR !== previousPixel.r ||
				finalG !== previousPixel.g ||
				finalB !== previousPixel.b
			) {
				commands.push(`\x1B[${y + 1};${x + 1}H`);

				if (finalR !== lastSetR || finalG !== lastSetG || finalB !== lastSetB) {
					commands.push(`\x1B[38;2;${finalR};${finalG};${finalB}m`);
					lastSetR = finalR;
					lastSetG = finalG;
					lastSetB = finalB;
				}
				commands.push(char);
				previousState[y]![x] = { char, r: finalR, g: finalG, b: finalB };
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
