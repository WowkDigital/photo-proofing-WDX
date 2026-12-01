from __future__ import annotations

import io
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np
from PIL import Image, ImageOps


@dataclass(frozen=True)
class AnalysisResult:
    quality: float
    hidden: bool
    tags: list[str]
    reasons: list[str]
    sharpness: float
    brightness: float
    contrast: float


class QualityAnalyzer(Protocol):
    def analyze_image(self, img: Image.Image, threshold: float) -> AnalysisResult: ...


class HeuristicQualityAnalyzer:
    """Fast CPU/NumPy image quality analyzer (sharpness, exposure, contrast) with optional GPU hook."""

    def analyze_image(self, img: Image.Image, threshold: float = 0.45) -> AnalysisResult:
        rgb = ImageOps.exif_transpose(img).convert("RGB")
        # Resize longest edge to 512px for consistent sharpness metrics across thumbnails & full photos
        w, h = rgb.size
        longest = max(w, h)
        if longest > 512:
            scale = 512.0 / longest
            rgb = rgb.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.BILINEAR)

        arr = np.asarray(rgb, dtype=np.float32) / 255.0
        gray = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]

        # Discrete Laplacian variance for sharpness
        if gray.shape[0] >= 3 and gray.shape[1] >= 3:
            lap = (
                gray[:-2, 1:-1]
                + gray[2:, 1:-1]
                + gray[1:-1, :-2]
                + gray[1:-1, 2:]
                - 4.0 * gray[1:-1, 1:-1]
            )
            lap_var = float(np.var(lap))
        else:
            lap_var = 0.0

        # Normalize sharpness score roughly into [0, 1]
        sharpness_score = min(1.0, lap_var / 0.004)
        brightness = float(np.mean(gray))
        contrast = float(np.std(gray))

        clipped_dark = float(np.mean(gray < 0.04))
        clipped_bright = float(np.mean(gray > 0.96))

        exposure_score = 1.0 - min(1.0, abs(brightness - 0.48) * 1.8)
        if clipped_dark > 0.45 or clipped_bright > 0.45:
            exposure_score *= 0.45

        contrast_score = min(1.0, contrast / 0.22)

        quality = max(
            0.0,
            min(1.0, 0.58 * sharpness_score + 0.27 * exposure_score + 0.15 * contrast_score),
        )

        reasons: list[str] = []
        tags: list[str] = []

        if sharpness_score < 0.25:
            reasons.append("low_sharpness")
            tags.append("nieostre")
        elif sharpness_score >= 0.65:
            tags.append("ostre")

        if brightness < 0.18 or clipped_dark > 0.5:
            reasons.append("underexposed")
            tags.append("ciemne")
        elif brightness > 0.85 or clipped_bright > 0.5:
            reasons.append("overexposed")
            tags.append("przeswietlone")

        if contrast < 0.08:
            reasons.append("low_contrast")

        if quality >= 0.75:
            tags.append("top_quality")

        return AnalysisResult(
            quality=round(quality, 3),
            hidden=quality < threshold,
            tags=tags,
            reasons=reasons,
            sharpness=round(sharpness_score, 3),
            brightness=round(brightness, 3),
            contrast=round(contrast, 3),
        )


def analyze_image_bytes(raw_bytes: bytes, threshold: float = 0.45) -> AnalysisResult:
    with Image.open(io.BytesIO(raw_bytes)) as img:
        return HeuristicQualityAnalyzer().analyze_image(img, threshold=threshold)


def analyze_image_path(path: Path, threshold: float = 0.45) -> AnalysisResult:
    with Image.open(path) as img:
        return HeuristicQualityAnalyzer().analyze_image(img, threshold=threshold)
