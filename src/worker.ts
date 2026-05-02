import { parentPort, workerData } from "worker_threads";
import { Canvas, Image, ImageData, createCanvas } from "@napi-rs/canvas";
import * as tf from "@tensorflow/tfjs";
import "@tensorflow/tfjs-backend-cpu";
// Use the specific Node.js bundle for face-api.js that is compatible with the CPU backend.
// This avoids issues with browser-specific code (like TextEncoder polyfills) in the ESM bundle.
// We must use `require` here because the package.json's "exports" field prevents direct ESM import of this file.
// `createRequire` allows us to use the CJS `require` mechanism within an ESM module.
import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const faceapi = require("@vladmandic/face-api/dist/face-api.node.js");
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// The Canvas constructor from @napi-rs/canvas requires width and height,
// but face-api.js, designed for browsers, might try to instantiate it without arguments.
// This wrapper class intercepts such calls and provides default dimensions (1x1)
// to prevent a native crash inside @napi-rs/canvas.
class PatchedCanvas extends Canvas {
	constructor(width?: number, height?: number) {
		super(width ?? 1, height ?? 1);
	}
}

faceapi.env.monkeyPatch({
	Canvas: PatchedCanvas as any,
	Image: Image as any,
	ImageData: ImageData as any,
});

// これらの定数と型は、メインスレッドとワーカースレッドで共有されます
const bytesPerPixel = 3;
const CHAR_ASPECT_RATIO = 2;
// 輝度順に並べた70段階のASCII文字セット（明るい→暗い）
const ASCII_CHARS = " `.-':_,^=;><+!rc*/z?sLTv)J7(|Fi{C}fI31tlu[neoZ5Yxjya]2ESwqkP6h9d4VpOGbUAKXHm8RD#$Bg0MNWQ%&@";
const EDGE_ASCII_CHARS = " .:-=+*#%@";
const EDGE_THRESHOLD = 100;

interface WorkerData {
	isCannyMode: boolean;
	isFaceApiMode?: boolean;
}

const { isCannyMode, isFaceApiMode = false } = (workerData ?? {
	isCannyMode: false,
	isFaceApiMode: false,
}) as WorkerData;

const EDGE_LOW_THRESHOLD = 40;
const EDGE_HIGH_THRESHOLD = 90;
const FACE_DETECTION_INTERVAL = 3;
const FACE_MISS_TOLERANCE = 4;
const FACE_MODEL_PATH = process.env.FACE_API_MODEL_PATH ?? path.join(__dirname, "../models");

interface FaceBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

let faceApiReady = false;
let lastFaceBox: FaceBox | null = null;
let faceMissCount = 0;
let faceFrameCount = 0;

const faceApiInitPromise = isFaceApiMode
	// initFaceApi()が失敗した場合、このPromiseはrejectされた状態になる。
	// このエラーは、後続の processFrame() 内の `await faceApiInitPromise` で捕捉され、
	// メインスレッドの 'error' イベントハンドラに正しく伝播される。
	? initFaceApi()
	: Promise.resolve();

async function initFaceApi() {
	// We explicitly use the pure JavaScript CPU backend ('cpu') to ensure compatibility
	// on systems (like Windows) without the native build tools required by '@tensorflow/tfjs-node'.
	// This may cause TensorFlow.js to log a suggestion to install the native backend,
	// which is expected and can be safely ignored.
	await tf.setBackend("cpu");
	await tf.ready();
	await faceapi.nets.tinyFaceDetector.loadFromDisk(FACE_MODEL_PATH);
	faceApiReady = true;
}

function createImageDataFromRGB(frame: Buffer, width: number, height: number): ImageData {
	const rgba = new Uint8ClampedArray(width * height * 4);
	for (let i = 0, j = 0; i < frame.length; i += 3, j += 4) {
		rgba[j] = frame[i]!;
		rgba[j + 1] = frame[i + 1]!;
		rgba[j + 2] = frame[i + 2]!;
		rgba[j + 3] = 255;
	}
	return new ImageData(rgba, width, height);
}

