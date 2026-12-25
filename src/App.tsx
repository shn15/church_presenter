/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Component, useEffect, type ErrorInfo, type ReactElement, type ReactNode } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import OperatorDashboard from "./components/Operator/Dashboard";
import ProjectorDisplay from "./components/Projector/Display";
import Gateway from "./components/Gateway";
import { applyUiTheme, getUiTheme, UI_THEME_STORAGE_KEY } from "./lib/themeManager";
import { FirebaseAuthProvider } from "./contexts/FirebaseAuthContext";

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; message: string }
> {
  declare props: { children: ReactNode };
  state = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || "Terjadi kesalahan aplikasi." };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("App ErrorBoundary:", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#000000] text-slate-200 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-[#09090b] border border-[#27272a] rounded-2xl p-6 text-center space-y-4">
            <h1 className="text-lg font-black text-[#f5cc00] uppercase tracking-wider">
              Terjadi Gangguan
            </h1>
            <p className="text-xs text-slate-400 break-words">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-5 py-2.5 bg-[#f5cc00] text-[#000000] rounded-lg text-xs font-black uppercase tracking-widest hover:bg-[#e0bb00] transition-colors cursor-pointer"
            >
              Muat Ulang Aplikasi
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function RequireOperatorSession({ children }: { children: ReactElement }) {
  let hasSession = false;
  try {
    hasSession = Boolean(sessionStorage.getItem("cp_operator_session"));
  } catch {
    hasSession = false;
  }

  if (!hasSession) {
    return <Navigate to="/" replace />;
  }
  return children;
}

export default function App() {
  useEffect(() => {
    applyUiTheme(getUiTheme());
    const onStorage = (e: StorageEvent) => {
      if (e.key === UI_THEME_STORAGE_KEY) {
        applyUiTheme(getUiTheme());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  return (
    <AppErrorBoundary>
      <FirebaseAuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<Gateway />} />
            <Route path="/projector" element={<ProjectorDisplay />} />
            <Route
              path="/operator"
              element={
                <RequireOperatorSession>
                  <OperatorDashboard />
                </RequireOperatorSession>
              }
            />
          </Routes>
        </BrowserRouter>
      </FirebaseAuthProvider>
    </AppErrorBoundary>
  );
}
