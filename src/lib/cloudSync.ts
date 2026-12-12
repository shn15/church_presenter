import mqtt, { MqttClient } from "mqtt";
import { Slide, Shift } from "../types";
import {
  extractMediaPath,
  findMediaByUrl,
  saveMedia,
} from "./indexedDbMedia";
import { inferMediaMime, isVideoExtension } from "./backgroundFolder";

export interface SyncedSettings {
  outputResolution?: string;
  transitionDuration?: number;
  globalFontFamily?: string;
  globalTextTransform?: string;
  lowerThirdMode?: boolean;
  globalFontSizeScale?: number;
  globalTextShadowStyle?: string;
  chromaKeyColor?: string;
  cameraBgEnabled?: boolean;
  cameraBgDeviceId?: string;
  cameraBgLabel?: string;
  cameraBgMirror?: boolean;
  cameraBgBrightness?: number;
  cameraBgOpacity?: number;
  cameraBgBlur?: number;
  cameraBgFit?: "cover" | "contain";
  _syncTs?: number;
  _syncSession?: string;
}

export const MQTT_BROKERS = [
  "wss://broker.emqx.io:8084/mqtt",
  "wss://broker.hivemq.com:8884/mqtt",
] as const;

export const CLOUD_SYNC_BROKER_COUNT = MQTT_BROKERS.length;

