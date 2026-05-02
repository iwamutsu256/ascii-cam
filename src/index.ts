import { spawn } from "child_process";
import { existsSync } from "fs";
import { platform } from "os";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

// ffmpegのパス（環境変数になければフルパスを指定）
const ffmpegPath = "ffmpeg";
const ffprobePath = "ffprobe";

// --- 定数 ---
const bytesPerPixel = 3; // RGB24なので1ピクセルあたり3バイト (R:1, G:1, B:1)
const CHAR_ASPECT_RATIO = 2; // ターミナル文字のアスペクト比（高さ/幅）
const FPS = 15;
const MAX_BUFFERED_FRAMES = 30; // バッファに保持する最大のフレーム数（約2秒分）
const FRAME_INTERVAL = 1000 / FPS; // 1フレームあたりの時間(ms)
// 明るさに応じて割り当てるASCII文字（暗い→明るい）
// 文字の種類や順序で表現が変わります。色々試してみてください。
const ASCII_CHARS = " .,:;i1tfLCG08@";

interface VideoInfo {
	aspectRatio: number;
}

interface PixelState {
	char: string;
	r: number;
	g: number;
	b: number;
}

interface CameraDevice {
	id: string; // ffmpegに渡すための識別子
	name: string; // ユーザーに表示する名前
}

/**
 * 利用可能なカメラデバイスの一覧を取得する
 */
function listCameraDevices(): Promise<CameraDevice[]> {
	return new Promise((resolve, reject) => {
		const os = platform();
		let command: string;
		let args: string[];

		if (os === "linux") {
			// Linuxでは /dev/video* を探すのが確実
			command = "ls";
			args = ["-1", "/dev/video*"];
		} else if (os === "darwin") {
			command = ffmpegPath;
			args = ["-f", "avfoundation", "-list_devices", "true", "-i", ""];
		} else if (os === "win32") {
			command = ffmpegPath;
			args = ["-f", "dshow", "-list_devices", "true", "-i", "dummy"];
		} else {
			return reject(new Error(`Unsupported platform: ${os}`));
		}

		const process = spawn(command, args);
		let output = "";
		// ffmpegは情報をstderrに出力するため、両方キャプチャする
		process.stdout.on("data", (data) => (output += data));
		process.stderr.on("data", (data) => (output += data));

		process.on("close", (code) => {
			const devices: CameraDevice[] = [];
			if (os === "linux") {
				// `ls`がファイルを見つけられない場合(code=2)は空配列で正常終了とみなす
				if (code === 0 || code === 2) {
					const paths = output.trim().split("\n").filter(Boolean);
					paths.forEach((path) =>
						devices.push({ id: path, name: path }),
					);
				}
			} else if (os === "darwin") {
				const videoDeviceRegex = /\[(\d+)] (.*)/;
				let inVideoSection = false;
				for (const line of output.split("\n")) {
					if (line.includes("AVFoundation video devices"))
						inVideoSection = true;
					if (line.includes("AVFoundation audio devices")) break;
					if (inVideoSection) {
						const match = line.match(videoDeviceRegex);
						if (match)
							devices.push({ id: match[1]!, name: match[2]! });
					}
				}
			} else if (os === "win32") {
				// ffmpegのバージョンやビルドによって出力形式が異なる場合がある
				// 1. "DirectShow video devices:" の後にデバイスがリストされる形式 (古い形式)
				// 2. 各行に "(video)" や "(audio)" が含まれる形式 (新しい形式)
				const videoDeviceRegex = /"([^"]+)"/;
				const isLegacyFormat = output.includes(
					"DirectShow video devices",
				);

				if (isLegacyFormat) {
					// 古い（以前の）形式
					let inVideoSection = false;
					for (const line of output.split("\n")) {
						if (line.includes("DirectShow video devices"))
							inVideoSection = true;
						if (line.includes("DirectShow audio devices")) break;
						if (inVideoSection) {
							const match = line.match(videoDeviceRegex);
							if (match)
								devices.push({
									id: match[1]!,
									name: match[1]!,
								});
						}
					}
				} else {
					// 新しい形式: "(video)" を含む行をパースする
					for (const line of output.split("\n")) {
						if (line.includes("(video)")) {
							const match = line.match(videoDeviceRegex);
							if (match) {
								devices.push({
									id: match[1]!,
									name: match[1]!,
								});
							}
						}
					}
				}
			}
			// デバッグ用: もしデバイスが見つからなかった場合、ffmpeg/lsの出力を表示する
			if (devices.length === 0 && output.length > 0) {
				console.log(
					"\n[debug] No devices were parsed. Raw output from the command was:",
				);
				console.log(
					"---------------------------------------------------------",
				);
				console.log(output);
				console.log(
					"---------------------------------------------------------",
				);
			}
			resolve(devices);
		});
	});
}

