import { spawn } from "child_process";

// ffmpegのパス（環境変数になければフルパスを指定）
const ffmpegPath = "ffmpeg";

// 実行するコマンドの引数
const videoPath = "badapple.mp4"; // 対象の動画ファイル
const width = 80;
const height = 60;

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

// ffmpegの標準出力(stdout)からデータを受け取ったときの処理
ffmpegProcess.stdout.on("data", (chunk) => {
	// chunkはBufferオブジェクト
	console.log(`Received ${chunk.length} bytes of data.`);
});

// ffmpegがエラーを出力したときの処理
ffmpegProcess.stderr.on("data", (data) => {
	console.error(`ffmpeg stderr: ${data}`);
});

// ffmpegプロセスが終了したときの処理
ffmpegProcess.on("close", (code) => {
	console.log(`ffmpeg process exited with code ${code}`);
});
