/**
 * Unified Background Folder Manager
 * Reads directly from the single dedicated `/public/backgrounds/` folder (via `/backgrounds/manifest.json` & `/api/local-backgrounds`)
 * and stores client-added files as raw binary files inside a dedicated browser OPFS `"backgrounds"` folder + IndexedDB Blob store
 * (never converting images or videos into base64/code).
 */

import { hasNodeBackend } from "./backendEnv";

export interface BackgroundFolderListing {
  images: string[];
  videos: string[];
}

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".ogg", ".ogv", ".mov", ".m4v", ".mkv", ".avi", ".3gp", ".flv", ".ts", ".m3u8"]);

export function inferMediaMime(nameOrUrl: string, fallbackKind: "image" | "video"): string {
  const clean = (nameOrUrl || "").split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith(".mp4") || clean.endsWith(".m4v")) return "video/mp4";
  if (clean.endsWith(".webm")) return "video/webm";
  if (clean.endsWith(".ogg") || clean.endsWith(".ogv")) return "video/ogg";
  if (clean.endsWith(".mov")) return "video/quicktime";
  if (clean.endsWith(".mkv")) return "video/x-matroska";
  if (clean.endsWith(".avi")) return "video/x-msvideo";
  if (clean.endsWith(".3gp")) return "video/3gpp";
  if (clean.endsWith(".png")) return "image/png";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".gif")) return "image/gif";
  if (clean.endsWith(".svg")) return "image/svg+xml";
  if (clean.endsWith(".avif")) return "image/avif";
  return fallbackKind === "video" ? "video/mp4" : "image/jpeg";
}

export function isColorBackground(bg?: string): boolean {
  if (!bg) return false;
  const clean = bg.trim().toLowerCase();
  if (!clean) return false;
  return (
    clean.startsWith("#") ||
    clean.startsWith("rgb(") ||
    clean.startsWith("rgba(") ||
    clean.startsWith("hsl(") ||
    clean.startsWith("hsla(") ||
    clean.startsWith("linear-gradient(") ||
    clean.startsWith("radial-gradient(") ||
    clean.startsWith("conic-gradient(") ||
    clean === "transparent"
  );
}

