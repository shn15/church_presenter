import type { User } from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import {
  deleteObject,
  getDownloadURL,
  ref as storageRef,
  uploadBytes,
} from "firebase/storage";
import { db, handleFirestoreError, OperationType, storage } from "./firebase";
import type { CustomBible, ScheduleItem, Song } from "../types";
import type { UserAccount } from "./accountManager";

const VALID_ID_RE = /^[a-zA-Z0-9_\-]+$/;
const DEFAULT_SCHEDULE_ID = "active_schedule";

export function sanitizeCloudId(raw: string, fallbackPrefix = "doc"): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_\-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
  if (cleaned && VALID_ID_RE.test(cleaned)) {
    return cleaned;
  }
  return `${fallbackPrefix}_${Date.now()}`;
}

function clampStr(val: unknown, maxLen: number): string {
  return String(val ?? "").slice(0, maxLen);
}

function isValidCloudBgUrl(url?: string): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (trimmed.toLowerCase().startsWith("data:") || trimmed.toLowerCase().startsWith("blob:")) {
    return false;
  }
  return /^(https?:\/\/|\/).+/.test(trimmed);
}

function sanitizeSlideBgArray(raw: (string | undefined)[] | undefined, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, maxLen).map((u) => (isValidCloudBgUrl(u) ? String(u).trim() : ""));
}

function sanitizeStyleObject(item: Record<string, any>): Record<string, any> {
  const allowedKeys = [
    "textColor",
    "fontSizeMode",
    "fontSize",
    "textAlign",
    "textPosition",
    "textBold",
    "textItalic",
    "textShadow",
    "fontFamily",
    "textTransform",
    "backgroundOverride",
    "shapeDecoration",
    "textTracking",
    "textSpacing",
    "slideTransition",
    "textAnimation",
    "animationSpeed",
    "textOutline",
    "textOutlineColor",
    "bgOpacity",
    "bgBrightness",
    "bgBlur",
    "bgFit",
    "bgScale",
    "bgPositionX",
    "bgPositionY",
    "logoPosition",
  ];
  const style: Record<string, any> = {};
  for (const k of allowedKeys) {
    const v = item[k];
    if (v === undefined || v === null) continue;
    if (k === "backgroundOverride") {
      if (isValidCloudBgUrl(v)) style[k] = String(v).trim();
      continue;
    }
    if (typeof v === "string") {
      if (v.length <= 200) style[k] = v;
    } else if (typeof v === "number" || typeof v === "boolean") {
      style[k] = v;
    }
  }
  return style;
}

function buildItemPayload(
  uid: string,
  accountId: string,
  item: Song | ScheduleItem,
  maxSlides: number,
) {
  const verses = (Array.isArray(item.verses) ? item.verses : [])
    .slice(0, maxSlides)
    .map((v) => clampStr(v, 4000));
  const verseLabels = (Array.isArray(item.verseLabels) ? item.verseLabels : [])
    .slice(0, maxSlides)
    .map((l) => clampStr(l, 64));
  const slideBackgrounds = sanitizeSlideBgArray(item.slideBackgrounds, maxSlides);
  const style = sanitizeStyleObject(item as Record<string, any>);
  const artist = clampStr(item.artist || "", 120);
  const payload: Record<string, any> = {
    ownerId: uid,
    accountId: sanitizeCloudId(accountId, "acc"),
    title: clampStr(item.title || "Tanpa Judul", 200) || "Tanpa Judul",
    verses,
  };
  if (artist) payload.artist = artist;
  if (verseLabels.length > 0) payload.verseLabels = verseLabels;
  if (slideBackgrounds.some(Boolean)) payload.slideBackgrounds = slideBackgrounds;
  if (Object.keys(style).length > 0) payload.style = style;
  return payload;
}

export interface CloudBackgroundAsset {
  id: string;
  accountId: string;
  name: string;
  url: string;
  mediaKind: "image" | "video";
  source: "url" | "storage" | "folder";
  storagePath?: string;
}

