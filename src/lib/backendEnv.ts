/**
 * Runtime environment helper to detect whether a Node/Express backend (`server.ts`)
 * is available, avoiding redundant 404 requests on static deployments (Vercel, GitHub Pages, etc.).
 */

let backend404Detected = false;

export function markBackendUnavailable(): void {
  backend404Detected = true;
}

export function resetBackendAvailability(): void {
  backend404Detected = false;
}

export function hasNodeBackend(customServerUrl?: string): boolean {
  if (customServerUrl && customServerUrl.trim()) {
    return true;
  }

  if (typeof window === "undefined") {
    return false;
  }

  try {
    const storedUrl =
      localStorage.getItem("cp_socket_server_url") ||
      ((import.meta as any).env?.VITE_SOCKET_URL as string | undefined);
    if (storedUrl && storedUrl.trim()) {
      return true;
    }
  } catch {}

  if (backend404Detected) {
    return false;
  }

  const host = window.location.hostname.toLowerCase();
  if (
    host.endsWith(".vercel.app") ||
    host.endsWith(".github.io") ||
    host.endsWith(".netlify.app") ||
    host.endsWith(".pages.dev")
  ) {
    return false;
  }

  return true;
}
