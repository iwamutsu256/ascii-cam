import { spawn } from "child_process";
import { existsSync } from "fs";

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
 * 1フレーム分のBufferデータをASCII文字列に変換する
 * @param frame 1フレーム分のデータ (width * height * 3 バイト)
 * @param width フレームの幅
 * @param height フレームの高さ
 * @returns ASCII文字列
 */
function frameToAscii(frame: Buffer, width: number, height: number): string {
	let asciiFrame = "";
	for (let y = 0; y < height; y += CHAR_ASPECT_RATIO) {
		for (let x = 0; x < width; x++) {
			const offset = (y * width + x) * bytesPerPixel;
			const r = frame[offset]!;
			const g = frame[offset + 1]!;
			const b = frame[offset + 2]!;

			// RGBから輝度（明るさ）を計算 (簡易的な加重平均)
			const brightness = 0.299 * r + 0.587 * g + 0.114 * b;

			// 輝度をASCII文字のインデックスにマッピング
			const charIndex = Math.floor(
				(brightness / 255) * (ASCII_CHARS.length - 1),
			);
			asciiFrame += ASCII_CHARS[charIndex];
		}
		asciiFrame += "\n"; // 行の終わりに改行を追加
	}
	return asciiFrame;
}

/**
 * ターミナルの状態を復元するクリーンアップ関数
 */
function cleanup() {
	// カーソルを再表示し、メインスクリーンバッファに戻す
	process.stdout.write("\x1B[?25h\x1B[?1049l");
}

async function main() {
	// --- 引数と動画情報の取得 ---
	const videoPath = process.argv[2];
	if (!videoPath) {
		console.error("Error: Video file path is required.");
		console.error("Usage: npm start -- <path/to/video.mp4>");
		process.exit(1);
	}
	if (!existsSync(videoPath)) {
		console.error(`Error: File not found at '${videoPath}'`);
		process.exit(1);
	}

	const { aspectRatio: sourceAspectRatio } = await getVideoInfo(videoPath);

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

	// --- プロセス起動とイベントハンドラ設定 ---

	// 代替スクリーンバッファに切り替え、カーソルを非表示にする
	process.stdout.write("\x1B[?1049h\x1B[?25l");
	process.on("SIGINT", () => {
		cleanup();
		process.exit(0);
	});

	const ffmpegArgs = [
		"-i",
		videoPath,
		"-r",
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

	ffmpegProcess.stdout.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		// バッファが大きくなりすぎたら、ストリームを一時停止して背圧をかける
		if (buffer.length > maxBufferSize) {
			ffmpegProcess.stdout.pause();
		}
	});

	ffmpegProcess.stderr.on("data", (data) => {
		// 描画が乱れるため無視する
	});

	ffmpegProcess.on("close", (code) => {
		ffmpegFinished = true;
	});

	// --- 描画ループ ---
	const renderLoop = setInterval(() => {
		if (buffer.length >= frameSize) {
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
			const asciiFrame = frameToAscii(frame, width, height);
			process.stdout.write("\x1B[2J\x1B[0;0H" + asciiFrame);
		} else if (ffmpegFinished) {
			cleanup();
			clearInterval(renderLoop);
		}
	}, FRAME_INTERVAL);
}

main().catch((err) => {
	cleanup(); // エラー時もクリーンアップを試みる
	console.error("\nAn unexpected error occurred:", err.message);
	process.exit(1);
});
