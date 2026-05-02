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

const EDGE_LOW_THRESHOLD = 40;
const EDGE_HIGH_THRESHOLD = 90;

function buildGrayscale(width: number, height: number, frame: Buffer): Float32Array {
	const gray = new Float32Array(width * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const offset = (y * width + x) * bytesPerPixel;
			const r = frame[offset]!;
			const g = frame[offset + 1]!;
			const b = frame[offset + 2]!;
			gray[y * width + x] = 0.299 * r + 0.587 * g + 0.114 * b;
		}
	}
	return gray;
}

function blurGrayscale(width: number, height: number, gray: Float32Array): Float32Array {
	const blurred = new Float32Array(width * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			let value = 0;
			let weight = 0;
			for (let dy = -1; dy <= 1; dy++) {
				for (let dx = -1; dx <= 1; dx++) {
					const sampleX = x + dx;
					const sampleY = y + dy;
					if (sampleX < 0 || sampleX >= width || sampleY < 0 || sampleY >= height) continue;
					const kernelWeight = dx === 0 && dy === 0 ? 4 : Math.abs(dx) + Math.abs(dy) === 2 ? 1 : 2;
					value += gray[sampleY * width + sampleX]! * kernelWeight;
					weight += kernelWeight;
				}
			}
			blurred[y * width + x] = value / weight;
		}
	}
	return blurred;
}

function computeGradient(width: number, height: number, gray: Float32Array) {
	const magnitude = new Float32Array(width * height);
	const direction = new Float32Array(width * height);

	for (let y = 1; y < height - 1; y++) {
		for (let x = 1; x < width - 1; x++) {
			const i = y * width + x;
			const topLeft = gray[i - width - 1]!;
			const top = gray[i - width]!;
			const topRight = gray[i - width + 1]!;
			const left = gray[i - 1]!;
			const right = gray[i + 1]!;
			const bottomLeft = gray[i + width - 1]!;
			const bottom = gray[i + width]!;
			const bottomRight = gray[i + width + 1]!;

			const gx =
				(topRight + 2 * right + bottomRight) -
				(topLeft + 2 * left + bottomLeft);
			const gy =
				(bottomLeft + 2 * bottom + bottomRight) -
				(topLeft + 2 * top + topRight);

			magnitude[i] = Math.hypot(gx, gy);
			direction[i] = Math.atan2(gy, gx);
		}
	}

	return { magnitude, direction };
}

function computeAdaptiveThresholds(width: number, height: number, magnitude: Float32Array) {
	const histogram = new Uint32Array(128);
	const maxMagnitude = 512;
	const bucketSize = maxMagnitude / histogram.length;

	for (let i = 0; i < magnitude.length; i++) {
		const value = Math.min(maxMagnitude, magnitude[i]!);
		const bucket = Math.min(histogram.length - 1, Math.floor(value / bucketSize));
		histogram[bucket] = histogram[bucket]! + 1;
	}

	const total = magnitude.length;
	const lowTarget = total * 0.70;
	const highTarget = total * 0.95;
	let cumulative = 0;
	let lowBin = 0;
	let highBin = histogram.length - 1;

	for (let bin = 0; bin < histogram.length; bin++) {
		cumulative += histogram[bin]!;
		if (lowBin === 0 && cumulative >= lowTarget) {
			lowBin = bin;
		}
		if (cumulative >= highTarget) {
			highBin = bin;
			break;
		}
	}

	const baseLow = Math.max(20, lowBin * bucketSize);
	const baseHigh = Math.max(baseLow + 20, highBin * bucketSize);

	const resolutionFactor = Math.min(2, Math.max(1, 4000 / (width * height)));
	return {
		low: Math.min(maxMagnitude, baseLow * resolutionFactor),
		high: Math.min(maxMagnitude, baseHigh * resolutionFactor),
	};
}

function buildEdgeMask(width: number, height: number, magnitude: Float32Array, direction: Float32Array): Uint8Array {
	const { low: edgeLowThreshold, high: edgeHighThreshold } = computeAdaptiveThresholds(width, height, magnitude);
	const mask = new Uint8Array(width * height);
	const weak = new Uint8Array(width * height);
	const edgeStack: number[] = [];

	for (let y = 1; y < height - 1; y++) {
		for (let x = 1; x < width - 1; x++) {
			const index = y * width + x;
			if (!isLocalMaximum(x, y, width, height, magnitude, direction)) continue;
			const value = magnitude[index]!;
			if (value >= edgeHighThreshold) {
				mask[index] = 1;
				edgeStack.push(index);
			} else if (value >= edgeLowThreshold) {
				weak[index] = 1;
			}
		}
	}

	while (edgeStack.length > 0) {
		const index = edgeStack.pop()!;
		const y = Math.floor(index / width);
		const x = index % width;
		for (let dy = -1; dy <= 1; dy++) {
			for (let dx = -1; dx <= 1; dx++) {
				if (dx === 0 && dy === 0) continue;
				const nx = x + dx;
				const ny = y + dy;
				if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
				const neighborIndex = ny * width + nx;
				if (weak[neighborIndex] && !mask[neighborIndex]) {
					mask[neighborIndex] = 1;
					edgeStack.push(neighborIndex);
				}
			}
		}
	}

	sparsifyEdgeMask(width, height, mask, magnitude);
	bridgeEdgeGaps(width, height, mask, magnitude, direction, edgeLowThreshold);
	return mask;
}

