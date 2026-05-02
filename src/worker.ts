import { parentPort, workerData } from "worker_threads";

// これらの定数と型は、メインスレッドとワーカースレッドで共有されます
const bytesPerPixel = 3;
const CHAR_ASPECT_RATIO = 2;
// 輝度順に並べた70段階のASCII文字セット（明るい→暗い）
const ASCII_CHARS = " `.-':_,^=;><+!rc*/z?sLTv)J7(|Fi{C}fI31tlu[neoZ5Yxjya]2ESwqkP6h9d4VpOGbUAKXHm8RD#$Bg0MNWQ%&@";
const EDGE_ASCII_CHARS = " .:-=+*#%@";
const EDGE_THRESHOLD = 100;

interface WorkerData {
	isCannyMode: boolean;
}

const { isCannyMode } = (workerData ?? { isCannyMode: false }) as WorkerData;

function calculateEdgeStrength(
	x: number,
	y: number,
	width: number,
	height: number,
	frame: Buffer,
): number {
	const topLeft = getBrightnessAt(x - 1, y - 1, width, height, frame) ?? 0;
	const top = getBrightnessAt(x, y - 1, width, height, frame) ?? 0;
	const topRight = getBrightnessAt(x + 1, y - 1, width, height, frame) ?? 0;
	const left = getBrightnessAt(x - 1, y, width, height, frame) ?? 0;
	const right = getBrightnessAt(x + 1, y, width, height, frame) ?? 0;
	const bottomLeft = getBrightnessAt(x - 1, y + 1, width, height, frame) ?? 0;
	const bottom = getBrightnessAt(x, y + 1, width, height, frame) ?? 0;
	const bottomRight = getBrightnessAt(x + 1, y + 1, width, height, frame) ?? 0;

	const gx =
		(topRight + 2 * right + bottomRight) -
		(topLeft + 2 * left + bottomLeft);
	const gy =
		(bottomLeft + 2 * bottom + bottomRight) -
		(topLeft + 2 * top + topRight);

	return Math.hypot(gx, gy);
}

function getEdgeCharacter(edgeStrength: number): string {
	const normalized = Math.min(1, edgeStrength / 340);
	const index = Math.floor(normalized * (EDGE_ASCII_CHARS.length - 1));
	return EDGE_ASCII_CHARS[index] ?? "@";
}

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
	isCannyMode: boolean,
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
			let char: string;
			let finalR = 0;
			let finalG = 0;
			let finalB = 0;

			if (isCannyMode) {
				const edgeStrength = calculateEdgeStrength(
					x,
					bufferY,
					width,
					height,
					currentFrame,
				);
				if (edgeStrength > EDGE_THRESHOLD) {
					char = getEdgeCharacter(edgeStrength);
				} else {
					char = " ";
				}
			} else {
				const r = currentFrame[offset]!;
				const g = currentFrame[offset + 1]!;
				const b = currentFrame[offset + 2]!;
				const isValidPixel =
					r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255;

				if (isValidPixel) {
					const currentBrightness = 0.299 * r + 0.587 * g + 0.114 * b;
					const charIndex = Math.floor(
						(currentBrightness / 255) * (ASCII_CHARS.length - 1),
					);
					char = ASCII_CHARS[charIndex]!;
					finalR = r;
					finalG = g;
					finalB = b;
				} else {
					char = " ";
				}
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

				if (!isCannyMode) {
					if (finalR !== lastSetR || finalG !== lastSetG || finalB !== lastSetB) {
						commands.push(`\x1B[38;2;${finalR};${finalG};${finalB}m`);
						lastSetR = finalR;
						lastSetG = finalG;
						lastSetB = finalB;
					}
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
			isCannyMode,
		);

		// 処理結果をメインスレッドに返します
		parentPort!.postMessage(asciiCommands);
	},
);
