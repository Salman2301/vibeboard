// The board's View popover (top bar): the sections (jump to one, hide or show it), the role filter and the device
// filter in one place. The trigger counts what narrows the board now: a role, devices other than the default, and
// hidden sections.
import type { AppInfo, Platform } from "../../../src/shared/types";
import { PLATFORM_ICON, type HiddenApps } from "../shell/navSections";
import { Button, Count, Icon, IconButton, Popover, cx } from "../ui";
import { toggleSection, useBoardUi } from "./boardStore";
import { DeviceFilter } from "./DeviceFilter";
import { boardDevices, isPrimaryOnly } from "./devices";
import { RoleFilter, type RoleBand } from "./roles";

export interface ViewMenuProps {
  sections: { id: string; title: string; platform: Platform }[];
  onJump: (id: string) => void;
  /** Apps the page hides (explore pages): shown with a Show button for the owner. */
  hiddenApps: HiddenApps | null;
  /** Role bands to filter by (null or one band: no role filter). */
  bands: RoleBand[] | null;
  role: string | null;
  apps: AppInfo[];
  devices: string[] | null;
}

export function ViewMenu({ sections, onJump, hiddenApps, bands, role, apps, devices }: ViewMenuProps) {
  const inView = useBoardUi((s) => s.sectionInView);
  const hidden = useBoardUi((s) => s.hidden);
  const roles = bands && bands.length > 1 ? bands : null;
  const multiDevice = boardDevices(apps).length > 1;
  const hiddenCount = sections.filter((s) => hidden[s.id]).length;
  const active = (role ? 1 : 0) + (devices && !isPrimaryOnly(apps, devices) ? 1 : 0) + hiddenCount;
  if (sections.length < 2 && !roles && !multiDevice && !hiddenApps) return null;
  return (
    <Popover
      placement="bottom-start"
      width={300}
      title="View"
      trigger={(p) => (
        <Button {...p} size="sm" variant="ghost" iconRight="chevron-down" className="view-menu__btn" aria-label={active ? `View: ${active} active` : "View"}>
          View
          {active > 0 && <Count n={active} tone="accent" />}
        </Button>
      )}
    >
      {(close) => (
        <div className="view-menu">
          {sections.length > 1 && (
            <section className="view-menu__group" aria-label="Sections">
              <h4 className="view-menu__head">Sections</h4>
              <ul className="view-menu__list">
                {sections.map((s) => (
                  <li key={s.id} className={cx("view-menu__row", hidden[s.id] && "is-hidden", inView === s.id && "is-current")}>
                    <button
                      type="button"
                      className="view-menu__jump"
                      onClick={() => {
                        close();
                        onJump(s.id);
                      }}
                      title={hidden[s.id] ? `${s.title} is hidden: show it` : `Jump to ${s.title}`}
                    >
                      <Icon name={PLATFORM_ICON[s.platform] ?? "monitor"} size={13} />
                      <span className="view-menu__name">{s.title}</span>
                    </button>
                    <IconButton icon={hidden[s.id] ? "eye-off" : "eye"} label={hidden[s.id] ? `Show ${s.title}` : `Hide ${s.title}`} size="sm" pressed={!!hidden[s.id]} onClick={() => toggleSection(s.id)} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {hiddenApps && (
            <section className="view-menu__group" aria-label={`Hidden on ${hiddenApps.page}`}>
              <h4 className="view-menu__head">Hidden on {hiddenApps.page}</h4>
              <ul className="view-menu__list">
                {hiddenApps.apps.map((a) => (
                  <li key={a.id} className="view-menu__row is-hidden">
                    <span className="view-menu__name">{a.title}</span>
                    {hiddenApps.onShow && (
                      <Button size="sm" variant="ghost" onClick={() => hiddenApps.onShow?.([a.id])}>
                        Show
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {roles && (
            <section className="view-menu__group" aria-label="Roles">
              <h4 className="view-menu__head">Role</h4>
              <RoleFilter bands={roles} value={role} />
            </section>
          )}
          {multiDevice && (
            <section className="view-menu__group" aria-label="Devices">
              <h4 className="view-menu__head">Devices</h4>
              <DeviceFilter apps={apps} value={devices} />
            </section>
          )}
        </div>
      )}
    </Popover>
  );
}