function sparsifyEdgeMask(width: number, height: number, mask: Uint8Array, magnitude: Float32Array) {
	const total = width * height;
	const maxDensity = 0.08;
	const maxEdges = Math.max(1, Math.floor(total * maxDensity));
	const edgePoints: Array<{ index: number; strength: number }> = [];

	for (let i = 0; i < mask.length; i++) {
		if (mask[i]) {
			edgePoints.push({ index: i, strength: magnitude[i]! });
		}
	}

	if (edgePoints.length <= maxEdges) {
		return;
	}

	edgePoints.sort((a, b) => b.strength - a.strength);
	const keep = new Uint8Array(width * height);
	const keepCount = Math.min(maxEdges, edgePoints.length);
	for (let i = 0; i < keepCount; i++) {
		const point = edgePoints[i]!;
		keep[point.index] = 1;
	}

	for (let i = 0; i < mask.length; i++) {
		mask[i] = keep[i] ? 1 : 0;
	}
}

function bridgeEdgeGaps(width: number, height: number, mask: Uint8Array, magnitude: Float32Array, direction: Float32Array, minimumThreshold: number) {
	for (let y = 1; y < height - 1; y++) {
		for (let x = 1; x < width - 1; x++) {
			const index = y * width + x;
			if (mask[index]) continue;
			if (magnitude[index]! < minimumThreshold) continue;
			if (!isLocalMaximum(x, y, width, height, magnitude, direction)) continue;

			const angle = (direction[index]! + Math.PI) % Math.PI;
			let connected = false;

			if (angle < Math.PI / 8 || angle > 7 * Math.PI / 8) {
				connected = Boolean(mask[index - 1] && mask[index + 1]);
			} else if (angle < 3 * Math.PI / 8) {
				connected = Boolean(mask[index - width + 1] && mask[index + width - 1]);
			} else if (angle < 5 * Math.PI / 8) {
				connected = Boolean(mask[index - width] && mask[index + width]);
			} else {
				connected = Boolean(mask[index - width - 1] && mask[index + width + 1]);
			}

			if (connected) {
				mask[index] = 1;
			}
		}
	}
}

function isLocalMaximum(
	x: number,
	y: number,
	width: number,
	height: number,
	magnitude: Float32Array,
	direction: Float32Array,
): boolean {
	const centerIndex = y * width + x;
	const angle = (direction[centerIndex]! + Math.PI) % Math.PI;
	let neighborA = 0;
	let neighborB = 0;

	if (angle < Math.PI / 8 || angle > 7 * Math.PI / 8) {
		neighborA = magnitude[centerIndex - 1]!;
		neighborB = magnitude[centerIndex + 1]!;
	} else if (angle < 3 * Math.PI / 8) {
		neighborA = magnitude[centerIndex - width + 1]!;
		neighborB = magnitude[centerIndex + width - 1]!;
	} else if (angle < 5 * Math.PI / 8) {
		neighborA = magnitude[centerIndex - width]!;
		neighborB = magnitude[centerIndex + width]!;
	} else {
		neighborA = magnitude[centerIndex - width - 1]!;
		neighborB = magnitude[centerIndex + width + 1]!;
	}

	return magnitude[centerIndex]! >= neighborA && magnitude[centerIndex]! >= neighborB;
}

function getEdgeCharacter(directionRadians: number): string {
	const angle = (directionRadians + Math.PI) % Math.PI;
	if (angle < Math.PI / 8 || angle > 7 * Math.PI / 8) {
		return "|";
	}
	if (angle < 3 * Math.PI / 8) {
		return "/";
	}
	if (angle < 5 * Math.PI / 8) {
		return "-";
	}
	return "\\";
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
	let gray: Float32Array | null = null;
	let gradient: ReturnType<typeof computeGradient> | null = null;
	let edgeMask: Uint8Array | null = null;

	if (isCannyMode) {
		gray = buildGrayscale(width, height, currentFrame);
		const blurred = blurGrayscale(width, height, gray);
		gradient = computeGradient(width, height, blurred);
		edgeMask = buildEdgeMask(width, height, gradient.magnitude, gradient.direction);
	}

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

			if (isCannyMode && gradient && edgeMask) {
				const topY = bufferY;
				const bottomY = Math.min(height - 1, bufferY + 1);
				const topIndex = topY * width + x;
				const bottomIndex = bottomY * width + x;
				if (edgeMask[topIndex] || edgeMask[bottomIndex]) {
					const chosenIndex = edgeMask[topIndex] ? topIndex : bottomIndex;
					char = getEdgeCharacter(gradient.direction[chosenIndex]!);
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
