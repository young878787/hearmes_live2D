"""產生 `mel-reference.json`：Smart Turn 官方前處理（HF `WhisperFeatureExtractor`）的參考輸出。

做法與 Smart Turn 官方 `inference.py` 一致：取最後 8 秒、不足在前端補零，再做 `do_normalize=True`。
只在需要重做參考值時手動執行（不是專案依賴，CI 不跑）：

    uv run --no-project --with "numpy" --with "transformers==4.57.1" python tests/fixtures/gen-mel-reference.py

測試訊號由公式產生，`tests/utility/mel-reference.test.ts` 用同一條公式重建，兩邊改一邊就要改另一邊。
"""

import json
from pathlib import Path

import numpy as np
import transformers
from transformers import WhisperFeatureExtractor

SAMPLE_RATE = 16000
WINDOW = 8 * SAMPLE_RATE
FRAME_STEP = 20
CASES = {"short": 3.0, "long": 9.5}


def signal(seconds: float) -> np.ndarray:
    """掃頻＋固定音＋MINSTD 雜訊；掃頻讓「取頭」和「取尾」算出來不一樣。"""
    length = int(seconds * SAMPLE_RATE)
    state = 1
    out = np.zeros(length, dtype=np.float32)
    for i in range(length):
        state = (state * 48271) % 2147483647
        t = i / SAMPLE_RATE
        noise = state / 2147483647 - 0.5
        chirp = np.sin(2 * np.pi * (200 * t + 150 * t * t))
        out[i] = 0.5 * chirp + 0.2 * np.sin(2 * np.pi * 1370 * t) + 0.1 * noise
    return out


def features(audio: np.ndarray) -> np.ndarray:
    audio = audio[-WINDOW:] if len(audio) > WINDOW else np.pad(audio, (WINDOW - len(audio), 0))
    extractor = WhisperFeatureExtractor(chunk_length=8)
    result = extractor(
        audio,
        sampling_rate=SAMPLE_RATE,
        return_tensors="np",
        padding="max_length",
        max_length=WINDOW,
        truncation=True,
        do_normalize=True,
    )
    return result.input_features[0]


def main() -> None:
    frames = [*range(0, 800, FRAME_STEP), 799]
    cases = []
    for name, seconds in CASES.items():
        mel = features(signal(seconds))
        assert mel.shape == (80, 800), mel.shape
        values = [[round(float(mel[m, f]), 6) for f in frames] for m in range(80)]
        cases.append({"name": name, "seconds": seconds, "values": values})
    payload = {
        "source": f"transformers {transformers.__version__} WhisperFeatureExtractor(chunk_length=8)",
        "frames": frames,
        "cases": cases,
    }
    target = Path(__file__).with_name("mel-reference.json")
    target.write_text(json.dumps(payload, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"wrote {target.name} ({target.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
