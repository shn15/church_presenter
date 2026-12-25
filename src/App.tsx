/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, type ReactElement } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import OperatorDashboard from "./components/Operator/Dashboard";
import ProjectorDisplay from "./components/Projector/Display";
import Gateway from "./components/Gateway";
import { applyUiTheme, getUiTheme, UI_THEME_STORAGE_KEY } from "./lib/themeManager";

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
  );
}