/**
 * OSに応じてカメラ入力を取得するためのffmpeg引数を生成する
 * @param deviceIdentifier カメラデバイスの識別子
 */
function getCameraFfmpegArgs(deviceIdentifier: string): string[] {
	const os = platform();
	// リアルタイムストリーミングの遅延を最小限に抑えるためのフラグ
	const lowLatencyFlags = [
		// ffmpeg内部のバッファを無効にし、データ到着後すぐに処理させる
		"-fflags",
		"nobuffer",
		// 入力ストリームの解析サイズを最小限に抑え、起動を高速化する
		"-probesize",
		"32",
		// ストリーム解析時間をゼロにし、即時処理を開始させる
		"-analyzeduration",
		"0",
	];

	switch (os) {
		case "linux":
			// Video4Linux2を使用
			return [...lowLatencyFlags, "-f", "v4l2", "-i", deviceIdentifier];
		case "darwin": // macOS
			// AVFoundationを使用
			return [
				...lowLatencyFlags,
				"-f",
				"avfoundation",
				"-i",
				deviceIdentifier,
			];
		case "win32": // Windows
			// dshow (DirectShow) を使用
			return [
				...lowLatencyFlags,
				"-f",
				"dshow",
				"-i",
				`video=${deviceIdentifier}`,
			];
		default:
			throw new Error(`Unsupported platform for camera input: ${os}`);
	}
}

/**
 * ffprobeを使って動画ファイルからアスペクト比を取得する
 * @param filePath 動画ファイルのパス
 */
function getVideoInfo(filePath: string): Promise<VideoInfo> {
	return new Promise((resolve, reject) => {
		const ffprobeProcess = spawn(ffprobePath, [
			"-v",
			"quiet",
			"-print_format",
			"json",
			"-show_streams",
			filePath,
		]);

		let outputJson = "";
		ffprobeProcess.stdout.on("data", (chunk) => (outputJson += chunk));
		ffprobeProcess.stderr.on("data", (chunk) => {
			// エラーはデバッグに役立つ可能性がある
			// console.error(`ffprobe stderr: ${chunk}`);
		});

		ffprobeProcess.on("close", (code) => {
			if (code !== 0) {
				return reject(new Error(`ffprobe exited with code ${code}`));
			}
			try {
				const data = JSON.parse(outputJson);
				const videoStream = data.streams.find(
					(s: any) => s.codec_type === "video",
				);
				if (!videoStream) {
					return reject(
						new Error("No video stream found in the file."),
					);
				}

				let aspectRatio: number;
				if (
					videoStream.display_aspect_ratio &&
					videoStream.display_aspect_ratio !== "0:1"
				) {
					const [n, d] = videoStream.display_aspect_ratio
						.split(":")
						.map(Number);
					aspectRatio = n! / d!;
				} else {
					aspectRatio = videoStream.width / videoStream.height;
				}

				if (isNaN(aspectRatio) || aspectRatio === 0) {
					return reject(
						new Error("Could not determine video aspect ratio."),
					);
				}

				resolve({ aspectRatio });
			} catch (e) {
				reject(new Error(`Failed to parse ffprobe output: ${e}`));
			}
		});
	});
}

