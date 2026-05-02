# ascii-cam

<p align="center">
  <img src="https://img.shields.io/badge/language-TypeScript-blue.svg" alt="Language: TypeScript">
  <img src="https://img.shields.io/badge/node.js-%3E%3D20-brightgreen.svg" alt="Node.js version">
</p>

**ascii-cam** は、カメラや動画ファイルの映像をリアルタイムでASCIIアートに変換し、ターミナル上に描画するNode.js製CLIツールです。


## 📌 概要

`ffmpeg`で取得した映像を、Node.jsを用いてリアルタイムにASCIIアートへ変換します。ピクセルデータの色や形状を解析し、ANSI True Color対応のターミナルへ高精細に描画します。

---

## 🚀 主な機能

- **リアルタイム変換**: カメラ映像や動画ファイルを、低遅延でASCIIアートに変換。
- **フルカラー表示**: ANSI True Color (24-bit) に対応し、豊かな色彩をターミナル上で再現。
- **マルチカメラ対応**: 複数のカメラが接続されている環境で、起動時に対話形式で使用するデバイスを選択可能。
- **輪郭を考慮した文字マッピング**: 輝度だけでなく、ピクセル近傍の輝度差から簡易的なエッジ（縦・横・斜め）を検出し、輪郭をよりシャープに表現する文字を選択。
- **解像度の最適化**: 起動時のターミナルサイズに合わせて、アスペクト比を維持したまま描画解像度を自動で最適化。
- **パフォーマンス**:
    - **並列処理**: `Worker Threads`により、重い変換処理を別スレッドで実行。メインスレッドのブロッキングを防ぎ、スムーズな動作を実現。
    - **差分描画**: フレーム間の差分のみを描画することで、ターミナルへの書き込み量を最小化し、描画パフォーマンスを向上。
    - **効率的なメモリ管理**: Node.jsのストリームが持つ背圧（バックプレッシャー）を適切に処理し、過剰なメモリ消費を抑制。

---

## 🛠 技術スタック

- Node.js（TypeScript）
- ffmpeg（映像処理）
- ANSI escape codes（ターミナル描画）

---

## 📂 ディレクトリ構成

```
ascii-cam/
├── src/
│   ├── index.ts
│   └── worker.ts
├── package.json
├── package-lock.json
├── tsconfig.json
└── README.md
```

---

## ⚙️ セットアップ

### 1. 必要環境

以下を事前にインストールしてください：

- Node.js（v20以上）
- ffmpeg

### 2. 依存関係のインストール

```bash
npm install
```

---

## ▶️ 使い方

1.  **ビルド**

    ```bash
    npm run build
    ```

2.  **実行**
    - **カメラから入力:**

        ```bash
        npm start -- camera
        ```

        または

        ```bash
        node dist/index.js camera
        ```

    - **動画ファイルから入力:**

        ```bash
        npm start -- <動画ファイルのパス>
        ```

    - **Canny エッジモード:**

        ```bash
        npm start -- --canny camera
        ```

        または

        ```bash
        npm start -- camera --canny
        ```

        ```bash
        npm start -- --canny ./my-video.mp4
        ```