export function isVideoExtension(nameOrUrl: string): boolean {
  const clean = (nameOrUrl || "").split(/[?#]/)[0].toLowerCase();
  for (const ext of VIDEO_EXTENSIONS) {
    if (clean.endsWith(ext)) return true;
  }
  return false;
}

export function isImageExtension(nameOrUrl: string): boolean {
  const clean = (nameOrUrl || "").split(/[?#]/)[0].toLowerCase();
  for (const ext of IMAGE_EXTENSIONS) {
    if (clean.endsWith(ext)) return true;
  }
  return false;
}

export function isVideoUrl(url?: string, knownVideoKeys?: ReadonlySet<string>): boolean {
  if (!url || isColorBackground(url)) return false;
  const trimmed = url.trim();
  const clean = trimmed.toLowerCase();

  if (knownVideoKeys && knownVideoKeys.size > 0) {
    if (knownVideoKeys.has(trimmed)) return true;
    const withoutQuery = trimmed.split(/[?#]/)[0];
    if (knownVideoKeys.has(withoutQuery)) return true;
    const filename = withoutQuery.split("/").pop() || "";
    if (filename && knownVideoKeys.has(filename)) return true;
  }

  if (clean.startsWith("data:video") || clean.startsWith("blob:video")) {
    return true;
  }

  if (isImageExtension(clean)) {
    return false;
  }

  if (isVideoExtension(clean)) {
    return true;
  }

  return (
    clean.includes("mixkit.co/videos") ||
    clean.includes("mime=video") ||
    clean.includes("format=mp4") ||
    /\.(mp4|webm|ogg|ogv|mov|m4v|mkv|avi)(?:[?#&/]|$)/i.test(clean)
  );
}

/**
 * Fetches the list of image & video URLs directly from the dedicated `/backgrounds/` folder.
 * Works identically on Vercel static hosting (`/backgrounds/manifest.json`) and local/Node server (`/api/local-backgrounds`).
 */
export async function fetchFolderBackgrounds(): Promise<BackgroundFolderListing> {
  const images = new Set<string>();
  const videos = new Set<string>();

  // 1. Read static manifest generated from `/public/backgrounds/` (works on Vercel & GitHub Pages)
  try {
    const res = await fetch(`/backgrounds/manifest.json?t=${Date.now()}`, {
      cache: "no-store",
    });
    const ct = res.headers.get("content-type") || "";
    if (res.ok && ct.includes("application/json")) {
      const data = await res.json();
      if (Array.isArray(data?.images)) {
        data.images.forEach((u: unknown) => {
          if (typeof u === "string" && u.trim()) images.add(u.trim());
        });
      }
      if (Array.isArray(data?.videos)) {
        data.videos.forEach((u: unknown) => {
          if (typeof u === "string" && u.trim()) videos.add(u.trim());
        });
      }
    }
  } catch {}

  // 2. Also query Express backend directory listing if available
  if (hasNodeBackend()) {
    try {
      const res = await fetch("/api/local-backgrounds");
      const ct = res.headers.get("content-type") || "";
      if (res.ok && ct.includes("application/json")) {
        const data = await res.json();
        if (Array.isArray(data?.images)) {
          data.images.forEach((u: unknown) => {
            if (typeof u === "string" && u.trim()) images.add(u.trim());
          });
        }
        if (Array.isArray(data?.videos)) {
          data.videos.forEach((u: unknown) => {
            if (typeof u === "string" && u.trim()) videos.add(u.trim());
          });
        }
      }
    } catch {}
  }

  return {
    images: Array.from(images),
    videos: Array.from(videos),
  };
}

/**
 * Opens the dedicated browser OPFS `"backgrounds"` folder (`navigator.storage.getDirectory()`)
 */
async function getOpfsBackgroundsDir(create = true): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("backgrounds", { create });
  } catch {
    return null;
  }
}

function normalizeFolderFileName(pathOrName: string): string {
  const clean = (pathOrName || "").split("?")[0];
  const rawName = clean.substring(clean.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(rawName).replace(/[\\/]/g, "_");
  } catch {
    return rawName.replace(/[\\/]/g, "_");
  }
}

export async function saveFileToOpfsFolder(fileNameOrPath: string, blob: Blob): Promise<boolean> {
  try {
    const dir = await getOpfsBackgroundsDir(true);
    if (!dir) return false;
    const safeName = normalizeFolderFileName(fileNameOrPath);
    if (!safeName) return false;
    const handle = await dir.getFileHandle(safeName, { create: true });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

export async function readAllFromOpfsFolder(): Promise<
  Array<{ id: string; file: File; name: string; type: string; mediaKind: "image" | "video" }>
> {
  const results: Array<{
    id: string;
    file: File;
    name: string;
    type: string;
    mediaKind: "image" | "video";
  }> = [];

  try {
    const dir = await getOpfsBackgroundsDir(false);
    if (!dir) return results;

    // @ts-ignore - entries() exists on FileSystemDirectoryHandle in modern browsers
    for await (const [entryName, handle] of dir.entries()) {
      if (handle.kind !== "file") continue;
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        if (file.size === 0) continue;
        const isVid = file.type.startsWith("video/") || isVideoExtension(entryName);
        results.push({
          id: `/local-media/${encodeURIComponent(entryName)}`,
          file,
          name: entryName,
          type: file.type || (isVid ? "video/mp4" : "image/jpeg"),
          mediaKind: isVid ? "video" : "image",
        });
      } catch {}
    }
  } catch {}

  return results;
}

export async function deleteFromOpfsFolder(fileNameOrPath: string): Promise<void> {
  try {
    const dir = await getOpfsBackgroundsDir(false);
    if (!dir) return;
    const safeName = normalizeFolderFileName(fileNameOrPath);
    if (!safeName) return;
    await dir.removeEntry(safeName);
  } catch {}
}