/**
 * 前のフレームとの差分を検出し、更新に必要なANSIエスケープコードのみを生成する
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

			// RGBから輝度（明るさ）を計算 (簡易的な加重平均)
			const brightness = 0.299 * r + 0.587 * g + 0.114 * b;
			const charIndex = Math.floor(
				(brightness / 255) * (ASCII_CHARS.length - 1),
			);
			const char = ASCII_CHARS[charIndex]!;

			const previousPixel = previousState[y]![x];

			// ピクセル（文字または色）が前のフレームから変化した場合のみ描画処理を行う
			if (
				!previousPixel ||
				char !== previousPixel.char ||
				r !== previousPixel.r ||
				g !== previousPixel.g ||
				b !== previousPixel.b
			) {
				// カーソルを目的の位置に移動 (ANSIエスケープコードは1ベース)
				commands.push(`\x1B[${y + 1};${x + 1}H`);

				// 色が最後に設定した色と違う場合のみ、色指定コードを送信
				if (r !== lastSetR || g !== lastSetG || b !== lastSetB) {
					commands.push(`\x1B[38;2;${r};${g};${b}m`);
					lastSetR = r;
					lastSetG = g;
					lastSetB = b;
				}
				commands.push(char); // 新しい文字を描画
				previousState[y]![x] = { char, r, g, b }; // 現在の状態を保存
			}
		}
	}
	return commands.join("");
}

/**
 * ターミナルの状態を復元するクリーンアップ関数
 */
function cleanup() {
	// 色をリセットし、カーソルを再表示し、メインスクリーンバッファに戻す
	process.stdout.write("\x1B[0m\x1B[?25h\x1B[?1049l");
}

/**
 * 指定された入力ソースでストリーム再生を開始する
 */
async function playStream(inputArgs: string[], sourceAspectRatio: number) {
	// --- ターミナルサイズに基づいた動的な値の計算 ---
	const terminalCols = process.stdout.columns;
	const terminalRows = process.stdout.rows - 1;

	const widthBasedOnCols = terminalCols;
	const heightBasedOnCols = widthBasedOnCols / sourceAspectRatio;

	const heightBasedOnRows = terminalRows * CHAR_ASPECT_RATIO;
	const widthBasedOnRows = heightBasedOnRows * sourceAspectRatio;

	let width: number;
	let height: number;

	if (heightBasedOnCols / CHAR_ASPECT_RATIO > terminalRows) {
		width = Math.floor(widthBasedOnRows);
		height = Math.floor(heightBasedOnRows);
	} else {
		width = Math.floor(widthBasedOnCols);
		height = Math.floor(heightBasedOnCols);
	}

	const frameSize = width * height * bytesPerPixel;
	const maxBufferSize = frameSize * MAX_BUFFERED_FRAMES; // バッファの最大サイズ(byte)

	// 差分描画のために、前のフレームの状態を保持する配列
	const previousFrameState: (PixelState | null)[][] = [];

	// --- プロセス起動とイベントハンドラ設定 ---

	// 代替スクリーンバッファに切り替え、カーソルを非表示にする
	process.stdout.write("\x1B[?1049h\x1B[?25l");
	process.on("SIGINT", () => {
		cleanup();
		process.exit(0);
	});

	const ffmpegArgs = [
		...inputArgs, // カメラまたはファイルの引数を展開
		"-r", // フレームレートを設定
		String(FPS),
		"-vf",
		`scale=${width}:${height}`,
		"-f",
		"rawvideo",
		"-pix_fmt",
		"rgb24",
		"-",
	];
	const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs);

	let buffer = Buffer.alloc(0);
	let frameCount = 0;
	let ffmpegFinished = false;
	let stderrOutput = ""; // ffmpegのエラー出力を保持する変数

	ffmpegProcess.stdout.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		// バッファが大きくなりすぎたら、ストリームを一時停止して背圧をかける
		if (buffer.length > maxBufferSize) {
			ffmpegProcess.stdout.pause();
		}
	});

	ffmpegProcess.stderr.on("data", (data) => {
		// エラー内容を保持しておく
		stderrOutput += data.toString();
	});

	ffmpegProcess.on("close", (code) => {
		ffmpegFinished = true;
	});

	// --- 描画ループ ---
	// アニメーションを開始する前に、一度だけ画面をクリアする
	process.stdout.write("\x1B[2J");

	const renderLoop = setInterval(() => {
		if (buffer.length >= frameSize) {
			// 処理が追いついていない場合（バッファに複数フレーム溜まっている場合）、
			// 古いフレームをすべて破棄し、最新の1フレームのみを処理対象とする。
			// これにより、遅延の蓄積を防ぎ、リアルタイム性を維持する。
			const numFramesBuffered = Math.floor(buffer.length / frameSize);
			if (numFramesBuffered > 1) {
				const lastFrameStartIndex = (numFramesBuffered - 1) * frameSize;
				buffer = buffer.subarray(lastFrameStartIndex);
			}

			// バッファの先頭にある（最新の）フレームを処理
			const frame = buffer.subarray(0, frameSize);
			buffer = buffer.subarray(frameSize);

			// バッファが減って、ストリームが一時停止中なら再開する
			if (
				ffmpegProcess.stdout.isPaused() &&
				buffer.length < maxBufferSize
			) {
				ffmpegProcess.stdout.resume();
			}

			frameCount++;
			const asciiCommands = renderDiffFrame(
				frame,
				previousFrameState,
				width,
				height,
			);
			process.stdout.write(asciiCommands);
		} else if (ffmpegFinished) {
			cleanup();
			clearInterval(renderLoop);
			// 1フレームも描画されずに終了し、かつstderrに何か出力があった場合
			if (frameCount === 0 && stderrOutput.length > 0) {
				console.error(
					"\n[ascii-cam] Error: ffmpeg failed to start the camera stream.",
				);
				console.error(
					"Below is the output from ffmpeg, which may explain why:",
				);
				console.error(
					"---------------------------------------------------------",
				);
				console.error(stderrOutput);
				console.error(
					"---------------------------------------------------------",
				);
				console.error(
					"Common issues include:\n" +
						"  - Incorrect camera device index. Try specifying another index, e.g., 'npm start -- camera 1'.\n" +
						"  - Lack of permissions (On macOS, check System Settings > Privacy & Security > Camera).",
				);
			}
		}
	}, FRAME_INTERVAL);
}

