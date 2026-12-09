// Settings: a section nav and one section at a time. Every change saves at once (optimistic)
// with a "Saved" indicator in the top bar.
import { useCallback, useState } from "react";
import { navigate, paths, SETTINGS_SECTIONS } from "../router";
import { Page } from "../shell/Page";
import { useSettings } from "../state";
import { ConfirmDialog, ErrorState, Icon, cx, type IconName } from "../ui";
import { PromptsSection } from "./settings/Prompts";
import { SharingSection } from "./settings/Sharing";
import { AboutSection, AppearanceSection, GitSection, McpSection, ModelsSection, NotificationsSection, OverviewSection, RunsSection, TablesSection } from "./settings/Sections";
import { SavedIndicator } from "./settings/shared";
import "./pages.css";

const ICON: Record<string, IconName> = {
  overview: "home",
  tables: "table",
  prompts: "file",
  runs: "play",
  models: "sparkle",
  sharing: "share",
  git: "git-branch",
  notifications: "bell",
  mcp: "plug",
  appearance: "sun-moon",
  about: "info",
};

const SECTIONS: { id: string; label: string; description: string }[] = [
  ...SETTINGS_SECTIONS,
  { id: "appearance", label: "Appearance", description: "Light, dark or follow the system" },
  { id: "about", label: "About", description: "Version and credits" },
];

export function SettingsPage(props: { section?: string }) {
  const section = SECTIONS.find((s) => s.id === props.section) ?? SECTIONS[0];
  const settings = useSettings();
  const [dirty, setDirty] = useState(false);
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  const onDirtyChange = useCallback((d: boolean) => setDirty(d), []);

  const go = (id: string) => {
    if (id === section.id) return;
    const to = paths.settings(id);
    if (dirty) setLeaveTo(to);
    else navigate(to);
  };

  return (
    <Page title={`Settings · ${section.label}`} docTitle={`${section.label} · Settings`} width="wide" actions={<SavedIndicator />} bodyClassName="set-page">
      <div className="set-layout">
        <nav className="set-nav" aria-label="Settings sections">
          <h2 className="set-nav__title">Settings</h2>
          <ul>
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a
                  href={paths.settings(s.id)}
                  className={cx("set-nav__item", s.id === section.id && "is-active")}
                  aria-current={s.id === section.id ? "page" : undefined}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    go(s.id);
                  }}
                >
                  <Icon name={ICON[s.id] ?? "settings"} size={15} />
                  <span>{s.label}</span>
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="set-main">
          <header className="set-head">
            <h2 className="set-head__title">{section.label}</h2>
            <p className="set-head__desc">{section.description}.</p>
          </header>
          {settings.status === "error" && !settings.data ? (
            <ErrorState title="Couldn't load settings" error={settings.error} onRetry={settings.reload} />
          ) : (
            <Section id={section.id} onDirtyChange={onDirtyChange} />
          )}
        </div>
      </div>
      <ConfirmDialog
        open={!!leaveTo}
        onClose={() => setLeaveTo(null)}
        danger
        title="Leave with unsaved changes?"
        confirmLabel="Discard and leave"
        onConfirm={() => {
          const to = leaveTo;
          setLeaveTo(null);
          setDirty(false);
          if (to) navigate(to);
        }}
      >
        Your edits to the prompt template are not saved.
      </ConfirmDialog>
    </Page>
  );
}

function Section({ id, onDirtyChange }: { id: string; onDirtyChange: (d: boolean) => void }) {
  switch (id) {
    case "tables":
      return <TablesSection />;
    case "prompts":
      return <PromptsSection onDirtyChange={onDirtyChange} />;
    case "runs":
      return <RunsSection />;
    case "models":
      return <ModelsSection />;
    case "sharing":
      return <SharingSection />;
    case "git":
      return <GitSection />;
    case "notifications":
      return <NotificationsSection />;
    case "mcp":
      return <McpSection />;
    case "appearance":
      return <AppearanceSection />;
    case "about":
      return <AboutSection />;
    default:
      return <OverviewSection />;
  }
}
