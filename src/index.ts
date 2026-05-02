import { spawn } from "child_process";
import { existsSync } from "fs";
import { platform } from "os";
import { Worker } from "worker_threads";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

// ffmpegのパス（環境変数になければフルパスを指定）
const ffmpegPath = "ffmpeg";
const ffprobePath = "ffprobe";

// --- 定数 ---
const bytesPerPixel = 3; // RGB24なので1ピクセルあたり3バイト (R:1, G:1, B:1)
const CHAR_ASPECT_RATIO = 2; // ターミナル文字のアスペクト比（高さ/幅）
const FPS = 30; // 目標フレームレート
const MAX_BUFFERED_FRAMES = 30; // バッファに保持する最大のフレーム数（約2秒分）

interface VideoInfo {
	aspectRatio: number;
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

		// 'spawn ENOENT' のような起動時エラーを捕捉する
		process.on("error", reject);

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

		// 'spawn ENOENT' のような起動時エラーを捕捉する
		ffprobeProcess.on("error", reject);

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
 * ターミナルの状態を復元するクリーンアップ関数
 */
function cleanup() {
	// 色をリセットし、カーソルを再表示し、メインスクリーンバッファに戻す
	process.stdout.write("\x1B[0m\x1B[?25h\x1B[?1049l");
}

function parseCliArgs() {
	const rawArgs = process.argv.slice(2);
	const isFaceApiMode = rawArgs.includes("--face-canny");
	const isCannyMode = rawArgs.includes("--canny") || isFaceApiMode;
	const filteredArgs = rawArgs.filter(
		(arg) => arg !== "--canny" && arg !== "--face-canny",
	);
	return { isCannyMode, isFaceApiMode, filteredArgs };
}

/**
 * 指定された入力ソースでストリーム再生を開始する
 */
async function playStream(
	inputArgs: string[],
	sourceAspectRatio: number,
	isCameraMode: boolean,
	isCannyMode: boolean,
	isFaceApiMode: boolean,
) {
	// --- ターミナルサイズに基づいた動的な値の計算 ---
	const terminalCols = process.stdout.columns || 80;
	const terminalRows = Math.max((process.stdout.rows || 25) - 1, 1);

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

	// 'spawn ENOENT' のような起動時エラーを捕捉する
	ffmpegProcess.on("error", (err: NodeJS.ErrnoException) => {
		// このエラーはストリームが開始される前に発生する
		cleanup(); // 先にターミナルを元に戻す
		console.error(`\n[ascii-cam] エラー: ffmpegの起動に失敗しました。`);
		if (err.code === "ENOENT") {
			console.error(`  原因: '${ffmpegPath}' コマンドが見つかりませんでした。`);
			console.error("\n  ffmpegがインストールされ、環境変数PATHに正しく設定されているか確認してください。");
		} else {
			console.error(`  原因: ${err.message}`);
		}
		process.exit(1);
	});

	let buffer = Buffer.alloc(0);
	let frameCount = 0;
	let ffmpegFinished = false;
	let stderrOutput = ""; // ffmpegのエラー出力を保持する変数

	// --- Worker Threadと描画ループのセットアップ ---
	// CPU負荷の高い処理を別スレッドに逃がす
	const worker = new Worker(new URL("./worker.js", import.meta.url), {
		workerData: { isCannyMode, isFaceApiMode },
	});
	let isWorkerBusy = false;

	// --- FPS制御のための変数 ---
	const frameInterval = 1000 / FPS;
	let nextFrameTime = 0;

	/**
	 * バッファにフレームがあれば、最新のものをWorkerに送って処理させる
	 */
	const processNextFrame = () => {
		// Workerが処理中か、処理すべきデータがなければ何もしない
		if (isWorkerBusy || buffer.length < frameSize) {
			// ffmpegが終了しており、バッファも空で、Workerも仕事中でなければ、ここで完全に終了
			if (ffmpegFinished && !isWorkerBusy && buffer.length === 0) {
				cleanup();
				worker.terminate();
				// 1フレームも描画されずに終了した場合のエラー表示
				if (frameCount === 0) {
					console.error("\n[ascii-cam] Error: ffmpeg did not produce any frames.");
					if (stderrOutput.length > 0) {
						console.error("Below is the output from ffmpeg, which may explain why:");
						console.error("---------------------------------------------------------");
						console.error(stderrOutput);
						console.error("---------------------------------------------------------");
					}
					console.error(
						"Common issues include:\n" +
							"  - The selected camera could not be opened.\n" +
							"  - Another application is using the camera.\n" +
							"  - Camera permission is denied.\n" +
							"  - The ffmpeg dshow device name is incorrect.",
					);
				}
			}
			return;
		}

		// ファイルモードの初回フレームで、次のフレーム時間を初期化
		if (!isCameraMode && nextFrameTime === 0) {
			nextFrameTime = Date.now();
		}

		isWorkerBusy = true;

		// 遅延が蓄積している場合、古いフレームを破棄して最新のものだけを処理する
		// カメラモードの場合のみ、リアルタイム性を優先して古いフレームを破棄する
		if (isCameraMode) {
			const numFramesBuffered = Math.floor(buffer.length / frameSize);
			if (numFramesBuffered > 1) {
				const lastFrameStartIndex = (numFramesBuffered - 1) * frameSize;
				buffer = buffer.subarray(lastFrameStartIndex);
			}
		}

		const frame = buffer.subarray(0, frameSize);
		buffer = buffer.subarray(frameSize);


		// バックプレッシャーで停止していたストリームを再開
		if (ffmpegProcess.stdout.isPaused() && buffer.length < maxBufferSize) {
			ffmpegProcess.stdout.resume();
		}

		frameCount++;
		worker.postMessage({ frame, width, height });
	};

	// --- プロセス起動とイベントハンドラ設定 ---
	// 代替スクリーンバッファに切り替え、カーソルを非表示にする
	process.stdout.write("\x1B[?1049h\x1B[?25l");
	ffmpegProcess.stdout.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		if (buffer.length > maxBufferSize) {
			ffmpegProcess.stdout.pause();
		}
		// 新しいデータが来たので、処理を試みる
		processNextFrame();
	});


	ffmpegProcess.stderr.on("data", (data) => {
		const text = data.toString();
		stderrOutput += text;
	});

	ffmpegProcess.on("close", (code) => {
		ffmpegFinished = true;
		// ffmpegが終了した後もバッファに残っているフレームを処理するために呼び出す
		processNextFrame();
	});

	worker.on("message", (asciiCommands: string) => {
		process.stdout.write(asciiCommands);
		isWorkerBusy = false; // Workerの処理が完了したことをマーク

		if (isCameraMode) {
			// カメラモード: リアルタイム性を優先し、即座に次のフレーム処理へ
			processNextFrame();
		} else {
			// ファイルモード: FPSを維持するために、次のフレーム時間を計算して待機
			nextFrameTime += frameInterval;
			const delay = Math.max(0, nextFrameTime - Date.now());
			setTimeout(processNextFrame, delay);
		}
	});

	worker.on("error", (err) => {
		cleanup();
		console.error("\n[ascii-cam] An error occurred in the worker thread:");
		console.error(err);

		// face-apiのモデルロード失敗に関するヒントを追加
		if (err.message.includes("loadFromDisk") || err.message.includes("ENOENT")) {
			console.error("\n[Hint] This might be due to missing face-api.js models.");
			console.error(
				"Please ensure the model files are placed in the 'models' directory at the project root, or specify the path using the 'FACE_API_MODEL_PATH' environment variable.",
			);
			console.error("See README.md for more details on setting up face detection models.");
		}
		process.exit(1);
	});

	worker.on("exit", (code) => {
		if (code !== 0) {
			console.error("[ascii-cam] Worker exited unexpectedly with code:", code);
		}
	});

	process.on("uncaughtException", (err) => {
		cleanup();
		console.error("[ascii-cam] uncaught exception:", err);
		process.exit(1);
	});

	process.on("SIGINT", () => {
		cleanup();
		worker.terminate();
		process.exit(0);
	});

	// アニメーションを開始する前に、一度だけ画面をクリアする
	process.stdout.write("\x1B[?1049h\x1B[?25l");
	process.stdout.write("\x1B[2J");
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
	const { isCannyMode, isFaceApiMode, filteredArgs } = parseCliArgs();
	const inputSource = filteredArgs[0];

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
		await playStream(inputArgs, 16 / 9, true, isCannyMode, isFaceApiMode);
	} else {
		// ファイルモード
		const videoPath = inputSource;
		if (!existsSync(videoPath)) {
			console.error(`Error: File not found at '${videoPath}'`);
			process.exit(1);
		}
		const videoInfo = await getVideoInfo(videoPath);
		const inputArgs = ["-i", videoPath];
		await playStream(inputArgs, videoInfo.aspectRatio, false, isCannyMode, isFaceApiMode);
	}
}

main().catch((err: NodeJS.ErrnoException) => {
	cleanup(); // エラー時もクリーンアップを試みる
	if (err.code === "ENOENT") {
		console.error(`\n[ascii-cam] エラー: コマンドの実行に失敗しました。`);
		console.error(`  原因: '${err.path}' コマンドが見つかりませんでした。`);
		console.error("\n  ffmpegがインストールされ、環境変数PATHに正しく設定されているか確認してください。");
	} else {
		console.error("\n予期せぬエラーが発生しました:", err.message);
	}
	process.exit(1);
});
