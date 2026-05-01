import { spawn } from "child_process";

// ffmpegのパス（環境変数になければフルパスを指定）
const ffmpegPath = "ffmpeg";

// 実行するコマンドの引数
const videoPath = "badapple.mp4"; // 対象の動画ファイル
const width = 80;
const height = 60;
const bytesPerPixel = 3; // RGB24なので1ピクセルあたり3バイト (R:1, G:1, B:1)
const frameSize = width * height * bytesPerPixel; // 1フレームあたりのバイト数

const ffmpegArgs = [
	"-i",
	videoPath,
	"-vf",
	`scale=${width}:${height}`,
	"-f",
	"rawvideo",
	"-pix_fmt",
	"rgb24",
	"-", // 出力先をファイルではなく標準出力(stdout)にする
];

// ffmpegを子プロセスとして実行
const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs);

// 受信したデータを一時的に保持するバッファ
let buffer = Buffer.alloc(0);
let frameCount = 0;

// ffmpegの標準出力(stdout)からデータを受け取ったときの処理
ffmpegProcess.stdout.on("data", (chunk) => {
	// chunkはBufferオブジェクト
	// 受信したchunkを既存のバッファに追加
	buffer = Buffer.concat([buffer, chunk]);

	// バッファに1フレーム分のデータがあるかチェック
	while (buffer.length >= frameSize) {
		// 1フレーム分のデータを切り出す
		const frame = buffer.subarray(0, frameSize);

		// 切り出したフレームをバッファから削除
		buffer = buffer.subarray(frameSize);

		// フレームを処理（ここではログ出力のみ）
		frameCount++;
		console.log(
			`Frame ${frameCount} received. Size: ${frame.length} bytes.`,
		);

		// TODO: ここでフレームデータをASCII変換などの次の処理に渡す
	}
});

// ffmpegがエラーを出力したときの処理
ffmpegProcess.stderr.on("data", (data) => {
	console.error(`ffmpeg stderr: ${data}`);
});

// ffmpegプロセスが終了したときの処理
ffmpegProcess.on("close", (code) => {
	console.log(`ffmpeg process exited with code ${code}`);
	// プロセス終了時にバッファに残っているデータがあれば、それは不完全なフレーム
	if (buffer.length > 0) {
		console.warn(
			`Warning: ${buffer.length} bytes remaining in buffer (incomplete frame).`,
		);
	}
});