async function detectFaceBox(frame: Buffer, width: number, height: number): Promise<FaceBox | null> {
	if (!faceApiReady) {
		return null;
	}

	const canvas = createCanvas(width, height);
	const ctx = canvas.getContext("2d");
	ctx.putImageData(createImageDataFromRGB(frame, width, height), 0, 0);

	const detections = await faceapi
		.detectAllFaces(canvas as any, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }));

	if (!detections || detections.length === 0) {
		return null;
	}

	let best = detections[0]!;
	for (const detection of detections) {
		if (detection.box.width * detection.box.height > best.box.width * best.box.height) {
			best = detection;
		}
	}

	return expandFaceBox(
		{
			x: best.box.x,
			y: best.box.y,
			width: best.box.width,
			height: best.box.height,
		},
		width,
		height,
	);
}

function expandFaceBox(box: FaceBox, width: number, height: number): FaceBox {
	const minFaceSize = Math.min(width, height) * 0.8;
	const expandedWidth = Math.max(box.width * 1.3, minFaceSize);
	const expandedHeight = Math.max(box.height * 1.3, minFaceSize);
	const centerX = box.x + box.width / 2;
	const centerY = box.y + box.height / 2;
	const x = Math.max(0, Math.min(width - expandedWidth, centerX - expandedWidth / 2));
	const y = Math.max(0, Math.min(height - expandedHeight, centerY - expandedHeight / 2));
	return {
		x: Math.round(x),
		y: Math.round(y),
		width: Math.round(expandedWidth),
		height: Math.round(expandedHeight),
	};
}

function buildFaceMask(width: number, height: number, faceBox: FaceBox): Uint8Array {
	const mask = new Uint8Array(width * height);
	for (let y = faceBox.y; y < faceBox.y + faceBox.height; y++) {
		if (y < 0 || y >= height) continue;
		for (let x = faceBox.x; x < faceBox.x + faceBox.width; x++) {
			if (x < 0 || x >= width) continue;
			mask[y * width + x] = 1;
		}
	}
	return mask;
}

async function getFaceMask(frame: Buffer, width: number, height: number): Promise<Uint8Array | null> {
	if (!faceApiReady) {
		return null;
	}

	faceFrameCount += 1;
	const shouldDetect = !lastFaceBox || faceFrameCount % FACE_DETECTION_INTERVAL === 1;

	if (shouldDetect) {
		const detected = await detectFaceBox(frame, width, height);
		if (detected) {
			lastFaceBox = detected;
			faceMissCount = 0;
		} else {
			faceMissCount += 1;
			if (faceMissCount >= FACE_MISS_TOLERANCE) {
				lastFaceBox = null;
			}
		}
	}

	if (!lastFaceBox) {
		return null;
	}

	return buildFaceMask(width, height, lastFaceBox);
}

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
	isFaceApiMode: boolean,
	faceMask: Uint8Array | null,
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
				const hasFaceMask =
					!isFaceApiMode ||
					(faceMask ? (faceMask[topIndex] || faceMask[bottomIndex]) : false);
				if (hasFaceMask && (edgeMask[topIndex] || edgeMask[bottomIndex])) {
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

async function processFrame(
	frame: Buffer,
	width: number,
	height: number,
): Promise<void> {
	let faceMask: Uint8Array | null = null;
	if (isFaceApiMode) {
		await faceApiInitPromise;
		faceMask = await getFaceMask(frame, width, height);
	}

	const asciiCommands = renderDiffFrame(
		frame,
		previousFrameState,
		width,
		height,
		isCannyMode,
		isFaceApiMode,
		faceMask,
	);

	parentPort!.postMessage(asciiCommands);
}

parentPort.on(
	"message",
	async (msg: { frame: Buffer; width: number; height: number }) => {
		const { frame, width, height } = msg;
		await processFrame(frame, width, height);
	},
);
