export const DEFAULT_SLIDE_FONT_FAMILY = "Tahoma";
export const TAHOMA_FONT_STACK = "Tahoma, Verdana, Arial, sans-serif";

export const SLIDE_FONT_CLASS_MAP: Record<string, string> = {
  Cinzel: "font-cinzel",
  "Space Grotesk": "font-space",
  Outfit: "font-outfit",
  "Playfair Display": "font-playfair",
  "JetBrains Mono": "font-mono",
  "Sans / Inter": "font-sans",
  Tahoma: "font-sans",
};

/**
 * Resolves the effective slide font family.
 * Defaults to Tahoma for songs, Bible passages, and general slides unless
 * the operator explicitly overrides it globally or per-item.
 */
export function resolveSlideFontFamily(
  globalFontFamily?: string,
  itemFontFamily?: string,
): string {
  const globalVal = String(globalFontFamily || "").trim();
  if (globalVal && globalVal !== "Default") {
    return globalVal;
  }
  const itemVal = String(itemFontFamily || "").trim();
  if (itemVal && itemVal !== "Default") {
    return itemVal;
  }
  return DEFAULT_SLIDE_FONT_FAMILY;
}

export function getSlideFontClass(fontFamilyValue: string): string {
  return SLIDE_FONT_CLASS_MAP[fontFamilyValue] || "font-sans";
}

export function getSlideFontFamilyCss(fontFamilyValue: string): string | undefined {
  if (fontFamilyValue === "Tahoma") {
    return TAHOMA_FONT_STACK;
  }
  return undefined;
}

export interface AutoTextFitParams {
  content: string;
  slideType?: string;
  boxWidthPct?: number;
  boxHeightPct?: number;
  lowerThirdMode?: boolean;
  fontFamily?: string;
  textTransform?: string;
  textTracking?: string;
  textSpacing?: string;
  textBold?: boolean;
}

function getLineHeightRatio(textSpacing?: string): number {
  switch (textSpacing) {
    case "snug":
      return 1.15;
    case "relaxed":
      return 1.38;
    case "loose":
      return 1.54;
    default:
      return 1.24;
  }
}

function getAvgCharWidthEm(
  fontFamily: string,
  isUppercase: boolean,
  isBold: boolean,
  textTracking?: string,
): number {
  let base = isUppercase ? 0.64 : 0.53;
  switch (fontFamily) {
    case "JetBrains Mono":
      base = 0.62;
      break;
    case "Cinzel":
      base = isUppercase ? 0.67 : 0.55;
      break;
    case "Space Grotesk":
      base = isUppercase ? 0.62 : 0.52;
      break;
    case "Playfair Display":
      base = isUppercase ? 0.60 : 0.50;
      break;
    case "Outfit":
      base = isUppercase ? 0.61 : 0.51;
      break;
    case "Tahoma":
      base = isUppercase ? 0.65 : 0.54;
      break;
    case "Sans / Inter":
      base = isUppercase ? 0.62 : 0.52;
      break;
    default:
      base = isUppercase ? 0.65 : 0.54;
      break;
  }

  if (isBold && fontFamily !== "JetBrains Mono") {
    base *= 1.04;
  }

  switch (textTracking) {
    case "tighter":
      base *= 0.93;
      break;
    case "tight":
      base *= 0.96;
      break;
    case "wide":
      base *= 1.06;
      break;
    case "widest":
      base *= 1.13;
      break;
    default:
      break;
  }

  return base;
}

