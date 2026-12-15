"use client";

import Image from "next/image";
import type { ReactNode } from "react";

export type GloriaAppView = "overview" | "calls" | "crm" | "calendar" | "settings" | "compliance" | "tickets";

type Props = {
  activeView: GloriaAppView;
  title: string;
  note?: string;
  loading?: boolean;
  user?: { username: string; role: "master" | "user" };
  headerMeta?: ReactNode;
  onNavigate: (view: GloriaAppView) => void;
  children: ReactNode;
};

const navigationGroups: Array<{
  label: string;
  items: Array<{ view: GloriaAppView; label: string; icon: string }>;
}> = [
  {
    label: "Arbeitsplatz",
    items: [{ view: "overview", label: "Übersicht", icon: "▦" }],
  },
  {
    label: "Vertrieb",
    items: [
      { view: "crm", label: "CRM", icon: "◫" },
      { view: "calendar", label: "Kalender", icon: "▤" },
    ],
  },
  {
    label: "Telefonie",
    items: [{ view: "calls", label: "Anrufe", icon: "☎" }],
  },
  {
    label: "Verwaltung",
    items: [
      { view: "settings", label: "Einstellungen", icon: "⚙" },
      { view: "compliance", label: "Compliance & Ablauf", icon: "§" },
      { view: "tickets", label: "Tickets", icon: "✉" },
    ],
  },
];

export default function GloriaAppShell({
  activeView,
  title,
  note,
  loading = false,
  user,
  headerMeta,
  onNavigate,
  children,
}: Props) {
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <Image src="/Gloria.png" alt="Gloria" width={38} height={38} className="brand-logo" priority />
          <div>
            <div className="brand-title">Gloria</div>
            <div className="brand-sub">Agentur Duic</div>
          </div>
        </div>
        <nav className="sidebar-nav" aria-label="Hauptnavigation">
          {navigationGroups.map((group) => ({
            ...group,
            items: group.items.filter((item) => item.view !== "tickets" || user?.role === "master"),
          })).map((group) => (
            <div className="sidebar-nav-group" key={group.label}>
              <span className="sidebar-nav-label">{group.label}</span>
              {group.items.map((item) => (
                <button
                  type="button"
                  key={item.view}
                  className={`nav-item ${activeView === item.view ? "active" : ""}`}
                  aria-current={activeView === item.view ? "page" : undefined}
                  onClick={() => onNavigate(item.view)}
                >
                  <span className="nav-icon" aria-hidden="true">{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <a className="nav-item ghost" href="/logout">
            <span className="nav-icon" aria-hidden="true">↩</span>
            <span>Abmelden</span>
          </a>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-heading">
            <div className="topbar-eyebrow">Agentur Duic Sprockhövel</div>
            <h1 className="topbar-title">{title}</h1>
            {loading || note ? <p className="topbar-note">{loading ? "Lade Daten ..." : note}</p> : null}
          </div>
          <div className="topbar-meta">
            {headerMeta}
            {user ? (
              <span className="user-chip">
                <span className="user-avatar">{(user.username || "?").slice(0, 1).toUpperCase()}</span>
                <span>
                  <strong>{user.username}</strong>
                  <small>{user.role === "master" ? "Master" : "Nutzer"}</small>
                </span>
              </span>
            ) : null}
          </div>
        </header>
        <div className="view-content">{children}</div>
      </main>
    </div>
  );
}