function hashString(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function getSyncRoomId(accountId: string): string {
  const safeAcc = (accountId || "acc_default").replace(/[^a-zA-Z0-9_-]/g, "");
  if (typeof window === "undefined") return `cp-${safeAcc}`;

  try {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get("room");
    if (urlRoom && urlRoom.trim()) {
      const cleanRoom = urlRoom.trim();
      localStorage.setItem(`cp_sync_room_${safeAcc}`, cleanRoom);
      sessionStorage.setItem(`cp_sync_room_${safeAcc}`, cleanRoom);
      return cleanRoom;
    }

    const stored =
      sessionStorage.getItem(`cp_sync_room_${safeAcc}`) ||
      localStorage.getItem(`cp_sync_room_${safeAcc}`);
    if (stored && stored.trim()) {
      return stored.trim();
    }

    const generated = `cp-${safeAcc}-${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem(`cp_sync_room_${safeAcc}`, generated);
    return generated;
  } catch {
    return `cp-${safeAcc}`;
  }
}

export function isLocalOrUploadMedia(url?: string): boolean {
  if (!url) return false;
  return url.includes("/local-media/") || url.includes("/uploads/");
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + chunkSize))
    );
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface OperatorStatus {
  active: boolean;
  isLive: boolean;
  ts: number;
  senderId?: string;
  replyTo?: string;
  replyToIds?: string[];
  explicitOffline?: boolean;
}

interface CloudSyncCallbacks {
  onSlide?: (slide: Slide, ts: number) => void;
  onShift?: (shift: Shift, ts: number) => void;
  onSettings?: (settings: SyncedSettings, ts: number) => void;
  onOperatorStatus?: (status: OperatorStatus) => void;
  onMediaReceived?: (mediaPath: string) => void;
  onConnectionChange?: (connectedBrokerCount: number) => void;
  onViewerCountChange?: (count: number) => void;
}

const MAX_CONCURRENT_WEBRTC = 4;

export class CloudSyncClient {
  private roomId: string;
  private clients: Map<number, MqttClient> = new Map();
  private subscribedAtByBroker: Map<number, number> = new Map();
  private clientId: string;
  private destroyed = false;
  private callbacks: CloudSyncCallbacks;
  private isOperatorMode: boolean;

  private lastSlideTs = 0;
  private lastShiftTs = 0;
  private lastSettingsTs = 0;
  private lastStatusTs = 0;
  private lastConnectedCount = -1;
  private hasReceivedInitialSlide = false;
  private recentPingIds: Set<string> = new Set();
  private seenIncomingPingIds: Set<string> = new Set();
  private pendingReplyPingIds: Set<string> = new Set();
  private pingBatchTimer: number | null = null;
  private seenMediaReqKeys: Map<string, number> = new Map();
  private lastActiveSenderId = "";
  private currentStatus: OperatorStatus | null = null;
  private lastPublishedStateKey = "";
  private lastPublishedSlide: Slide | null = null;
  private lastPublishedSettings: SyncedSettings | null = null;
  private lastPublishedShift: Shift | null = null;

  private requestedMedia = new Map<string, number>();
  private queuedMediaRequests = new Set<string>();
  private mediaJitterTimers = new Map<string, number>();
  private incomingChunks = new Map<
    string,
    {
      path: string;
      name: string;
      mime: string;
      mediaKind: "image" | "video";
      total: number;
      chunks: Map<number, string>;
      updatedAt: number;
    }
  >();
  private peerConnections = new Map<string, RTCPeerConnection>();
  private backupTimers: number[] = [];
  private brokerRetryTimers = new Map<number, number>();
  private brokerFailures = new Map<number, number>();
  private pendingOfflineTimer: number | null = null;
  private onlineListener: (() => void) | null = null;
  private pageHideListener: (() => void) | null = null;
  private activeViewers = new Map<string, number>();
  private lastReportedViewerCount = -1;
  private viewerPruneInterval: number | null = null;
  private presenceInterval: number | null = null;
  private presenceJitterTimer: number | null = null;
  private viewerCountTimer: number | null = null;
  private lastPresenceSentAt = 0;
  private hasSentPresenceOnce = false;

  constructor(
    roomId: string,
    isOperatorMode: boolean,
    callbacks: CloudSyncCallbacks
  ) {
    this.roomId = roomId;
    this.isOperatorMode = isOperatorMode;
    this.callbacks = callbacks;
    this.clientId = `u_${Math.random().toString(36).slice(2, 9)}`;
    if (typeof window !== "undefined") {
      this.onlineListener = () => {
        if (!this.destroyed) {
          this.brokerFailures.clear();
          this.ensureConnected();
        }
      };
      window.addEventListener("online", this.onlineListener);

      if (this.isOperatorMode) {
        this.viewerPruneInterval = window.setInterval(() => {
          this.pruneStaleViewers();
        }, 5000);
      } else {
        const presenceTickMs = 25000 + Math.floor(Math.random() * 4000);
        this.presenceInterval = window.setInterval(() => {
          if (!this.destroyed && this.isAnyBrokerConnected()) {
            this.publishViewerPresence(true);
          }
        }, presenceTickMs);
        this.pageHideListener = () => {
          if (!this.destroyed && this.isAnyBrokerConnected()) {
            this.publishViewerPresence(false, true);
          }
        };
        window.addEventListener("pagehide", this.pageHideListener);
      }
    }
    this.connectPrimaryBrokers();
  }

  private get prefix() {
    return `churchpresenter/v2/${this.roomId}`;
  }

  public getConnectedBrokerCount(): number {
    let count = 0;
    for (const c of this.clients.values()) {
      if (c.connected) count += 1;
    }
    return count;
  }

  private emitConnectionChange() {
    const count = this.getConnectedBrokerCount();
    if (count !== this.lastConnectedCount) {
      this.lastConnectedCount = count;
      this.callbacks.onConnectionChange?.(count);
    }
  }

  private isAnyBrokerConnected(): boolean {
    for (const c of this.clients.values()) {
      if (c.connected) return true;
    }
    return false;
  }

  private publishAll(
    topic: string,
    payload: string,
    options?: { qos?: 0 | 1 | 2; retain?: boolean }
  ) {
    for (const c of this.clients.values()) {
      if (c.connected) {
        try {
          c.publish(topic, payload, options);
        } catch {}
      }
    }
  }

  private publishSingleBroker(
    preferredBrokerIndex: number,
    topic: string,
    payload: string,
    options?: { qos?: 0 | 1 | 2; retain?: boolean }
  ): boolean {
    const preferred = this.clients.get(preferredBrokerIndex);
    if (preferred?.connected) {
      try {
        preferred.publish(topic, payload, options);
        return true;
      } catch {}
    }
    for (const c of this.clients.values()) {
      if (c.connected) {
        try {
          c.publish(topic, payload, options);
          return true;
        } catch {}
      }
    }
    return false;
  }

  private connectPrimaryBrokers() {
    if (this.destroyed || typeof window === "undefined") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }

    this.connectBroker(0);
    if (this.isOperatorMode) {
      this.connectBroker(1);
    }

    this.backupTimers.forEach((t) => window.clearTimeout(t));
    this.backupTimers = [];

    if (!this.isOperatorMode) {
      const tBackup = window.setTimeout(() => {
        if (this.destroyed) return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        if (!this.lastActiveSenderId || !this.isAnyBrokerConnected()) {
          this.connectBroker(1);
        }
      }, 1200);
      this.backupTimers.push(tBackup);
    }
  }

  private ensureConnected() {
    if (this.destroyed || typeof window === "undefined") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (!this.isAnyBrokerConnected()) {
      this.brokerFailures.clear();
      this.connectBroker(0);
      this.connectBroker(1);
    } else if (this.isOperatorMode) {
      if (
        !this.clients.has(0) &&
        !this.brokerRetryTimers.has(0) &&
        (this.brokerFailures.get(0) || 0) < 3
      ) {
        this.connectBroker(0);
      }
      if (
        !this.clients.has(1) &&
        !this.brokerRetryTimers.has(1) &&
        (this.brokerFailures.get(1) || 0) < 3
      ) {
        this.connectBroker(1);
      }
    }
  }

  private scheduleBrokerReconnect(brokerIndex: number) {
    if (this.destroyed || typeof window === "undefined") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;

    const existingTimer = this.brokerRetryTimers.get(brokerIndex);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      this.brokerRetryTimers.delete(brokerIndex);
    }

    const failures = (this.brokerFailures.get(brokerIndex) || 0) + 1;
    this.brokerFailures.set(brokerIndex, failures);

    const altIndex = brokerIndex === 0 ? 1 : 0;
    if (
      !this.clients.has(altIndex) &&
      !this.brokerRetryTimers.has(altIndex) &&
      (this.brokerFailures.get(altIndex) || 0) < 3
    ) {
      this.connectBroker(altIndex);
    }

    // Circuit-breaker: stop retrying a blocked/unreachable broker once another healthy broker is active
    if (this.isAnyBrokerConnected() && failures >= 3) {
      return;
    }

    const delay =
      failures === 1
        ? 3000
        : failures === 2
        ? 8000
        : Math.min(60000, 15000 * Math.pow(2, Math.min(failures - 3, 2)));

    const timer = window.setTimeout(() => {
      this.brokerRetryTimers.delete(brokerIndex);
      if (this.destroyed) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      this.connectBroker(brokerIndex);
    }, delay);
    this.brokerRetryTimers.set(brokerIndex, timer);
  }

  private connectBroker(brokerIndex: number) {
    if (this.destroyed || typeof window === "undefined") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const brokerUrl = MQTT_BROKERS[brokerIndex];
    if (!brokerUrl) return;
    if (this.clients.has(brokerIndex)) return;

    const pendingTimer = this.brokerRetryTimers.get(brokerIndex);
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer);
      this.brokerRetryTimers.delete(brokerIndex);
    }

    try {
      const client = mqtt.connect(brokerUrl, {
        clientId: `${this.clientId}_b${brokerIndex}_${Date.now().toString(36)}`,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: 10000,
        keepalive: 25,
        ...(this.isOperatorMode
          ? {
              will: {
                topic: `${this.prefix}/status`,
                payload: JSON.stringify({
                  active: false,
                  isLive: false,
                  ts: Date.now(),
                  senderId: this.clientId,
                }),
                qos: 1,
                retain: true,
              },
            }
          : {}),
      });

      this.clients.set(brokerIndex, client);

      const handleDisconnect = () => {
        if (this.clients.get(brokerIndex) !== client) return;
        this.clients.delete(brokerIndex);
        this.subscribedAtByBroker.delete(brokerIndex);
        try {
          client.end(true);
        } catch {}
        this.emitConnectionChange();
        if (!this.destroyed) {
          this.scheduleBrokerReconnect(brokerIndex);
        }
      };

      client.on("connect", () => {
        if (this.destroyed || this.clients.get(brokerIndex) !== client) return;
        this.brokerFailures.set(brokerIndex, 0);
        this.emitConnectionChange();
        const topics = [
          `${this.prefix}/slide`,
          `${this.prefix}/shift`,
          `${this.prefix}/settings`,
          `${this.prefix}/status`,
          `${this.prefix}/media-chunk/+`,
          `${this.prefix}/webrtc/${this.clientId}`,
        ];
        if (this.isOperatorMode) {
          topics.push(`${this.prefix}/media-req`);
          topics.push(`${this.prefix}/ping`);
          topics.push(`${this.prefix}/presence`);
        } else {
          topics.push(`${this.prefix}/pong/${this.clientId}`);
        }
        client.subscribe(topics, { qos: this.isOperatorMode ? 1 : 0 }, () => {
          if (this.destroyed || this.clients.get(brokerIndex) !== client) return;
          this.subscribedAtByBroker.set(brokerIndex, Date.now());
          if (this.isOperatorMode && this.currentStatus) {
            this.publishOperatorStatusToClient(client, this.currentStatus, 1);
          } else if (!this.isOperatorMode) {
            this.pingOperator();
            this.publishViewerPresence(true);
          }
          if (this.queuedMediaRequests.size > 0) {
            const pending = Array.from(this.queuedMediaRequests);
            this.queuedMediaRequests.clear();
            pending.forEach((u) => this.requestMediaTransfer(u));
          }
        });
      });

      client.on("message", (topic, payload, packet) => {
        if (this.destroyed) return;
        try {
          const text = new TextDecoder().decode(payload);
          const data = JSON.parse(text);
          void this.handleMessage(
            brokerIndex,
            topic,
            data,
            Boolean(packet?.retain)
          );
        } catch {}
      });

      client.on("error", handleDisconnect);
      client.on("close", handleDisconnect);

      client.on("offline", () => {
        this.emitConnectionChange();
      });
    } catch {
      this.scheduleBrokerReconnect(brokerIndex);
    }
  }

  private publishOperatorStatusToClient(
    client: MqttClient,
    status: OperatorStatus,
    qos: 0 | 1 = 0
  ) {
    if (!client.connected) return;
    try {
      client.publish(`${this.prefix}/status`, JSON.stringify(status), {
        qos,
        retain: true,
      });
    } catch {}
  }

  private clearPendingOffline() {
    if (this.pendingOfflineTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.pendingOfflineTimer);
      this.pendingOfflineTimer = null;
    }
  }

  private acceptIncomingStatus(
    data: any,
    isDirectReply: boolean,
    isRetained: boolean,
    subscribedAt: number
  ) {
    if (!data || typeof data.active !== "boolean") return;
    const ts = typeof data.ts === "number" ? data.ts : Date.now();
    const isLivePushAfterSubscribe =
      subscribedAt > 0 && Date.now() - subscribedAt > 1500;
    const senderChanged = Boolean(
      data.senderId && data.senderId !== this.lastActiveSenderId
    );

    if (!isDirectReply && isRetained && !isLivePushAfterSubscribe) {
      return;
    }

    if (data.active) {
      this.clearPendingOffline();
      if (data.senderId) {
        this.lastActiveSenderId = data.senderId;
      }
      if (
        !this.isOperatorMode &&
        senderChanged &&
        this.hasSentPresenceOnce &&
        typeof window !== "undefined" &&
        this.presenceJitterTimer === null
      ) {
        const delay = 150 + Math.floor(Math.random() * 1000);
        this.presenceJitterTimer = window.setTimeout(() => {
          this.presenceJitterTimer = null;
          if (!this.destroyed && this.isAnyBrokerConnected()) {
            this.publishViewerPresence(true, true);
          }
        }, delay);
      }
      if (ts >= this.lastStatusTs || isDirectReply || senderChanged) {
        this.lastStatusTs = ts;
        this.callbacks.onOperatorStatus?.({
          active: true,
          isLive: data.isLive !== false,
          ts,
          senderId: data.senderId,
          replyTo: data.replyTo,
        });
      }
    } else {
      if (
        this.lastActiveSenderId &&
        data.senderId &&
        data.senderId !== this.lastActiveSenderId
      ) {
        return;
      }

      const emitOffline = () => {
        this.pendingOfflineTimer = null;
        if (this.destroyed) return;
        this.lastStatusTs = Math.max(this.lastStatusTs, ts);
        this.callbacks.onOperatorStatus?.({
          active: false,
          isLive: false,
          ts,
          senderId: data.senderId,
          replyTo: data.replyTo,
          explicitOffline: Boolean(data.explicitOffline),
        });
      };

      if (data.explicitOffline) {
        this.clearPendingOffline();
        emitOffline();
      } else if (typeof window !== "undefined") {
        if (this.pendingOfflineTimer === null) {
          this.pingOperator();
          this.pendingOfflineTimer = window.setTimeout(emitOffline, 2500);
        }
      } else {
        emitOffline();
      }
    }
  }

  private flushBatchedPingReplies() {
    this.pingBatchTimer = null;
    if (this.destroyed || !this.isOperatorMode || !this.currentStatus) return;
    if (this.pendingReplyPingIds.size === 0) return;

    const replyIds = Array.from(this.pendingReplyPingIds).slice(-40);
    this.pendingReplyPingIds.clear();

    const ts = Date.now();
    this.lastStatusTs = ts;
    const payload: OperatorStatus = {
      active: this.currentStatus.active,
      isLive: this.currentStatus.isLive,
      ts,
      senderId: this.clientId,
      replyTo: replyIds[replyIds.length - 1],
      ...(replyIds.length > 1 ? { replyToIds: replyIds } : {}),
    };
    this.currentStatus = payload;
    this.publishAll(`${this.prefix}/status`, JSON.stringify(payload), {
      qos: 0,
      retain: true,
    });
  }

  private scheduleViewerCountEmit() {
    if (!this.isOperatorMode || this.destroyed) return;
    if (typeof window === "undefined") {
      const nextCount = this.activeViewers.size;
      if (nextCount !== this.lastReportedViewerCount) {
        this.lastReportedViewerCount = nextCount;
        this.callbacks.onViewerCountChange?.(nextCount);
      }
      return;
    }
    if (this.viewerCountTimer !== null) return;
    this.viewerCountTimer = window.setTimeout(() => {
      this.viewerCountTimer = null;
      if (this.destroyed) return;
      const nextCount = this.activeViewers.size;
      if (nextCount !== this.lastReportedViewerCount) {
        this.lastReportedViewerCount = nextCount;
        this.callbacks.onViewerCountChange?.(nextCount);
      }
    }, 350);
  }

  private pruneStaleViewers() {
    if (!this.isOperatorMode || this.destroyed) return;
    const cutoff = Date.now() - 65000;
    let changed = false;
    for (const [viewerId, lastSeen] of this.activeViewers.entries()) {
      if (lastSeen < cutoff) {
        this.activeViewers.delete(viewerId);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleViewerCountEmit();
    }
  }

  public publishViewerPresence(alive: boolean, force = false) {
    if (this.destroyed || this.isOperatorMode || !this.isAnyBrokerConnected()) return;
    const now = Date.now();
    if (alive && !force && now - this.lastPresenceSentAt < 2500) {
      return;
    }
    this.lastPresenceSentAt = now;
    this.hasSentPresenceOnce = true;
    this.publishAll(
      `${this.prefix}/presence`,
      JSON.stringify({
        clientId: this.clientId,
        alive,
        ts: now,
      }),
      { qos: 0, retain: false }
    );
  }

  private async handleMessage(
    brokerIndex: number,
    topic: string,
    data: any,
    isRetained: boolean
  ) {
    const p = this.prefix;

    if (topic === `${p}/slide` && data?.slide) {
      const ts = typeof data.ts === "number" ? data.ts : Date.now();
      if (ts >= this.lastSlideTs && data.senderId !== this.clientId) {
        this.lastSlideTs = ts;
        this.hasReceivedInitialSlide = true;
        this.callbacks.onSlide?.(data.slide, ts);
      }
      return;
    }

    if (topic === `${p}/shift` && data?.shift) {
      const ts = typeof data.ts === "number" ? data.ts : Date.now();
      if (ts >= this.lastShiftTs && data.senderId !== this.clientId) {
        this.lastShiftTs = ts;
        this.callbacks.onShift?.(data.shift, ts);
      }
      return;
    }

    if (topic === `${p}/settings` && data?.settings) {
      const ts = typeof data.ts === "number" ? data.ts : Date.now();
      if (ts >= this.lastSettingsTs && data.senderId !== this.clientId) {
        this.lastSettingsTs = ts;
        this.callbacks.onSettings?.(data.settings, ts);
      }
      return;
    }

    if (topic === `${p}/pong/${this.clientId}` && data) {
      if (data.senderId === this.clientId) return;
      const ts = typeof data.ts === "number" ? data.ts : Date.now();
      if (data.settings && ts >= this.lastSettingsTs) {
        this.lastSettingsTs = ts;
        this.callbacks.onSettings?.(data.settings, ts);
      }
      if (data.shift && ts >= this.lastShiftTs) {
        this.lastShiftTs = ts;
        this.callbacks.onShift?.(data.shift, ts);
      }
      if (data.slide && ts >= this.lastSlideTs) {
        this.lastSlideTs = ts;
        this.hasReceivedInitialSlide = true;
        this.callbacks.onSlide?.(data.slide, ts);
      }
      if (data.status) {
        this.acceptIncomingStatus(
          { ...data.status, senderId: data.senderId || data.status.senderId, replyTo: data.replyTo },
          true,
          false,
          this.subscribedAtByBroker.get(brokerIndex) || Date.now()
        );
      }
      return;
    }

    if (topic === `${p}/status` && data && typeof data.active === "boolean") {
      if (data.senderId === this.clientId) return;
      const matchesSingle = Boolean(
        data.replyTo && this.recentPingIds.has(data.replyTo)
      );
      const matchesBatch = Boolean(
        Array.isArray(data.replyToIds) &&
          data.replyToIds.some((id: string) => this.recentPingIds.has(id))
      );
      this.acceptIncomingStatus(
        data,
        matchesSingle || matchesBatch,
        isRetained,
        this.subscribedAtByBroker.get(brokerIndex) || 0
      );
      return;
    }

    if (topic === `${p}/presence` && this.isOperatorMode && data?.clientId) {
      const viewerId = typeof data.clientId === "string" ? data.clientId : "";
      if (!viewerId || viewerId === this.clientId) return;
      if (data.alive === false) {
        if (this.activeViewers.delete(viewerId)) {
          this.scheduleViewerCountEmit();
        }
      } else {
        const prev = this.activeViewers.has(viewerId);
        this.activeViewers.set(viewerId, Date.now());
        if (!prev) {
          this.scheduleViewerCountEmit();
        }
      }
      return;
    }

    if (topic === `${p}/ping` && this.isOperatorMode) {
      if (typeof data?.requesterId === "string" && data.requesterId && data.requesterId !== this.clientId) {
        const hadViewer = this.activeViewers.has(data.requesterId);
        this.activeViewers.set(data.requesterId, Date.now());
        if (!hadViewer) {
          this.scheduleViewerCountEmit();
        }
      }
      const pingId = typeof data?.pingId === "string" ? data.pingId : "";
      if (pingId) {
        if (this.seenIncomingPingIds.has(pingId)) return;
        this.seenIncomingPingIds.add(pingId);
        if (this.seenIncomingPingIds.size > 200) {
          const oldest = this.seenIncomingPingIds.values().next().value;
          if (oldest) this.seenIncomingPingIds.delete(oldest);
        }
      }

      if (this.currentStatus) {
        // Coalesce global status acknowledgements so hundreds of concurrent viewers never trigger a broadcast storm
        if (pingId) {
          this.pendingReplyPingIds.add(pingId);
          if (typeof window !== "undefined") {
            if (this.pingBatchTimer === null) {
              this.pingBatchTimer = window.setTimeout(() => {
                this.flushBatchedPingReplies();
              }, 90);
            }
          } else {
            this.flushBatchedPingReplies();
          }
        } else {
          this.publishOperatorStatus({
            active: this.currentStatus.active,
            isLive: this.currentStatus.isLive,
          });
        }

        // Send slide/settings/shift ONLY as unicast to the specific requesting device (never globally to 500 viewers!)
        if (data?.needSync && data?.requesterId) {
          const client = this.clients.get(brokerIndex);
          if (client?.connected) {
            try {
              client.publish(
                `${p}/pong/${data.requesterId}`,
                JSON.stringify({
                  senderId: this.clientId,
                  replyTo: pingId || undefined,
                  ts: Date.now(),
                  status: {
                    active: this.currentStatus.active,
                    isLive: this.currentStatus.isLive,
                    ts: Date.now(),
                  },
                  ...(this.lastPublishedSettings ? { settings: this.lastPublishedSettings } : {}),
                  ...(this.lastPublishedShift ? { shift: this.lastPublishedShift } : {}),
                  ...(this.currentStatus.active && this.lastPublishedSlide
                    ? { slide: this.lastPublishedSlide }
                    : {}),
                }),
                { qos: 0, retain: false }
              );
            } catch {}
          }
        }
      }
      return;
    }

    if (topic === `${p}/media-req` && this.isOperatorMode && data?.url) {
      if (data.requesterId === this.clientId) return;
      const cleanPath = extractMediaPath(data.path || data.url);
      const pathHash = hashString(cleanPath);
      const lastServed = this.seenMediaReqKeys.get(pathHash) || 0;
      // Deduplicate identical media requests across hundreds of concurrent users (8s window)
      if (Date.now() - lastServed < 8000) return;
      this.seenMediaReqKeys.set(pathHash, Date.now());
      await this.serveMediaRequest(data, pathHash, brokerIndex);
      return;
    }

    if (topic.startsWith(`${p}/media-chunk/`)) {
      if (data?.senderId === this.clientId) return;
      await this.handleMediaChunk(data);
      return;
    }

    if (topic === `${p}/webrtc/${this.clientId}`) {
      await this.handleWebRtcSignal(data);
    }
  }

  public publishOperatorStatus(
    status: { active: boolean; isLive: boolean; explicitOffline?: boolean },
    replyTo?: string
  ) {
    const ts = Date.now();
    this.lastStatusTs = ts;
    const nextStateKey = `${status.active}:${status.isLive}:${Boolean(status.explicitOffline)}`;
    const stateChanged = nextStateKey !== this.lastPublishedStateKey;
    this.lastPublishedStateKey = nextStateKey;

    const payload: OperatorStatus = {
      active: status.active,
      isLive: status.isLive,
      ts,
      senderId: this.clientId,
      ...(replyTo ? { replyTo } : {}),
      ...(status.explicitOffline ? { explicitOffline: true } : {}),
    };
    this.currentStatus = payload;
    this.publishAll(`${this.prefix}/status`, JSON.stringify(payload), {
      qos: stateChanged && status.active ? 1 : 0,
      retain: true,
    });
  }

  public pingOperator() {
    this.ensureConnected();
    if (!this.isAnyBrokerConnected()) return;
    const pingId = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.recentPingIds.add(pingId);
    if (this.recentPingIds.size > 15) {
      const oldest = this.recentPingIds.values().next().value;
      if (oldest) this.recentPingIds.delete(oldest);
    }
    this.publishAll(
      `${this.prefix}/ping`,
      JSON.stringify({
        requesterId: this.clientId,
        pingId,
        needSync: !this.hasReceivedInitialSlide,
        ts: Date.now(),
      }),
      { qos: 0 }
    );
  }

  public publishSlide(slide: Slide) {
    const ts = Date.now();
    this.lastSlideTs = ts;
    this.lastPublishedSlide = slide;
    this.publishAll(
      `${this.prefix}/slide`,
      JSON.stringify({ slide, ts, senderId: this.clientId }),
      { qos: 1, retain: true }
    );
  }

  public publishShift(shift: Shift) {
    const ts = Date.now();
    this.lastShiftTs = ts;
    this.lastPublishedShift = shift;
    this.publishAll(
      `${this.prefix}/shift`,
      JSON.stringify({ shift, ts, senderId: this.clientId }),
      { qos: 1, retain: true }
    );
  }

  public publishSettings(settings: SyncedSettings) {
    const ts = Date.now();
    this.lastSettingsTs = ts;
    this.lastPublishedSettings = settings;
    this.publishAll(
      `${this.prefix}/settings`,
      JSON.stringify({ settings, ts, senderId: this.clientId }),
      { qos: 1, retain: true }
    );
  }

  public requestMediaTransfer(url: string) {
    if (!url) return;
    const cleanPath = extractMediaPath(url);
    if (!isLocalOrUploadMedia(cleanPath) && !cleanPath.includes("/backgrounds/")) return;

    if (!this.isAnyBrokerConnected()) {
      this.queuedMediaRequests.add(cleanPath);
      this.ensureConnected();
      return;
    }

    const lastReq = this.requestedMedia.get(cleanPath) || 0;
    if (Date.now() - lastReq < 15000) return;
    if (this.mediaJitterTimers.has(cleanPath)) return;

    const sendNow = () => {
      this.mediaJitterTimers.delete(cleanPath);
      if (this.destroyed || !this.isAnyBrokerConnected()) return;
      this.requestedMedia.set(cleanPath, Date.now());
      const sharedId = `shared_${hashString(cleanPath)}`;
      this.publishAll(
        `${this.prefix}/media-req`,
        JSON.stringify({
          requestId: sharedId,
          url,
          path: cleanPath,
          requesterId: this.clientId,
        }),
        { qos: 0 }
      );
    };

    if (!this.isOperatorMode && typeof window !== "undefined") {
      // Spread simultaneous media requests from hundreds of phones over ~120-900ms
      const jitter = 120 + Math.floor(Math.random() * 780);
      const t = window.setTimeout(sendNow, jitter);
      this.mediaJitterTimers.set(cleanPath, t);
    } else {
      sendNow();
    }
  }

  private async serveMediaRequest(
    req: {
      requestId: string;
      url: string;
      path: string;
      requesterId: string;
    },
    sharedTopicKey: string,
    preferredBrokerIndex = 0
  ) {
    if (!this.isAnyBrokerConnected()) return;
    const cleanPath = extractMediaPath(req.path || req.url);
    let item = await findMediaByUrl(cleanPath);
    if ((!item || !item.file) && cleanPath.startsWith("/backgrounds/") && typeof fetch !== "undefined") {
      try {
        const res = await fetch(cleanPath);
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0) {
            const filename = cleanPath.split("/").pop() || "media";
            const isVidFallback = blob.type.startsWith("video/") || isVideoExtension(filename);
            item = {
              id: cleanPath,
              file: blob,
              name: filename,
              type: blob.type || inferMediaMime(filename, isVidFallback ? "video" : "image"),
              mediaKind: isVidFallback ? "video" : "image",
              timestamp: Date.now(),
            };
          }
        }
      } catch {}
    }
    if (!item || !item.file) return;

    const isVid =
      item.mediaKind === "video" ||
      item.type?.startsWith("video/") ||
      isVideoExtension(item.name || cleanPath);
    const mediaKind: "image" | "video" = isVid ? "video" : "image";
    const resolvedMime =
      item.type && item.type !== "application/octet-stream"
        ? item.type
        : inferMediaMime(item.name || cleanPath, mediaKind);

    const fileSize = item.file.size || 0;
    if (fileSize <= 12 * 1024 * 1024) {
      try {
        const buffer = await item.file.arrayBuffer();
        const b64 = arrayBufferToBase64(buffer);
        const chunkLen = 24000;
        const total = Math.ceil(b64.length / chunkLen);
        // Broadcast ONCE to a shared topic on the active broker so all waiting phones receive it together without 4x socket saturation
        const broadcastId = `shared_${sharedTopicKey}`;
        for (let i = 0; i < total; i++) {
          if (this.destroyed || !this.isAnyBrokerConnected()) break;
          this.publishSingleBroker(
            preferredBrokerIndex,
            `${this.prefix}/media-chunk/${broadcastId}`,
            JSON.stringify({
              requestId: broadcastId,
              path: cleanPath,
              name: item.name,
              mime: resolvedMime,
              mediaKind,
              index: i,
              total,
              chunk: b64.slice(i * chunkLen, (i + 1) * chunkLen),
              senderId: this.clientId,
            }),
            { qos: 0 }
          );
          if (i % 6 === 5) {
            await new Promise((r) => setTimeout(r, 25));
          }
        }
        return;
      } catch {}
    }

    if (
      typeof RTCPeerConnection !== "undefined" &&
      this.peerConnections.size < MAX_CONCURRENT_WEBRTC
    ) {
      const webrtcId = `${req.requestId}_${req.requesterId}`;
      void this.sendBinaryViaWebRTC(webrtcId, req.requesterId, cleanPath, item, mediaKind);
    }
  }

  private async handleMediaChunk(data: any) {
    const { requestId, path, name, mime, mediaKind, index, total, chunk } = data;
    if (!requestId || typeof index !== "number" || typeof total !== "number" || !chunk) {
      return;
    }

    const now = Date.now();
    for (const [k, v] of this.incomingChunks.entries()) {
      if (now - v.updatedAt > 45000) {
        this.incomingChunks.delete(k);
      }
    }

    let entry = this.incomingChunks.get(requestId);
    if (!entry || entry.total !== total || now - entry.updatedAt > 30000) {
      entry = {
        path,
        name: name || path.split("/").pop() || "media",
        mime: mime || inferMediaMime(path || name || "", mediaKind === "video" ? "video" : "image"),
        mediaKind: mediaKind || (isVideoExtension(path || name || "") ? "video" : "image"),
        total,
        chunks: new Map(),
        updatedAt: now,
      };
      this.incomingChunks.set(requestId, entry);
    }

    entry.updatedAt = now;
    entry.chunks.set(index, chunk);
    if (entry.chunks.size === entry.total) {
      this.incomingChunks.delete(requestId);
      const parts: string[] = [];
      for (let i = 0; i < entry.total; i++) {
        parts.push(entry.chunks.get(i) || "");
      }
      const bytes = base64ToUint8Array(parts.join(""));
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: entry.mime });
      const cleanPath = extractMediaPath(entry.path);
      await saveMedia(cleanPath, blob, entry.name, entry.mime, {
        mediaKind: entry.mediaKind,
      });
      this.callbacks.onMediaReceived?.(cleanPath);
    }
  }

  private async sendBinaryViaWebRTC(
    requestId: string,
    targetPeerId: string,
    cleanPath: string,
    item: { file: Blob; name: string; type: string },
    mediaKind: "image" | "video"
  ) {
    try {
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
      });
      this.peerConnections.set(requestId, pc);

      const cleanupPc = () => {
        try {
          pc.close();
        } catch {}
        this.peerConnections.delete(requestId);
      };

      pc.onconnectionstatechange = () => {
        if (
          pc.connectionState === "failed" ||
          pc.connectionState === "closed" ||
          pc.connectionState === "disconnected"
        ) {
          cleanupPc();
        }
      };

      const dc = pc.createDataChannel("media");
      dc.binaryType = "arraybuffer";

      dc.onopen = async () => {
        try {
          dc.send(
            JSON.stringify({
              meta: true,
              path: cleanPath,
              name: item.name,
              mime: item.type || (mediaKind === "video" ? "video/mp4" : "image/jpeg"),
              mediaKind,
              size: item.file.size,
            })
          );
          const buffer = await item.file.arrayBuffer();
          const sliceSize = 32768;
          for (let offset = 0; offset < buffer.byteLength; offset += sliceSize) {
            while (dc.bufferedAmount > 512 * 1024) {
              await new Promise((r) => setTimeout(r, 30));
            }
            if (dc.readyState !== "open") break;
            dc.send(buffer.slice(offset, offset + sliceSize));
          }
          if (dc.readyState === "open") {
            dc.send(JSON.stringify({ done: true }));
          }
          setTimeout(cleanupPc, 1500);
        } catch {
          cleanupPc();
        }
      };

      pc.onicecandidate = (ev) => {
        if (ev.candidate && this.isAnyBrokerConnected()) {
          this.publishAll(
            `${this.prefix}/webrtc/${targetPeerId}`,
            JSON.stringify({
              type: "ice",
              requestId,
              fromId: this.clientId,
              candidate: ev.candidate,
            })
          );
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.publishAll(
        `${this.prefix}/webrtc/${targetPeerId}`,
        JSON.stringify({
          type: "offer",
          requestId,
          fromId: this.clientId,
          sdp: offer,
        })
      );
    } catch {}
  }

  private async handleWebRtcSignal(data: any) {
    if (typeof RTCPeerConnection === "undefined") return;
    const { type, requestId, fromId, sdp, candidate } = data;
    if (!requestId) return;

    try {
      if (type === "offer" && sdp) {
        const pc = new RTCPeerConnection({
          iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        });
        this.peerConnections.set(requestId, pc);

        pc.ondatachannel = (ev) => {
          const dc = ev.channel;
          dc.binaryType = "arraybuffer";
          let meta: { path: string; name: string; mime: string; mediaKind?: "image" | "video" } | null = null;
          const buffers: ArrayBuffer[] = [];

          dc.onmessage = async (msg) => {
            if (typeof msg.data === "string") {
              try {
                const parsed = JSON.parse(msg.data);
                if (parsed.meta) {
                  meta = parsed;
                } else if (parsed.done && meta) {
                  const blob = new Blob(buffers, { type: meta.mime || "application/octet-stream" });
                  const cleanPath = extractMediaPath(meta.path);
                  await saveMedia(cleanPath, blob, meta.name, meta.mime || "application/octet-stream", {
                    mediaKind: meta.mediaKind || "video",
                  });
                  this.callbacks.onMediaReceived?.(cleanPath);
                  try {
                    pc.close();
                  } catch {}
                  this.peerConnections.delete(requestId);
                }
              } catch {}
            } else if (msg.data instanceof ArrayBuffer) {
              buffers.push(msg.data);
            }
          };
        };

        pc.onicecandidate = (ev) => {
          if (ev.candidate && this.isAnyBrokerConnected()) {
            this.publishAll(
              `${this.prefix}/webrtc/${fromId}`,
              JSON.stringify({
                type: "ice",
                requestId,
                fromId: this.clientId,
                candidate: ev.candidate,
              })
            );
          }
        };

        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.publishAll(
          `${this.prefix}/webrtc/${fromId}`,
          JSON.stringify({
            type: "answer",
            requestId,
            fromId: this.clientId,
            sdp: answer,
          })
        );
      } else if (type === "answer" && sdp) {
        const pc = this.peerConnections.get(requestId);
        if (pc) {
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        }
      } else if (type === "ice" && candidate) {
        const pc = this.peerConnections.get(requestId);
        if (pc) {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        }
      }
    } catch {}
  }

  public destroy() {
    if (this.isOperatorMode && this.isAnyBrokerConnected()) {
      this.publishAll(
        `${this.prefix}/status`,
        JSON.stringify({
          active: false,
          isLive: false,
          ts: Date.now(),
          senderId: this.clientId,
        }),
        { qos: 0, retain: true }
      );
    } else if (!this.isOperatorMode && this.isAnyBrokerConnected()) {
      this.publishViewerPresence(false, true);
    }
    this.destroyed = true;
    this.clearPendingOffline();
    if (typeof window !== "undefined") {
      if (this.pingBatchTimer !== null) {
        window.clearTimeout(this.pingBatchTimer);
        this.pingBatchTimer = null;
      }
      if (this.viewerPruneInterval !== null) {
        window.clearInterval(this.viewerPruneInterval);
        this.viewerPruneInterval = null;
      }
      if (this.presenceInterval !== null) {
        window.clearInterval(this.presenceInterval);
        this.presenceInterval = null;
      }
      if (this.presenceJitterTimer !== null) {
        window.clearTimeout(this.presenceJitterTimer);
        this.presenceJitterTimer = null;
      }
      if (this.viewerCountTimer !== null) {
        window.clearTimeout(this.viewerCountTimer);
        this.viewerCountTimer = null;
      }
      this.backupTimers.forEach((t) => window.clearTimeout(t));
      this.brokerRetryTimers.forEach((t) => window.clearTimeout(t));
      this.mediaJitterTimers.forEach((t) => window.clearTimeout(t));
      if (this.onlineListener) {
        window.removeEventListener("online", this.onlineListener);
        this.onlineListener = null;
      }
      if (this.pageHideListener) {
        window.removeEventListener("pagehide", this.pageHideListener);
        this.pageHideListener = null;
      }
    }
    this.backupTimers = [];
    this.brokerRetryTimers.clear();
    this.brokerFailures.clear();
    this.mediaJitterTimers.clear();
    this.activeViewers.clear();
    for (const pc of this.peerConnections.values()) {
      try {
        pc.close();
      } catch {}
    }
    this.peerConnections.clear();
    for (const c of this.clients.values()) {
      try {
        c.end(false);
      } catch {}
    }
    this.clients.clear();
    this.subscribedAtByBroker.clear();
    this.emitConnectionChange();
  }
}
