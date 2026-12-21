import JSZip from "jszip";
import type { ScheduleItem } from "../types";
import { saveMedia } from "./indexedDbMedia";

export const SUPPORTED_PROJECT_EXTENSIONS = [
  ".chr",
  ".json",
  ".pptx",
  ".ewsx",
  ".ews",
  ".ewp",
  ".ewb",
  ".song",
  ".ewdb",
  ".xml",
  ".rtf",
  ".zip",
  ".db",
  ".mb",
  ".txt",
] as const;

export const SUPPORTED_PROJECT_ACCEPT = SUPPORTED_PROJECT_EXTENSIONS.join(",");

export interface ProjectFileMeta {
  format: string;
  projectName?: string;
  version?: string;
  savedAt?: string;
  appLogo?: string;
  brand?: string;
  importedCount: number;
  mediaSavedCount?: number;
}

export interface ParsedProjectResult {
  schedule: ScheduleItem[];
  meta: ProjectFileMeta;
}

const VALID_SCHEDULE_TYPES = new Set<ScheduleItem["type"]>([
  "song",
  "bible",
  "media",
  "slide",
]);

function makeId(prefix: string, idx: number): string {
  return `${prefix}-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`;
}

function getFileExtension(filename: string): string {
  const clean = filename.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  return dot >= 0 ? clean.slice(dot) : "";
}

function stripExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(0, dot) : filename;
}

export function sanitizeProjectFileName(raw: string): string {
  let cleaned = (raw || "").trim();
  // Strip repeated trailing .chr extensions
  cleaned = cleaned.replace(/(\.chr)+$/i, "").trim();
  cleaned = cleaned.replace(/[^a-zA-Z0-9_\-\s]/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned) cleaned = "jadwal_ibadah";
  return `${cleaned}.chr`;
}

export async function getAppLogoDataUrl(preferredLogoUrl?: string): Promise<string> {
  const candidates = [preferredLogoUrl, "/icon-192.png", "/logo.jpeg"].filter(
    (u): u is string => Boolean(u && u.trim())
  );

  for (const url of candidates) {
    if (url.startsWith("data:image/")) {
      return url;
    }
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!blob.type.startsWith("image/")) continue;
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("read failed"));
        reader.readAsDataURL(blob);
      });
      if (dataUrl.startsWith("data:image/")) {
        return dataUrl;
      }
    } catch {
      // try next candidate
    }
  }
  return "/icon-192.png";
}

export function normalizeScheduleItem(raw: any, index: number, defaultPrefix = "item"): ScheduleItem | null {
  if (!raw || typeof raw !== "object") return null;

  const rawTitle =
    raw.title ?? raw.Title ?? raw.name ?? raw.Name ?? raw.caption ?? raw.Caption ?? "";
  const title = String(rawTitle || `Item Jadwal ${index + 1}`).trim() || `Item Jadwal ${index + 1}`;

  let verses: string[] = [];
  let inferredLabels: string[] | undefined;
  if (Array.isArray(raw.verses)) {
    verses = raw.verses.map((v: any) => (v == null ? "" : String(v)));
  } else if (typeof raw.verses === "string") {
    verses = [raw.verses];
  } else if (typeof raw.content === "string") {
    verses = [raw.content];
  } else if (typeof raw.lyrics === "string" || typeof raw.Lyrics === "string") {
    const parsed = parseEWSongVerses(String(raw.lyrics ?? raw.Lyrics));
    verses = parsed.verses;
    inferredLabels = parsed.verseLabels;
  } else if (typeof raw.words === "string" || typeof raw.Words === "string") {
    const rawWords = String(raw.words ?? raw.Words);
    const plain = rawWords.trimStart().startsWith("{\\rtf") ? cleanEWRtf(rawWords) : rawWords;
    const parsed = parseEWSongVerses(plain);
    verses = parsed.verses;
    inferredLabels = parsed.verseLabels;
  } else if (typeof raw.text === "string" || typeof raw.Text === "string") {
    verses = [String(raw.text ?? raw.Text)];
  }

  verses = verses.map((v) => v.replace(/\r\n/g, "\n"));
  if (verses.length === 0) {
    verses = [" "];
  }

  let verseLabels: string[] | undefined;
  if (Array.isArray(raw.verseLabels) && raw.verseLabels.length > 0) {
    verseLabels = verses.map((_, i) => {
      const lbl = raw.verseLabels[i];
      return lbl != null && String(lbl).trim() ? String(lbl) : `Slide ${i + 1}`;
    });
  } else if (inferredLabels && inferredLabels.length === verses.length) {
    verseLabels = inferredLabels;
  } else {
    verseLabels = verses.map((_, i) => `Slide ${i + 1}`);
  }

  const rawType = String(raw.type || "song").toLowerCase() as ScheduleItem["type"];
  const type: ScheduleItem["type"] = VALID_SCHEDULE_TYPES.has(rawType)
    ? rawType
    : rawType === ("presentation" as any)
    ? "slide"
    : "song";

  const item: ScheduleItem = {
    ...raw,
    id:
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : makeId(defaultPrefix, index),
    title,
    type,
    verses,
    verseLabels,
  };

  return item;
}

export async function buildProjectFileBlob(
  schedule: ScheduleItem[],
  rawFileName: string,
  preferredLogoUrl?: string
): Promise<{ blob: Blob; fileName: string; appLogo: string }> {
  const fileName = sanitizeProjectFileName(rawFileName);
  const projectName = stripExtension(fileName);
  const appLogo = await getAppLogoDataUrl(preferredLogoUrl);

  const safeSchedule = (Array.isArray(schedule) ? schedule : []).map((item, idx) =>
    normalizeScheduleItem(item, idx, "chr") || item
  );

  const payload = {
    format: "church-presenter",
    version: "2.5",
    brand: "Church Presenter",
    projectName,
    savedAt: new Date().toISOString(),
    timestamp: new Date().toISOString(),
    appLogo,
    appLogoUrl: appLogo,
    appIcon: appLogo,
    itemCount: safeSchedule.length,
    schedule: safeSchedule,
  };

  const dataStr = JSON.stringify(payload, null, 2);
  const blob = new Blob([dataStr], {
    type: "application/x-church-presenter",
  });

  return { blob, fileName, appLogo };
}

