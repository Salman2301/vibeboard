// The device toggles in the board's top bar (and the phone overlay): Desktop / Tablet / Mobile, any
// combination, kept in ?devices= so a shared link opens the same view. Cards show the checked devices side
// by side; the last checked one can't be unchecked. Nothing when no app captures more than one device.
// In the default view a device some app has but does not show (its primary is another) is half-checked:
// clicking it checks it on every app.
import type { AppInfo } from "../../../src/shared/types";
import { setQuery } from "../router";
import { Icon, cx, type IconName } from "../ui";
import { boardDevices, defaultDevices, deviceLabel, formatDevices, partlyShown, toggleDevice } from "./devices";

const ICON: Record<string, IconName> = { desktop: "monitor", tablet: "tablet", mobile: "phone" };

export function DeviceFilter({ apps, value }: { apps: AppInfo[]; value: string[] | null }) {
  const all = boardDevices(apps);
  if (all.length < 2) return null;
  const checked = value ?? defaultDevices(apps);
  const partly = partlyShown(apps, value);
  return (
    <div className="role-filter device-filter" role="group" aria-label="Devices the cards show">
      {all.map((id) => {
        const on = checked.includes(id);
        const half = partly.includes(id);
        const last = on && checked.length === 1;
        return (
          <button
            key={id}
            type="button"
            className={cx("role-filter__chip", on && "is-on", half && "is-partial")}
            aria-pressed={half ? "mixed" : on}
            disabled={last}
            onClick={() => setQuery({ devices: formatDevices(half ? checked : toggleDevice(checked, id), apps) })}
            title={last ? `${deviceLabel(id)}: the cards show at least one device` : half ? `Show the ${deviceLabel(id).toLowerCase()} shots on every app` : on ? `Hide the ${deviceLabel(id).toLowerCase()} shots` : `Show the ${deviceLabel(id).toLowerCase()} shots beside the others`}
          >
            <Icon name={ICON[id] ?? "square"} size={12} />
            {deviceLabel(id)}
          </button>
        );
      })}
    </div>
  );
}