export async function ensureCloudUserProfile(
  user: User,
  churchName?: string,
): Promise<void> {
  const uid = user.uid;
  const userPath = `users/${uid}`;
  const privatePath = `users/${uid}/private/info`;

  try {
    const userRef = doc(db, "users", uid);
    const snap = await getDoc(userRef);
    const displayName = clampStr(user.displayName || "Operator Utama", 100) || "Operator Utama";
    const resolvedChurch = clampStr(churchName || "Gereja Utama", 120) || "Gereja Utama";

    if (!snap.exists()) {
      await setDoc(userRef, {
        ownerId: uid,
        displayName,
        churchName: resolvedChurch,
        role: "operator",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (churchName) {
      await updateDoc(userRef, {
        displayName,
        churchName: resolvedChurch,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }

  if (user.email) {
    try {
      const privRef = doc(db, "users", uid, "private", "info");
      const privSnap = await getDoc(privRef);
      const email = clampStr(user.email, 200);
      if (!privSnap.exists()) {
        await setDoc(privRef, {
          ownerId: uid,
          email,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (privSnap.data()?.email !== email) {
        await updateDoc(privRef, {
          email,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, privatePath);
    }
  }
}

export async function saveCloudChurchAccounts(
  uid: string,
  accounts: UserAccount[],
): Promise<void> {
  const basePath = `users/${uid}/churchAccounts`;
  try {
    const safeList = accounts.slice(0, 20);
    for (const acc of safeList) {
      const docId = sanitizeCloudId(acc.id, "acc");
      const ref = doc(db, "users", uid, "churchAccounts", docId);
      const existingSnap = await getDoc(ref);
      const payload = {
        name: clampStr(acc.name || "Gereja Utama", 120) || "Gereja Utama",
        username: sanitizeCloudId(acc.username || "admin", "admin").slice(0, 64),
        operatorPin: clampStr(acc.operatorPin || "1234", 32) || "1234",
        updatedAt: serverTimestamp(),
      };
      if (!existingSnap.exists()) {
        await setDoc(ref, {
          ownerId: uid,
          ...payload,
          createdAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, payload);
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, basePath);
  }
}

export async function loadCloudChurchAccounts(uid: string): Promise<UserAccount[]> {
  const path = `users/${uid}/churchAccounts`;
  try {
    const q = query(
      collection(db, path),
      where("ownerId", "==", uid),
      limit(20),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        name: String(data.name || "Gereja Utama"),
        username: String(data.username || "admin"),
        operatorPin: String(data.operatorPin || "1234"),
        createdAt: data.createdAt?.toDate?.()?.toISOString?.() || new Date().toISOString(),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudSongs(
  uid: string,
  accountId: string,
  songs: Song[],
): Promise<number> {
  const path = `users/${uid}/songs`;
  try {
    const validSongs = songs
      .filter((s) => s && s.title && !String(s.id || "").startsWith("bible-") && !String(s.id || "").startsWith("mock-"))
      .slice(0, 150);

    let count = 0;
    const batchSize = 20;
    for (let i = 0; i < validSongs.length; i += batchSize) {
      const chunk = validSongs.slice(i, i + batchSize);
      const batch = writeBatch(db);
      for (const song of chunk) {
        const docId = sanitizeCloudId(song.id, "song");
        const ref = doc(db, path, docId);
        const existingSnap = await getDoc(ref);
        const base = buildItemPayload(uid, accountId, song, 80);
        if (!existingSnap.exists()) {
          batch.set(ref, {
            ...base,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          const { ownerId: _o, ...updatable } = base;
          batch.update(ref, {
            ...updatable,
            updatedAt: serverTimestamp(),
          });
        }
        count++;
      }
      await batch.commit();
    }
    return count;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCloudSong(uid: string, songId: string): Promise<void> {
  const docId = sanitizeCloudId(songId, "song");
  const path = `users/${uid}/songs/${docId}`;
  try {
    await deleteDoc(doc(db, "users", uid, "songs", docId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function loadCloudSongs(uid: string, accountId?: string): Promise<Song[]> {
  const path = `users/${uid}/songs`;
  try {
    const constraints = [where("ownerId", "==", uid)];
    if (accountId) {
      constraints.push(where("accountId", "==", sanitizeCloudId(accountId, "acc")));
    }
    const q = query(collection(db, path), ...constraints, limit(200));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        title: String(data.title || ""),
        artist: data.artist ? String(data.artist) : undefined,
        verses: Array.isArray(data.verses) ? data.verses.map(String) : [],
        verseLabels: Array.isArray(data.verseLabels) ? data.verseLabels.map(String) : undefined,
        slideBackgrounds: Array.isArray(data.slideBackgrounds)
          ? data.slideBackgrounds.map((u: any) => (u ? String(u) : undefined))
          : undefined,
        ...(data.style && typeof data.style === "object" ? data.style : {}),
      } as Song;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudPresentations(
  uid: string,
  accountId: string,
  presentations: Song[],
): Promise<number> {
  const path = `users/${uid}/presentations`;
  try {
    const safeList = presentations.filter((p) => p && p.title).slice(0, 60);
    let count = 0;
    for (const pres of safeList) {
      const docId = sanitizeCloudId(pres.id, "pres");
      const ref = doc(db, path, docId);
      const existingSnap = await getDoc(ref);
      const base = buildItemPayload(uid, accountId, pres, 100);
      if (!existingSnap.exists()) {
        await setDoc(ref, {
          ...base,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        const { ownerId: _o, ...updatable } = base;
        await updateDoc(ref, {
          ...updatable,
          updatedAt: serverTimestamp(),
        });
      }
      count++;
    }
    return count;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudPresentations(
  uid: string,
  accountId?: string,
): Promise<Song[]> {
  const path = `users/${uid}/presentations`;
  try {
    const constraints = [where("ownerId", "==", uid)];
    if (accountId) {
      constraints.push(where("accountId", "==", sanitizeCloudId(accountId, "acc")));
    }
    const q = query(collection(db, path), ...constraints, limit(100));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        title: String(data.title || ""),
        artist: data.artist ? String(data.artist) : undefined,
        verses: Array.isArray(data.verses) ? data.verses.map(String) : [],
        verseLabels: Array.isArray(data.verseLabels) ? data.verseLabels.map(String) : undefined,
        slideBackgrounds: Array.isArray(data.slideBackgrounds)
          ? data.slideBackgrounds.map((u: any) => (u ? String(u) : undefined))
          : undefined,
        ...(data.style && typeof data.style === "object" ? data.style : {}),
      } as Song;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudSchedule(
  uid: string,
  accountId: string,
  schedule: ScheduleItem[],
  title = "Jadwal Ibadah Aktif",
): Promise<number> {
  const safeAcc = sanitizeCloudId(accountId, "acc");
  const scheduleId = `${DEFAULT_SCHEDULE_ID}_${safeAcc}`;
  const headerPath = `users/${uid}/schedules/${scheduleId}`;
  const itemsPath = `${headerPath}/items`;

  try {
    const safeItems = schedule.filter((s) => s && s.title).slice(0, 120);
    const headerRef = doc(db, "users", uid, "schedules", scheduleId);
    const headerSnap = await getDoc(headerRef);
    if (!headerSnap.exists()) {
      await setDoc(headerRef, {
        ownerId: uid,
        accountId: safeAcc,
        title: clampStr(title, 200) || "Jadwal Ibadah Aktif",
        itemCount: safeItems.length,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(headerRef, {
        accountId: safeAcc,
        title: clampStr(title, 200) || "Jadwal Ibadah Aktif",
        itemCount: safeItems.length,
        updatedAt: serverTimestamp(),
      });
    }

    // Remove stale schedule items not in current list
    const existingSnap = await getDocs(
      query(collection(db, itemsPath), where("ownerId", "==", uid), limit(200)),
    );
    const activeDocIds = new Set(
      safeItems.map((item, idx) => sanitizeCloudId(item.id || `item_${idx}`, "item")),
    );
    for (const oldDoc of existingSnap.docs) {
      if (!activeDocIds.has(oldDoc.id)) {
        await deleteDoc(oldDoc.ref);
      }
    }

    let count = 0;
    for (let i = 0; i < safeItems.length; i++) {
      const item = safeItems[i];
      const itemId = sanitizeCloudId(item.id || `item_${i}`, "item");
      const itemRef = doc(db, itemsPath, itemId);
      const itemSnap = await getDoc(itemRef);
      const base = buildItemPayload(uid, safeAcc, item, 100);
      const validType =
        item.type === "song" ||
        item.type === "bible" ||
        item.type === "media" ||
        item.type === "slide"
          ? item.type
          : "song";
      const itemFields: Record<string, any> = {
        ...base,
        orderIndex: i,
        itemType: validType,
      };
      if (item.songId) itemFields.songId = sanitizeCloudId(item.songId, "song");

      if (!itemSnap.exists()) {
        await setDoc(itemRef, {
          ...itemFields,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        const { ownerId: _o, ...updatable } = itemFields;
        await updateDoc(itemRef, {
          ...updatable,
          updatedAt: serverTimestamp(),
        });
      }
      count++;
    }
    return count;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, itemsPath);
  }
}

export async function loadCloudActiveSchedule(
  uid: string,
  accountId: string,
): Promise<ScheduleItem[]> {
  const safeAcc = sanitizeCloudId(accountId, "acc");
  const scheduleId = `${DEFAULT_SCHEDULE_ID}_${safeAcc}`;
  const itemsPath = `users/${uid}/schedules/${scheduleId}/items`;
  try {
    const q = query(
      collection(db, itemsPath),
      where("ownerId", "==", uid),
      orderBy("orderIndex", "asc"),
      limit(150),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        songId: data.songId ? String(data.songId) : undefined,
        title: String(data.title || ""),
        artist: data.artist ? String(data.artist) : undefined,
        type: (data.itemType || "song") as ScheduleItem["type"],
        verses: Array.isArray(data.verses) ? data.verses.map(String) : [],
        verseLabels: Array.isArray(data.verseLabels) ? data.verseLabels.map(String) : undefined,
        slideBackgrounds: Array.isArray(data.slideBackgrounds)
          ? data.slideBackgrounds.map((u: any) => (u ? String(u) : undefined))
          : undefined,
        ...(data.style && typeof data.style === "object" ? data.style : {}),
      } as ScheduleItem;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, itemsPath);
  }
}

export async function saveCloudCustomBiblesMeta(
  uid: string,
  accountId: string,
  bibles: CustomBible[],
): Promise<number> {
  const path = `users/${uid}/customBibles`;
  try {
    const safeAcc = sanitizeCloudId(accountId, "acc");
    let count = 0;
    for (const b of bibles.slice(0, 30)) {
      if (!b || !b.id || !b.name) continue;
      const bibleId = sanitizeCloudId(b.id, "bible");
      const ref = doc(db, path, bibleId);
      const snap = await getDoc(ref);
      const bookNames = (Array.isArray(b.bookNames) ? b.bookNames : Object.keys(b.books || {}))
        .slice(0, 80)
        .map((n) => clampStr(n, 80));
      const fields: Record<string, any> = {
        accountId: safeAcc,
        name: clampStr(b.name, 120),
        bookNames,
      };
      if (!snap.exists()) {
        await setDoc(ref, {
          ownerId: uid,
          ...fields,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          ...fields,
          updatedAt: serverTimestamp(),
        });
      }
      count++;
    }
    return count;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudCustomBiblesMeta(
  uid: string,
  accountId?: string,
): Promise<CustomBible[]> {
  const path = `users/${uid}/customBibles`;
  try {
    const constraints = [where("ownerId", "==", uid)];
    if (accountId) {
      constraints.push(where("accountId", "==", sanitizeCloudId(accountId, "acc")));
    }
    const q = query(collection(db, path), ...constraints, limit(30));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        name: String(data.name || d.id),
        bookNames: Array.isArray(data.bookNames) ? data.bookNames.map(String) : [],
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudBackgroundAsset(
  uid: string,
  accountId: string,
  asset: {
    id?: string;
    name: string;
    url: string;
    mediaKind: "image" | "video";
    source: "url" | "storage" | "folder";
    storagePath?: string;
  },
): Promise<CloudBackgroundAsset | null> {
  if (!isValidCloudBgUrl(asset.url)) return null;
  const bgId = sanitizeCloudId(
    asset.id || `${asset.mediaKind}_${asset.name}`,
    "bg",
  );
  const path = `users/${uid}/backgrounds/${bgId}`;
  try {
    const ref = doc(db, "users", uid, "backgrounds", bgId);
    const snap = await getDoc(ref);
    const fields: Record<string, any> = {
      accountId: sanitizeCloudId(accountId, "acc"),
      name: clampStr(asset.name || "Background", 160) || "Background",
      url: clampStr(asset.url.trim(), 2048),
      mediaKind: asset.mediaKind,
      source: asset.source,
    };
    if (asset.storagePath) {
      fields.storagePath = clampStr(asset.storagePath, 512);
    }

    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...fields,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        ...fields,
        updatedAt: serverTimestamp(),
      });
    }
    return {
      id: bgId,
      accountId: fields.accountId,
      name: fields.name,
      url: fields.url,
      mediaKind: asset.mediaKind,
      source: asset.source,
      storagePath: fields.storagePath,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCloudBackgroundAsset(
  uid: string,
  bgId: string,
  storagePath?: string,
): Promise<void> {
  const safeId = sanitizeCloudId(bgId, "bg");
  const path = `users/${uid}/backgrounds/${safeId}`;
  try {
    if (storagePath) {
      try {
        await deleteObject(storageRef(storage, storagePath));
      } catch {
        // Storage object may already be removed or unavailable
      }
    }
    await deleteDoc(doc(db, "users", uid, "backgrounds", safeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function loadCloudBackgroundAssets(
  uid: string,
  accountId?: string,
): Promise<CloudBackgroundAsset[]> {
  const path = `users/${uid}/backgrounds`;
  try {
    const constraints = [where("ownerId", "==", uid)];
    if (accountId) {
      constraints.push(where("accountId", "==", sanitizeCloudId(accountId, "acc")));
    }
    const q = query(collection(db, path), ...constraints, limit(200));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        accountId: String(data.accountId || "acc_default"),
        name: String(data.name || "Background"),
        url: String(data.url || ""),
        mediaKind: data.mediaKind === "video" ? "video" : "image",
        source:
          data.source === "storage" || data.source === "folder"
            ? data.source
            : "url",
        storagePath: data.storagePath ? String(data.storagePath) : undefined,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

/**
 * Attempts to upload a background image/video binary directly to Firebase Storage
 * (so raw media files NEVER live inside Firestore documents).
 */
export async function uploadBackgroundFileToStorage(
  uid: string,
  file: File,
): Promise<{ url: string; storagePath: string; mediaKind: "image" | "video" }> {
  const mediaKind: "image" | "video" = file.type.startsWith("video/")
    ? "video"
    : "image";
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 100);
  const path = `users/${uid}/backgrounds/${Date.now()}_${safeName}`;
  const fileRef = storageRef(storage, path);
  await uploadBytes(fileRef, file, {
    contentType: file.type || (mediaKind === "video" ? "video/mp4" : "image/jpeg"),
  });
  const url = await getDownloadURL(fileRef);
  return { url, storagePath: path, mediaKind };
}

export interface FullCloudBackupPayload {
  accounts: UserAccount[];
  songs: Song[];
  presentations: Song[];
  schedule: ScheduleItem[];
  customBibles: CustomBible[];
  imageBackgrounds: string[];
  videoBackgrounds: string[];
}

export async function pushAllLocalDataToCloud(
  user: User,
  accountId: string,
  payload: FullCloudBackupPayload,
): Promise<{
  accounts: number;
  songs: number;
  presentations: number;
  scheduleItems: number;
  bibles: number;
  backgrounds: number;
}> {
  const uid = user.uid;
  await ensureCloudUserProfile(user, payload.accounts[0]?.name || "Gereja Utama");
  await saveCloudChurchAccounts(uid, payload.accounts);
  const songsCount = await saveCloudSongs(uid, accountId, payload.songs);
  const presCount = await saveCloudPresentations(uid, accountId, payload.presentations);
  const schedCount = await saveCloudSchedule(uid, accountId, payload.schedule);
  const bibleCount = await saveCloudCustomBiblesMeta(uid, accountId, payload.customBibles);

  let bgCount = 0;
  for (const url of payload.imageBackgrounds.slice(0, 80)) {
    if (!isValidCloudBgUrl(url)) continue;
    const name = decodeURIComponent(url.split("?")[0].split("/").pop() || "Image");
    const saved = await saveCloudBackgroundAsset(uid, accountId, {
      name,
      url,
      mediaKind: "image",
      source: url.startsWith("/") ? "folder" : "url",
    });
    if (saved) bgCount++;
  }
  for (const url of payload.videoBackgrounds.slice(0, 40)) {
    if (!isValidCloudBgUrl(url)) continue;
    const name = decodeURIComponent(url.split("?")[0].split("/").pop() || "Video");
    const saved = await saveCloudBackgroundAsset(uid, accountId, {
      name,
      url,
      mediaKind: "video",
      source: url.startsWith("/") ? "folder" : "url",
    });
    if (saved) bgCount++;
  }

  return {
    accounts: payload.accounts.length,
    songs: songsCount,
    presentations: presCount,
    scheduleItems: schedCount,
    bibles: bibleCount,
    backgrounds: bgCount,
  };
}