export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  // Delay revoking URL slightly so slower browsers complete the download stream reliably
  window.setTimeout(() => {
    try {
      document.body.removeChild(link);
    } catch {}
    URL.revokeObjectURL(url);
  }, 1500);
}

// ---------------------------------------------------------------------------
// XML & RTF helpers (browser-safe, full entity + Unicode + Windows-1252 support)
// ---------------------------------------------------------------------------

export function decodeXmlEntities(str: string): string {
  if (!str) return "";
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

const WIN1252_MAP: Record<number, string> = {
  0x80: "\u20AC", 0x82: "\u201A", 0x83: "\u0192", 0x84: "\u201E",
  0x85: "\u2026", 0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02C6",
  0x89: "\u2030", 0x8A: "\u0160", 0x8B: "\u2039", 0x8C: "\u0152",
  0x8E: "\u017D", 0x91: "\u2018", 0x92: "\u2019", 0x93: "\u201C",
  0x94: "\u201D", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02DC", 0x99: "\u2122", 0x9A: "\u0161", 0x9B: "\u203A",
  0x9C: "\u0153", 0x9E: "\u017E", 0x9F: "\u0178",
};

function decodeWin1252Byte(byte: number): string {
  if (byte >= 0x80 && byte <= 0x9f && WIN1252_MAP[byte]) {
    return WIN1252_MAP[byte];
  }
  return String.fromCharCode(byte);
}

const RTF_SKIP_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "header",
  "footer",
  "headerl",
  "headerr",
  "footerl",
  "footerr",
  "filetbl",
  "revtbl",
  "rsidtbl",
  "generator",
  "themedata",
  "colorschememapping",
  "latentstyles",
  "xmlnstbl",
  "datastore",
  "listtable",
  "listoverridetable",
  "defchp",
  "defpap",
  "pnseclvl",
  "pntext",
  "pgdsctbl",
  "mmath",
]);

/**
 * Full brace-depth RTF parser that handles EasyWorship 2009/6/7 RTF lyrics,
 * nested font/color/style tables, Unicode escapes (\uN?), and \'xx escapes.
 */