function estimateWrappedLineCount(
  rawLines: string[],
  maxCharsPerLine: number,
): number {
  const safeMax = Math.max(4, maxCharsPerLine);
  let total = 0;

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) {
      total += 0.55;
      continue;
    }
    const words = trimmed.split(/\s+/);
    let linesUsed = 1;
    let currentLen = 0;

    for (const word of words) {
      const wLen = word.length;
      if (currentLen === 0) {
        if (wLen > safeMax) {
          linesUsed += Math.ceil(wLen / safeMax) - 1;
          currentLen = wLen % safeMax || safeMax;
        } else {
          currentLen = wLen;
        }
      } else if (currentLen + 1 + wLen <= safeMax) {
        currentLen += 1 + wLen;
      } else {
        linesUsed += 1;
        if (wLen > safeMax) {
          linesUsed += Math.ceil(wLen / safeMax) - 1;
          currentLen = wLen % safeMax || safeMax;
        } else {
          currentLen = wLen;
        }
      }
    }

    total += linesUsed;
  }

  return Math.max(1, total);
}

/**
 * Computes an optimal font size (in container query width units `cqw`)
 * so text in `fontSizeMode === "auto"` fits comfortably inside the slide canvas
 * — neither too small nor too large — whether a verse is short, long, split, or unsplit.
 */
export function computeAutoSlideFontCqw(params: AutoTextFitParams): number {
  const raw = String(params.content || "").replace(/\r\n/g, "\n").trim();
  const lowerThird = Boolean(params.lowerThirdMode);

  if (!raw) {
    return lowerThird ? 2.1 : 5.2;
  }

  const lines = raw.split("\n");
  // Trim leading/trailing completely empty lines while keeping interior stanza breaks
  while (lines.length > 1 && !lines[0].trim()) lines.shift();
  while (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop();

  const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);
  const charCount = raw.replace(/\s+/g, " ").trim().length;
  const lineCount = nonEmptyLines.length;
  const longestWordLen = nonEmptyLines.reduce((max, line) => {
    for (const word of line.split(/\s+/)) {
      if (word.length > max) max = word.length;
    }
    return max;
  }, 1);

  const fontFamily = params.fontFamily || DEFAULT_SLIDE_FONT_FAMILY;
  const isUppercase =
    params.textTransform !== "none" &&
    params.textTransform !== "lower-case" &&
    params.textTransform !== "capitalize";
  const isBold = params.textBold !== false;

  const charEm = getAvgCharWidthEm(
    fontFamily,
    isUppercase,
    isBold,
    params.textTracking,
  );
  const lineHeight = getLineHeightRatio(params.textSpacing);

  // 16:9 canvas: 100cqw wide x 56.25cqw tall
  const boxW = lowerThird ? 90 : Math.max(24, Math.min(100, params.boxWidthPct ?? 88));
  const boxH = lowerThird ? 24 : Math.max(18, Math.min(100, params.boxHeightPct ?? 78));

  // Leave a subtle safety buffer so shadows/outlines & scripture headings never clip
  const isScripture = params.slideType === "scripture" || params.slideType === "bible";
  const availW = boxW * (lowerThird ? 0.92 : 0.91);
  const availH = ((boxH * 56.25) / 100) * (lowerThird ? 0.84 : isScripture ? 0.78 : 0.88);

  const minCqw = lowerThird ? 1.25 : charCount > 420 ? 1.85 : 2.15;
  let maxCqw = 5.4;

  if (lowerThird) {
    maxCqw = lineCount <= 1 && charCount <= 42 ? 2.4 : 2.05;
  } else if (lineCount <= 1 && charCount <= 26) {
    maxCqw = 5.8;
  } else if (lineCount <= 3 && charCount <= 115) {
    maxCqw = 5.2;
  } else if (lineCount <= 4) {
    maxCqw = 4.75;
  } else {
    maxCqw = 4.45;
  }

  let lo = minCqw;
  let hi = maxCqw;
  let best = minCqw;

  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    const maxCharsPerLine = availW / (mid * charEm);
    const wordWidth = longestWordLen * mid * charEm;
    const wrappedLines = estimateWrappedLineCount(lines, maxCharsPerLine);
    const totalHeight = wrappedLines * mid * lineHeight;

    if (wordWidth <= availW * 0.98 && totalHeight <= availH) {
      best = mid;
      lo = mid;
    } else {
      hi = mid;
    }
  }

  return Math.round(best * 100) / 100;
}