/**
 * 対話的にカメラを選択させる
 */
async function selectCameraDevice(): Promise<CameraDevice | null> {
	const devices = await listCameraDevices();
	if (devices.length === 0) {
		console.error("No camera devices found.");
		return null;
	}

	const rl = readline.createInterface({ input, output });

	try {
		while (true) {
			console.log("\nPlease select a camera:");
			devices.forEach((device, index) => {
				console.log(`  ${index + 1}: ${device.name}`);
			});
			console.log(`  ${devices.length + 1}: Exit`);

			const answer = await rl.question("Enter your choice: ");
			const choice = parseInt(answer, 10);

			if (isNaN(choice) || choice < 1 || choice > devices.length + 1) {
				console.log("Invalid choice, please try again.");
				continue;
			}

			if (choice === devices.length + 1) {
				return null; // Exit
			}

			return devices[choice - 1]!;
		}
	} finally {
		rl.close();
	}
}

async function main() {
	const inputSource = process.argv[2];

	if (!inputSource || inputSource.toLowerCase() === "camera") {
		// カメラモード: 対話的に選択
		const selectedDevice = await selectCameraDevice();
		if (!selectedDevice) {
			console.log("Exiting.");
			process.exit(0);
		}
		const inputArgs = getCameraFfmpegArgs(selectedDevice.id);
		// カメラの入力解像度をffmpegのデフォルトに任せるため、
		// 一般的なHDウェブカメラのアスペクト比である16:9を仮定する
		await playStream(inputArgs, 16 / 9);
	} else {
		// ファイルモード
		const videoPath = inputSource;
		if (!existsSync(videoPath)) {
			console.error(`Error: File not found at '${videoPath}'`);
			process.exit(1);
		}
		const videoInfo = await getVideoInfo(videoPath);
		const inputArgs = ["-i", videoPath];
		await playStream(inputArgs, videoInfo.aspectRatio);
	}
}

main().catch((err) => {
	cleanup(); // エラー時もクリーンアップを試みる
	console.error("\nAn unexpected error occurred:", err.message);
	process.exit(1);
});