export function cleanEWRtf(rtf: string): string {
  if (!rtf) return "";
  if (!rtf.includes("\\") && !rtf.includes("{")) {
    return rtf.replace(/\r\n/g, "\n").trim();
  }

  let out = "";
  const len = rtf.length;
  let i = 0;
  let skipDepth = 0;
  let groupDepth = 0;
  let ucSkipCount = 1;
  const ucStack: number[] = [];

  while (i < len) {
    const ch = rtf[i];

    if (ch === "{") {
      groupDepth++;
      ucStack.push(ucSkipCount);
      if (skipDepth > 0) {
        skipDepth++;
        i++;
        continue;
      }
      // Check for destination group like {\*...} or {\fonttbl...}
      let j = i + 1;
      while (j < len && (rtf[j] === " " || rtf[j] === "\r" || rtf[j] === "\n")) j++;
      if (rtf[j] === "\\") {
        if (rtf[j + 1] === "*") {
          skipDepth = 1;
          i++;
          continue;
        }
        let k = j + 1;
        while (k < len && /[a-zA-Z]/.test(rtf[k])) k++;
        const dest = rtf.slice(j + 1, k).toLowerCase();
        if (RTF_SKIP_DESTINATIONS.has(dest)) {
          skipDepth = 1;
          i++;
          continue;
        }
      }
      i++;
      continue;
    }

    if (ch === "}") {
      if (skipDepth > 0) {
        skipDepth--;
      }
      groupDepth = Math.max(0, groupDepth - 1);
      ucSkipCount = ucStack.pop() ?? 1;
      i++;
      continue;
    }

    if (skipDepth > 0) {
      i++;
      continue;
    }

    if (ch === "\\") {
      const next = rtf[i + 1];
      if (!next) break;

      if (next === "\\" || next === "{" || next === "}") {
        out += next;
        i += 2;
        continue;
      }
      if (next === "~") {
        out += " ";
        i += 2;
        continue;
      }
      if (next === "-" || next === "_") {
        out += next === "_" ? "-" : "";
        i += 2;
        continue;
      }
      if (next === "\r" || next === "\n") {
        out += "\n";
        i += next === "\r" && rtf[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (next === "'") {
        const hex = rtf.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += decodeWin1252Byte(parseInt(hex, 16));
          i += 4;
          continue;
        }
        i += 2;
        continue;
      }
      if (next === "*") {
        i += 2;
        continue;
      }

      // Control word
      let k = i + 1;
      while (k < len && /[a-zA-Z]/.test(rtf[k])) k++;
      const word = rtf.slice(i + 1, k).toLowerCase();

      let numStart = k;
      if (rtf[k] === "-") k++;
      while (k < len && /[0-9]/.test(rtf[k])) k++;
      const numStr = rtf.slice(numStart, k);
      const hasNum = numStr.length > 0 && numStr !== "-";
      const numVal = hasNum ? parseInt(numStr, 10) : 0;

      // Consume optional single space delimiter
      if (rtf[k] === " ") k++;

      if (word === "par" || word === "line") {
        out += "\n";
      } else if (word === "tab") {
        out += " ";
      } else if (word === "uc" && hasNum) {
        ucSkipCount = Math.max(0, numVal);
      } else if (word === "u" && hasNum) {
        let code = numVal;
        if (code < 0) code += 65536;
        if (code >= 0 && code <= 0x10ffff) {
          out += String.fromCodePoint(code);
        }
        // Skip uc fallback characters
        let skipped = 0;
        while (skipped < ucSkipCount && k < len) {
          if (rtf[k] === "\\" && rtf[k + 1] === "'" && /^[0-9a-fA-F]{2}$/.test(rtf.slice(k + 2, k + 4))) {
            k += 4;
          } else if (rtf[k] === "\\" || rtf[k] === "{" || rtf[k] === "}") {
            break;
          } else {
            k++;
          }
          skipped++;
        }
      } else if (word === "emdash") {
        out += "—";
      } else if (word === "endash") {
        out += "–";
      } else if (word === "lquote") {
        out += "‘";
      } else if (word === "rquote") {
        out += "’";
      } else if (word === "ldblquote") {
        out += "“";
      } else if (word === "rdblquote") {
        out += "”";
      } else if (word === "bullet") {
        out += "•";
      }

      i = k;
      continue;
    }

    if (ch !== "\r" && ch !== "\n") {
      out += ch;
    }
    i++;
  }

  return out
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseEWSongVerses(plainText: string): {
  verses: string[];
  verseLabels: string[];
} {
  const cleaned = (plainText || "").replace(/\r\n/g, "\n").trim();
  if (!cleaned) {
    return { verses: [" "], verseLabels: ["Slide 1"] };
  }

  const blocks = cleaned.split(/\n\s*\n+/);
  const verses: string[] = [];
  const verseLabels: string[] = [];
  let defaultIndex = 1;

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const lines = trimmed
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;

    const firstLine = lines[0];
    const isLabel =
      /^(verse|chorus|bridge|tag|ending|outro|intro|pre-chorus|pre chorus|refrain|slide|v\d+|c\d+|b\d+|split|reff|bait|bait\s+\d+|reff\s+\d+|chorus\s+\d+|verse\s+\d+|bridge\s+\d+)/i.test(
        firstLine
      ) ||
      (firstLine.startsWith("[") && firstLine.endsWith("]") && firstLine.length <= 40);

    if (isLabel && lines.length > 1) {
      verseLabels.push(firstLine.replace(/[\[\]]/g, "").trim());
      verses.push(lines.slice(1).join("\n"));
    } else {
      verseLabels.push(`Slide ${defaultIndex}`);
      verses.push(lines.join("\n"));
      defaultIndex++;
    }
  }

  if (verses.length === 0) {
    return { verses: [cleaned], verseLabels: ["Bait 1"] };
  }
  return { verses, verseLabels };
}

// ---------------------------------------------------------------------------
// 1. Church Presenter (.chr / .json) parser
// ---------------------------------------------------------------------------

function parseChrOrJsonContent(
  text: string,
  fileName: string
): ParsedProjectResult | null {
  const cleanText = text.replace(/^\uFEFF/, "").trim();
  if (!cleanText || (!cleanText.startsWith("{") && !cleanText.startsWith("[") && !cleanText.startsWith('"'))) {
    return null;
  }

  let parsed: any = JSON.parse(cleanText);
  // Handle accidentally double-serialized JSON strings
  if (typeof parsed === "string") {
    parsed = JSON.parse(parsed);
  }

  let rawSchedule: any[] | null = null;
  let projectName = stripExtension(fileName);
  let appLogo: string | undefined;
  let version: string | undefined;
  let savedAt: string | undefined;
  let brand: string | undefined;
  let format = "church-presenter";

  if (Array.isArray(parsed)) {
    rawSchedule = parsed;
  } else if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.schedule)) {
      rawSchedule = parsed.schedule;
    } else if (Array.isArray(parsed.items)) {
      rawSchedule = parsed.items;
    } else if (Array.isArray(parsed.ScheduleItems)) {
      rawSchedule = parsed.ScheduleItems;
    } else if (Array.isArray(parsed.slides) && parsed.title) {
      rawSchedule = [
        {
          id: parsed.id,
          title: parsed.title,
          type: "slide",
          verses: parsed.slides.map((s: any) =>
            typeof s === "string" ? s : s?.content || s?.text || ""
          ),
        },
      ];
    } else if (parsed.title && (Array.isArray(parsed.verses) || typeof parsed.words === "string" || typeof parsed.lyrics === "string")) {
      rawSchedule = [parsed];
    }

    if (typeof parsed.format === "string") format = parsed.format;
    if (typeof parsed.projectName === "string" && parsed.projectName.trim()) {
      projectName = parsed.projectName.trim();
    }
    if (typeof parsed.appLogo === "string" && parsed.appLogo.trim()) {
      appLogo = parsed.appLogo;
    } else if (typeof parsed.appIcon === "string" && parsed.appIcon.trim()) {
      appLogo = parsed.appIcon;
    } else if (typeof parsed.appLogoUrl === "string" && parsed.appLogoUrl.trim()) {
      appLogo = parsed.appLogoUrl;
    }
    if (typeof parsed.version === "string") version = parsed.version;
    if (typeof parsed.savedAt === "string") savedAt = parsed.savedAt;
    else if (typeof parsed.timestamp === "string") savedAt = parsed.timestamp;
    if (typeof parsed.brand === "string") brand = parsed.brand;
  }

  if (rawSchedule === null) {
    return null;
  }

  const schedule = rawSchedule
    .map((item, idx) => normalizeScheduleItem(item, idx, "chr"))
    .filter((x): x is ScheduleItem => x !== null);

  return {
    schedule,
    meta: {
      format,
      projectName,
      version,
      savedAt,
      appLogo,
      brand,
      importedCount: schedule.length,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. PowerPoint (.pptx) client-side parser using JSZip + DOMParser
// ---------------------------------------------------------------------------

function resolvePptxTarget(baseDir: string, target: string): string {
  const cleanTarget = target.replace(/^\/+/, "");
  if (target.startsWith("/")) {
    return cleanTarget;
  }
  const parts = (baseDir ? `${baseDir}/${cleanTarget}` : cleanTarget).split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return resolved.join("/");
}

function getLocalName(node: Element): string {
  return (node.localName || node.nodeName.split(":").pop() || "").toLowerCase();
}

function extractPptxSlideText(xmlDoc: Document): string {
  // Collect paragraphs <a:p> preserving line breaks and table cells cleanly
  const paragraphs: string[] = [];
  const allElements = Array.from(xmlDoc.getElementsByTagName("*"));

  for (const el of allElements) {
    if (getLocalName(el) !== "p") continue;
    // Skip nested paragraphs inside another paragraph (shouldn't happen in OOXML)
    let line = "";
    const walk = (node: Node) => {
      if (node.nodeType !== 1) return;
      const elem = node as Element;
      const lname = getLocalName(elem);
      if (lname === "t") {
        line += elem.textContent || "";
        return;
      }
      if (lname === "br") {
        line += "\n";
        return;
      }
      if (lname === "tab") {
        line += " ";
        return;
      }
      for (const child of Array.from(elem.childNodes)) {
        walk(child);
      }
    };
    walk(el);
    const trimmed = line
      .split("\n")
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
    if (trimmed) {
      paragraphs.push(trimmed);
    }
  }

  return paragraphs.join("\n").trim();
}

function inferImageMimeFromPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "image/jpeg";
}

function extractRelationships(relsXml: string): Map<string, { type: string; target: string }> {
  const map = new Map<string, { type: string; target: string }>();
  if (!relsXml) return map;
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(relsXml, "application/xml");
    const rels = Array.from(doc.getElementsByTagName("*")).filter(
      (el) => getLocalName(el) === "relationship"
    );
    for (const rel of rels) {
      const id = rel.getAttribute("Id") || "";
      const type = rel.getAttribute("Type") || "";
      const target = rel.getAttribute("Target") || "";
      if (id && target) {
        map.set(id, { type, target });
      }
    }
  } catch {}
  return map;
}

async function parsePptxZip(zip: JSZip, fileName: string): Promise<ParsedProjectResult> {
  const parser = new DOMParser();
  const baseTitle = stripExtension(fileName);

  // 1. Determine true slide order from ppt/presentation.xml + ppt/_rels/presentation.xml.rels
  let orderedSlidePaths: string[] = [];
  const presFile = zip.file("ppt/presentation.xml");
  const presRelsFile = zip.file("ppt/_rels/presentation.xml.rels");

  if (presFile && presRelsFile) {
    try {
      const presXml = await presFile.async("string");
      const relsXml = await presRelsFile.async("string");
      const relsMap = extractRelationships(relsXml);
      const presDoc = parser.parseFromString(presXml, "application/xml");
      const sldIds = Array.from(presDoc.getElementsByTagName("*")).filter(
        (el) => getLocalName(el) === "sldid"
      );
      for (const sld of sldIds) {
        const rId =
          sld.getAttribute("r:id") ||
          sld.getAttributeNS(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
            "id"
          ) ||
          "";
        const rel = relsMap.get(rId);
        if (rel?.target) {
          const path = resolvePptxTarget("ppt", rel.target);
          if (zip.file(path)) {
            orderedSlidePaths.push(path);
          }
        }
      }
    } catch {}
  }

  // Fallback: natural sort ppt/slides/slide*.xml
  if (orderedSlidePaths.length === 0) {
    orderedSlidePaths = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name) && !zip.files[name].dir)
      .sort((a, b) => {
        const numA = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
        const numB = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
        return numA - numB;
      });
  }

  if (orderedSlidePaths.length === 0) {
    throw new Error("Tidak ditemukan slide terbaca di dalam file PowerPoint (.pptx).");
  }

  const parsedSlides: {
    index: number;
    text: string;
    imagePath?: string;
    localImageUrl?: string;
  }[] = [];

  let mediaSavedCount = 0;
  const savedMediaCache = new Map<string, string>();
  const batchId = Date.now().toString(36);

  for (let i = 0; i < orderedSlidePaths.length; i++) {
    const slidePath = orderedSlidePaths[i];
    const xmlStr = await zip.file(slidePath)!.async("string");
    let text = "";

    try {
      const xmlDoc = parser.parseFromString(xmlStr, "application/xml");
      text = extractPptxSlideText(xmlDoc);
    } catch {
      const matches = xmlStr.match(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gi) || [];
      text = matches
        .map((m) => decodeXmlEntities(m.replace(/<[^>]+>/g, "")).trim())
        .filter(Boolean)
        .join("\n");
    }

    // Look for primary embedded image on this slide (useful for image-only announcements / lyrics slides)
    let imageZipPath: string | undefined;
    const relsPath = slidePath.replace(/^ppt\/slides\//i, "ppt/slides/_rels/") + ".rels";
    const relsFile = zip.file(relsPath);
    if (relsFile) {
      try {
        const relsXml = await relsFile.async("string");
        const relsMap = extractRelationships(relsXml);
        for (const rel of relsMap.values()) {
          if (rel.type.toLowerCase().includes("/image")) {
            const candidate = resolvePptxTarget("ppt/slides", rel.target);
            if (zip.file(candidate) && /\.(png|jpe?g|gif|webp|bmp)$/i.test(candidate)) {
              imageZipPath = candidate;
              break;
            }
          }
        }
      } catch {}
    }

    let localImageUrl: string | undefined;
    if (imageZipPath && !text) {
      // Save embedded image for image-only slides so they display natively!
      if (savedMediaCache.has(imageZipPath)) {
        localImageUrl = savedMediaCache.get(imageZipPath);
      } else {
        try {
          const imgBlobData = await zip.file(imageZipPath)!.async("uint8array");
          const mime = inferImageMimeFromPath(imageZipPath);
          const rawImgName = imageZipPath.split("/").pop() || `slide_${i + 1}.png`;
          const safeImgName = `pptx_${batchId}_${rawImgName.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
          const localUrl = `/local-media/${safeImgName}`;
          const blob = new Blob([imgBlobData.buffer as ArrayBuffer], { type: mime });
          await saveMedia(localUrl, blob, safeImgName, mime, { mediaKind: "image" });
          savedMediaCache.set(imageZipPath, localUrl);
          localImageUrl = localUrl;
          mediaSavedCount++;
        } catch {}
      }
    }

    parsedSlides.push({
      index: i + 1,
      text,
      imagePath: imageZipPath,
      localImageUrl,
    });
  }

  const hasImageOnlySlides = parsedSlides.some((s) => Boolean(s.localImageUrl));

  let schedule: ScheduleItem[];
  if (hasImageOnlySlides) {
    // Keep image slides individually so each slide displays its own embedded background image
    schedule = parsedSlides
      .filter((s) => s.text || s.localImageUrl)
      .map((s, idx) => ({
        id: makeId("pptx-slide", idx),
        title: s.text ? `${baseTitle} - Slide ${s.index}` : `${baseTitle} (Slide ${s.index})`,
        type: "slide" as const,
        verses: [s.text || " "],
        verseLabels: [`Slide ${s.index}`],
        ...(s.localImageUrl ? { backgroundOverride: s.localImageUrl, bgFit: "contain" as const } : {}),
      }));
  } else {
    const nonEmptyVerses = parsedSlides
      .map((s) => ({ index: s.index, text: s.text }))
      .filter((s) => s.text.length > 0);

    if (nonEmptyVerses.length === 0) {
      nonEmptyVerses.push({ index: 1, text: "(Slide PowerPoint tanpa teks terbaca)" });
    }

    schedule = [
      {
        id: makeId("pptx", 0),
        title: baseTitle,
        type: "slide",
        verses: nonEmptyVerses.map((v) => v.text),
        verseLabels: nonEmptyVerses.map((v) => `Slide ${v.index}`),
      },
    ];
  }

  return {
    schedule,
    meta: {
      format: "pptx",
      projectName: baseTitle,
      importedCount: schedule.length,
      mediaSavedCount,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. EasyWorship parsers (.ewsx, .ews, .ewp, .ewb, .song, .xml, .rtf, .db, .mb)
// ---------------------------------------------------------------------------

function extractXmlScheduleItems(xmlText: string): ScheduleItem[] {
  const items: ScheduleItem[] = [];
  const cleanXml = xmlText.replace(/^\uFEFF/, "").trim();
  if (!cleanXml.includes("<")) return items;

  const parseBlockText = (raw: string): string => {
    const decoded = decodeXmlEntities(raw).trim();
    if (!decoded) return "";
    return decoded.trimStart().startsWith("{\\rtf") ? cleanEWRtf(decoded) : decoded;
  };

  // Try structured DOM parsing first
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(cleanXml, "application/xml");
    const parseErr = doc.getElementsByTagName("parsererror")[0];
    if (!parseErr) {
      const candidateTags = new Set([
        "serviceitem",
        "scheduleitem",
        "song",
        "presentation",
        "scripture",
        "item",
      ]);
      const allEls = Array.from(doc.getElementsByTagName("*"));
      const itemNodes = allEls.filter((el) => candidateTags.has(getLocalName(el)));

      const findChildText = (parent: Element, names: string[]): string => {
        const lowerSet = new Set(names.map((n) => n.toLowerCase()));
        for (const el of Array.from(parent.getElementsByTagName("*"))) {
          if (lowerSet.has(getLocalName(el)) && el.textContent?.trim()) {
            return el.textContent.trim();
          }
        }
        return "";
      };

      itemNodes.forEach((node, idx) => {
        // Avoid double-picking nested <Item> inside <ServiceItem>
        let p = node.parentElement;
        while (p) {
          if (candidateTags.has(getLocalName(p))) return;
          p = p.parentElement;
        }

        const title = decodeXmlEntities(
          findChildText(node, ["title", "name", "caption", "heading"]) ||
            node.getAttribute("title") ||
            node.getAttribute("name") ||
            ""
        ).trim();

        const artist = decodeXmlEntities(
          findChildText(node, ["author", "artist", "writer", "copyright"]) || "EasyWorship"
        ).trim();

        const verses: string[] = [];
        const verseLabels: string[] = [];

        const slideNodes = Array.from(node.getElementsByTagName("*")).filter((el) => {
          const ln = getLocalName(el);
          return ln === "slide" || ln === "slidetext" || ln === "verse";
        });

        slideNodes.forEach((slideEl, sIdx) => {
          const rawSlide =
            findChildText(slideEl, ["text", "bodytext", "rtf", "words", "lyrics", "content"]) ||
            slideEl.textContent?.trim() ||
            "";
          const plain = parseBlockText(rawSlide);
          if (plain) {
            const label =
              decodeXmlEntities(
                findChildText(slideEl, ["label", "name", "tag"]) ||
                  slideEl.getAttribute("label") ||
                  slideEl.getAttribute("name") ||
                  ""
              ).trim() || `Slide ${sIdx + 1}`;
            verses.push(plain);
            verseLabels.push(label);
          }
        });

        if (verses.length === 0) {
          const bulk = findChildText(node, [
            "lyrics",
            "words",
            "bodytext",
            "rtf",
            "text",
            "content",
          ]);
          const plain = parseBlockText(bulk);
          if (plain) {
            const split = parseEWSongVerses(plain);
            verses.push(...split.verses);
            verseLabels.push(...split.verseLabels);
          }
        }

        if (verses.length === 0) {
          const aTexts = Array.from(node.getElementsByTagName("*"))
            .filter((el) => getLocalName(el) === "t" && el.textContent?.trim())
            .map((el) => el.textContent!.trim());
          if (aTexts.length > 0) {
            verses.push(aTexts.join("\n"));
            verseLabels.push("Slide 1");
          }
        }

        if ((title || verses.length > 0) && title !== "EasyWorship Schedule" && title !== "Schedule") {
          const finalVerses = verses.length > 0 ? verses : [title];
          const finalLabels =
            verseLabels.length === finalVerses.length
              ? verseLabels
              : finalVerses.map((_, i) => `Slide ${i + 1}`);
          const tagType = getLocalName(node);
          items.push({
            id: makeId("ew-xml", idx),
            title: title || `Item EasyWorship ${idx + 1}`,
            artist,
            type: tagType === "scripture" ? "bible" : tagType === "presentation" ? "slide" : "song",
            verses: finalVerses,
            verseLabels: finalLabels,
          });
        }
      });
    }
  } catch {}

  if (items.length > 0) return items;

  // Fallback regex extraction for non-strict EasyWorship XML fragments
  const blocks =
    cleanXml.match(/<(?:[A-Za-z0-9_-]+:)?(?:ServiceItem|ScheduleItem|Song|Presentation|Item)(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?(?:ServiceItem|ScheduleItem|Song|Presentation|Item)>/gi) ||
    [];

  const targets = blocks.length > 0 ? blocks : [cleanXml];
  targets.forEach((block, idx) => {
    const titleMatch = block.match(/<(?:[A-Za-z0-9_-]+:)?(?:Title|Name|Caption)(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?(?:Title|Name|Caption)>/i);
    const bodyMatch = block.match(/<(?:[A-Za-z0-9_-]+:)?(?:Lyrics|Words|BodyText|Rtf|Text|Content)(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?(?:Lyrics|Words|BodyText|Rtf|Text|Content)>/i);
    const title = titleMatch ? decodeXmlEntities(titleMatch[1]).trim() : "";
    const plainBody = bodyMatch ? parseBlockText(bodyMatch[1]) : "";
    if (!title && !plainBody) return;
    if (title === "EasyWorship Schedule" || title === "Schedule") return;
    const { verses, verseLabels } = parseEWSongVerses(plainBody || title);
    items.push({
      id: makeId("ew-xml-rx", idx),
      title: title || `Item EasyWorship ${idx + 1}`,
      artist: "EasyWorship",
      type: "song",
      verses,
      verseLabels,
    });
  });

  return items;
}

function carveBinaryRtfItems(bytes: Uint8Array, defaultTitlePrefix: string): ScheduleItem[] {
  const items: ScheduleItem[] = [];
  const decoder = new TextDecoder("latin1");
  const raw = decoder.decode(bytes);
  const sig = "{\\rtf";
  let pos = raw.indexOf(sig);
  let lastEnd = 0;

  while (pos !== -1) {
    // Walk braces to extract the complete RTF document
    let depth = 0;
    let end = pos;
    let foundClose = false;
    while (end < raw.length && end - pos < 250000) {
      const ch = raw[end];
      if (ch === "\\") {
        end += 2;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end++;
          foundClose = true;
          break;
        }
      }
      end++;
    }

    if (!foundClose) {
      pos = raw.indexOf(sig, pos + sig.length);
      continue;
    }

    const rtfBlock = raw.slice(pos, end);
    const plain = cleanEWRtf(rtfBlock).trim();

    if (plain.length >= 4 && /[a-zA-Z0-9]{2,}/.test(plain)) {
      // Guess nearest readable ASCII title right before this RTF block
      let title = "";
      const lookbackStart = Math.max(lastEnd, pos - 220);
      const headerSlice = raw.slice(lookbackStart, pos);
      const asciiStrings = headerSlice.match(/[A-Za-z0-9][A-Za-z0-9 ,.'"()\-:;!?/&]{2,80}/g) || [];
      const ignoreWords = new Set([
        "title", "words", "author", "songs", "easyworship", "song", "dbisam",
        "paradox", "index", "copyright", "administrator", "notes", "key", "rtf",
        "arial", "calibri", "verdana", "tahoma", "times new roman", "default",
      ]);

      for (let i = asciiStrings.length - 1; i >= 0; i--) {
        const candidate = asciiStrings[i].trim();
        const lower = candidate.toLowerCase();
        if (
          candidate.length >= 3 &&
          !ignoreWords.has(lower) &&
          !/^[\d\s\-_.:]+$/.test(candidate) &&
          !/^[a-f0-9-]{20,}$/i.test(candidate)
        ) {
          title = candidate;
          break;
        }
      }

      if (!title) {
        const firstLine = plain.split("\n").map((l) => l.trim()).find(Boolean) || "";
        title =
          firstLine.length > 0 && firstLine.length <= 50
            ? firstLine
            : `${defaultTitlePrefix} ${items.length + 1}`;
      }

      const { verses, verseLabels } = parseEWSongVerses(plain);
      items.push({
        id: makeId("ew-bin", items.length),
        title,
        artist: "EasyWorship",
        type: "song",
        verses,
        verseLabels,
      });
    }

    lastEnd = end;
    pos = raw.indexOf(sig, end);
  }

  return items;
}

function isSqliteBuffer(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const header = "SQLite format 3\0";
  for (let i = 0; i < header.length; i++) {
    if (bytes[i] !== header.charCodeAt(i)) return false;
  }
  return true;
}

async function parseEwSqliteBytes(bytes: Uint8Array): Promise<ScheduleItem[]> {
  const items: ScheduleItem[] = [];
  if (!isSqliteBuffer(bytes)) return items;

  try {
    const sqlModule = await import("sql.js");
    const initSqlJs = (sqlModule as any).default || sqlModule;
    if (typeof initSqlJs !== "function") return items;

    const SQL = await initSqlJs({
      locateFile: () => "/sql-wasm-browser.wasm",
    });
    const db = new SQL.Database(bytes);
    try {
      const tableRes = db.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';"
      );
      const tableNames: string[] = (tableRes?.[0]?.values || []).map((r: any[]) => String(r[0]));
      const lowerMap = new Map(tableNames.map((t) => [t.toLowerCase(), t]));

      const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

      // Helper: query table rows as objects
      const readTable = (tableName: string): Record<string, any>[] => {
        const res = db.exec(`SELECT * FROM ${quoteIdent(tableName)};`);
        if (!res?.[0]) return [];
        const cols = res[0].columns;
        return res[0].values.map((row: any[]) => {
          const obj: Record<string, any> = {};
          cols.forEach((c: string, idx: number) => {
            obj[c.toLowerCase()] = row[idx];
          });
          return obj;
        });
      };

      const wordsById = new Map<string, string>();
      const wordTable =
        lowerMap.get("word") || lowerMap.get("words") || lowerMap.get("song_words");
      if (wordTable) {
        const rows = readTable(wordTable);
        rows.forEach((r) => {
          const key = String(r.song_id ?? r.rowid ?? r.id ?? "");
          const val = String(r.words ?? r.word ?? r.text ?? r.content ?? r.rtf ?? "");
          if (key && val) wordsById.set(key, val);
        });
      }

      const candidateTables = ["items", "item", "presentations", "presentation", "songs", "song"];
      for (const key of candidateTables) {
        const realName = lowerMap.get(key);
        if (!realName) continue;
        const rows = readTable(realName);
        rows.forEach((r, idx) => {
          const title = String(
            r.title ?? r.name ?? r.caption ?? r.heading ?? ""
          ).trim();
          const rowId = String(r.rowid ?? r.id ?? r.song_id ?? "");
          let rawBody = String(
            r.words ?? r.lyrics ?? r.text ?? r.content ?? r.rtf ?? r.description ?? ""
          ).trim();
          if (!rawBody && rowId && wordsById.has(rowId)) {
            rawBody = wordsById.get(rowId) || "";
          }
          if (!title && !rawBody) return;
          const plain = rawBody.trimStart().startsWith("{\\rtf")
            ? cleanEWRtf(rawBody)
            : rawBody;
          if (!plain && !title) return;
          const { verses, verseLabels } = parseEWSongVerses(plain || title);
          items.push({
            id: makeId("ew-sql", idx),
            title: title || `Item EasyWorship ${idx + 1}`,
            artist: String(r.author ?? r.artist ?? "EasyWorship").trim() || "EasyWorship",
            type: key.includes("presentation") ? "slide" : "song",
            verses,
            verseLabels,
          });
        });
        if (items.length > 0) break;
      }
    } finally {
      db.close();
    }
  } catch (err) {
    console.warn("Browser SQLite EasyWorship parse skipped:", err);
  }

  return items;
}

async function parseEasyWorshipZip(zip: JSZip, fileName: string): Promise<ParsedProjectResult> {
  const entries = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  const schedule: ScheduleItem[] = [];
  let mediaSavedCount = 0;

  // 1. Check if this archive is actually a PPTX disguised with .zip
  if (entries.some((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e))) {
    return parsePptxZip(zip, fileName);
  }

  // 2. Check JSON entries (Schedule.json, presentation.json, etc.)
  const jsonEntries = entries.filter((e) => e.toLowerCase().endsWith(".json"));
  jsonEntries.sort((a, b) => {
    const aScore = /schedule\.json$/i.test(a) ? -2 : /presentation/i.test(a) ? -1 : 0;
    const bScore = /schedule\.json$/i.test(b) ? -2 : /presentation/i.test(b) ? -1 : 0;
    return aScore - bScore;
  });

  for (const name of jsonEntries) {
    try {
      const txt = await zip.file(name)!.async("string");
      const parsed = parseChrOrJsonContent(txt, name);
      if (parsed && parsed.schedule.length > 0) {
        schedule.push(...parsed.schedule);
        if (/schedule\.json$/i.test(name)) break;
      }
    } catch {}
  }

  // 3. Check XML entries (Schedule.xml, *.song, *.xml)
  if (schedule.length === 0) {
    const xmlEntries = entries.filter((e) => /\.(xml|song)$/i.test(e));
    xmlEntries.sort((a, b) => {
      const aPri = /schedule\.xml$/i.test(a) ? -1 : 0;
      const bPri = /schedule\.xml$/i.test(b) ? -1 : 0;
      return aPri - bPri;
    });
    for (const name of xmlEntries) {
      try {
        const xmlText = await zip.file(name)!.async("string");
        const found = extractXmlScheduleItems(xmlText);
        if (found.length > 0) {
          schedule.push(...found);
          if (/schedule\.xml$/i.test(name)) break;
        }
      } catch {}
    }
  }

  // 4. Check SQLite DB entries inside .ewsx / .ewb / .zip
  if (schedule.length === 0) {
    const dbEntries = entries.filter((e) => /\.(db|sqlite|sqlite3|ewdb)$/i.test(e));
    for (const name of dbEntries) {
      try {
        const dbBytes = await zip.file(name)!.async("uint8array");
        const found = await parseEwSqliteBytes(dbBytes);
        if (found.length > 0) {
          schedule.push(...found);
        }
      } catch {}
    }
  }

  // 5. Check embedded PPTX files inside .ewsx
  const nestedPptx = entries.filter((e) => e.toLowerCase().endsWith(".pptx"));
  for (const name of nestedPptx) {
    try {
      const bytes = await zip.file(name)!.async("uint8array");
      const innerZip = await JSZip.loadAsync(bytes);
      const innerParsed = await parsePptxZip(innerZip, name.split("/").pop() || name);
      if (innerParsed.schedule.length > 0) {
        schedule.push(...innerParsed.schedule);
        mediaSavedCount += innerParsed.meta.mediaSavedCount || 0;
      }
    } catch {}
  }

  // 6. Check RTF / TXT entries inside .ewsx / .zip
  if (schedule.length === 0) {
    const textEntries = entries.filter((e) => /\.(rtf|txt)$/i.test(e));
    textEntries.forEach((name) => name);
    for (let i = 0; i < textEntries.length; i++) {
      const name = textEntries[i];
      try {
        const raw = await zip.file(name)!.async("string");
        const plain = name.toLowerCase().endsWith(".rtf") || raw.trimStart().startsWith("{\\rtf")
          ? cleanEWRtf(raw)
          : raw.trim();
        if (plain) {
          const { verses, verseLabels } = parseEWSongVerses(plain);
          schedule.push({
            id: makeId("ew-entry", i),
            title: stripExtension(name.split("/").pop() || name),
            artist: "EasyWorship",
            type: "song",
            verses,
            verseLabels,
          });
        }
      } catch {}
    }
  }

  // 7. Last resort: carve RTF blocks out of any remaining binary entry inside the archive
  if (schedule.length === 0) {
    for (const name of entries) {
      if (/\.(png|jpe?g|gif|webp|bmp|mp4|mov|webm|mp3|wav)$/i.test(name)) continue;
      try {
        const bytes = await zip.file(name)!.async("uint8array");
        const carved = carveBinaryRtfItems(bytes, stripExtension(name.split("/").pop() || fileName));
        if (carved.length > 0) {
          schedule.push(...carved);
        }
      } catch {}
    }
  }

  return {
    schedule,
    meta: {
      format: getFileExtension(fileName).replace(/^\./, "") || "ewsx",
      projectName: stripExtension(fileName),
      importedCount: schedule.length,
      mediaSavedCount,
    },
  };
}

function parsePlainTextSchedule(text: string, fileName: string): ScheduleItem[] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const blocks = normalized.includes("\n---")
    ? normalized.split(/\n-{3,}\n/)
    : [normalized];

  const items: ScheduleItem[] = [];
  blocks.forEach((block, idx) => {
    const trimmed = block.trim();
    if (!trimmed) return;
    const lines = trimmed.split("\n");
    let title = stripExtension(fileName);
    let body = trimmed;
    if (blocks.length > 1 && lines.length > 1 && lines[0].trim().length <= 80) {
      title = lines[0].trim();
      body = lines.slice(1).join("\n").trim();
    }
    const { verses, verseLabels } = parseEWSongVerses(body || title);
    items.push({
      id: makeId("txt", idx),
      title: title || `Item ${idx + 1}`,
      artist: "Import File",
      type: "song",
      verses,
      verseLabels,
    });
  });
  return items;
}

function isZipSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

/**
 * Unified 100% browser-side parser for Church Presenter (.chr / .json),
 * PowerPoint (.pptx), and EasyWorship (.ewsx, .ews, .ewp, .ewb, .song, .ewdb, .xml, .rtf, .db, .mb, .zip, .txt).
 */
export async function parseProjectOrPresentationFile(
  file: File
): Promise<ParsedProjectResult> {
  const ext = getFileExtension(file.name);
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  // 1. Church Presenter (.chr / .json)
  if (ext === ".chr" || ext === ".json") {
    const text = new TextDecoder("utf-8").decode(bytes);
    try {
      const parsed = parseChrOrJsonContent(text, file.name);
      if (parsed) return parsed;
    } catch (err: any) {
      // Check if user renamed a zip/ewsx/pptx file to .chr
      if (!isZipSignature(bytes)) {
        throw new Error(`Format file ${ext} tidak valid atau rusak: ${err?.message || "JSON tidak terbaca"}`);
      }
    }
    if (!isZipSignature(bytes)) {
      throw new Error(`Struktur file ${ext} tidak dikenali sebagai proyek Church Presenter.`);
    }
  }

  // 2. ZIP-based formats (.pptx, .ewsx, .ewb, .zip, or mislabeled zip archives)
  if (ext === ".pptx" || isZipSignature(bytes)) {
    const zip = await JSZip.loadAsync(bytes);
    if (ext === ".pptx") {
      return parsePptxZip(zip, file.name);
    }
    const zipResult = await parseEasyWorshipZip(zip, file.name);
    if (zipResult.schedule.length > 0) {
      return zipResult;
    }
    throw new Error(
      "Arsip jadwal EasyWorship terbaca, tetapi tidak ditemukan item lagu/slide yang berisi teks."
    );
  }

  // 3. SQLite EasyWorship files (.db / .ewdb / .sqlite)
  if (isSqliteBuffer(bytes) || ext === ".db" || ext === ".ewdb") {
    const sqlItems = await parseEwSqliteBytes(bytes);
    if (sqlItems.length > 0) {
      return {
        schedule: sqlItems,
        meta: {
          format: ext.replace(/^\./, "") || "db",
          projectName: stripExtension(file.name),
          importedCount: sqlItems.length,
        },
      };
    }
  }

  // 4. Text / XML / RTF / .song
  const utf8Text = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  const trimmedStart = utf8Text.trimStart();

  if (ext === ".xml" || ext === ".song" || trimmedStart.startsWith("<?xml") || /^<(?:Schedule|Service|Song|Presentation|Item)/i.test(trimmedStart)) {
    const xmlItems = extractXmlScheduleItems(utf8Text);
    if (xmlItems.length > 0) {
      return {
        schedule: xmlItems,
        meta: {
          format: ext.replace(/^\./, "") || "xml",
          projectName: stripExtension(file.name),
          importedCount: xmlItems.length,
        },
      };
    }
  }

  if (ext === ".rtf" || trimmedStart.startsWith("{\\rtf")) {
    const plain = cleanEWRtf(utf8Text);
    if (plain) {
      const { verses, verseLabels } = parseEWSongVerses(plain);
      return {
        schedule: [
          {
            id: makeId("ew-rtf", 0),
            title: stripExtension(file.name),
            artist: "EasyWorship",
            type: "song",
            verses,
            verseLabels,
          },
        ],
        meta: {
          format: "rtf",
          projectName: stripExtension(file.name),
          importedCount: 1,
        },
      };
    }
  }

  // 5. Legacy binary EasyWorship (.ews, .ewp, .mb, or non-zip .ewsx) — carve RTF blocks
  if (ext === ".ews" || ext === ".ewp" || ext === ".ewsx" || ext === ".mb" || ext === ".db") {
    const carved = carveBinaryRtfItems(bytes, stripExtension(file.name));
    if (carved.length > 0) {
      return {
        schedule: carved,
        meta: {
          format: ext.replace(/^\./, "") || "ews",
          projectName: stripExtension(file.name),
          importedCount: carved.length,
        },
      };
    }
    throw new Error(
      `Tidak dapat mengekstrak item dari file EasyWorship (${ext}). Untuk EasyWorship 6/7 gunakan ekspor Schedule (.ewsx), atau untuk EasyWorship 2009 pastikan file berisi lirik/RTF (seperti Songs.MB atau .ews).`
    );
  }

  // 6. Plain text schedule fallback
  if (ext === ".txt") {
    const txtItems = parsePlainTextSchedule(utf8Text, file.name);
    if (txtItems.length > 0) {
      return {
        schedule: txtItems,
        meta: {
          format: "txt",
          projectName: stripExtension(file.name),
          importedCount: txtItems.length,
        },
      };
    }
  }

  // 7. Last chance: check if unknown extension happens to contain valid JSON project
  try {
    const maybeChr = parseChrOrJsonContent(utf8Text, file.name);
    if (maybeChr) return maybeChr;
  } catch {}

  throw new Error(
    `Format file "${ext || "tidak dikenal"}" tidak didukung. Gunakan .chr, .pptx, atau file EasyWorship (.ewsx, .ews, .ewp, .ewb, .song, .xml, .rtf, .db, .mb).`
  );
}
