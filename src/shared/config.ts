// The shape of <repo>/vibeboard.config.json, committed in each project.
// Template strings use ${name} placeholders, resolved per run:
//   ${port}            the port allocated to this service / bundler
//   ${services.<n>.url} ${services.<n>.port}
//   ${bundler.port} ${bundler.url}
//   ${udid} ${deviceName} ${checkout} ${shotsDir} ${runDir} ${flows} ${appId}
//   (Android: ${udid} is the emulator's adb serial, ${deviceName} its AVD name)
import type { LocalEnvConfig } from "./localenv.ts";
import type { Platform } from "./types.ts";

export interface PortSpec {
  /** Fixed port, or a range the per-machine allocator picks from. */
  fixed?: number;
  range?: [number, number];
}

export interface ReadyCheck {
  url: string;
  /** Accept these HTTP statuses (default any 2xx/3xx, and 401: up, behind a sign-in). */
  status?: number[];
  /** Body must contain this text. */
  contains?: string;
  timeoutSec?: number;
}

export interface ServiceConfig {
  /** Working directory relative to the checkout. */
  cwd?: string;
  /** Shell command; ${port} is the allocated port. */
  start: string;
  port: PortSpec;
  ready?: ReadyCheck;
  env?: Record<string, string>;
  /** Env file relative to the main checkout (worktrees read the main checkout's file). */
  envFile?: string;
  /** worktree: one per checkout (default) · shared: one for the machine (from the main checkout). */
  scope?: "worktree" | "shared";
}

export interface BundlerConfig {
  kind: "metro";
  cwd?: string;
  start: string;
  port: PortSpec;
  ready?: ReadyCheck;
  env?: Record<string, string>;
  /** Restart with --clear when env changes. */
  clearOnEnvChange?: boolean;
}

export interface DeviceSetupStep {
  id: string;
  /** Skip when this command's stdout (trimmed) equals `stdout`. */
  skipIf?: { run: string; stdout: string };
  /** Shell command(s) to run, or a Maestro flow file relative to flowsDir. */
  run?: string;
  flow?: string;
}

/** One app of the project = one section of the board. */
export interface AppConfig {
  title: string;
  platform: Platform;
  runner: "maestro" | "playwright" | "custom";
  /** Directory of flows, relative to the repo root. */
  flowsDir: string;
  /** Set by the project flow store (not in vibeboard.config.json): the absolute folder the flows are read from. */
  flowStore?: string;
  include?: string[];
  exclude?: string[];
  /**
   * Inputs: repo-relative globs whose content determines this app's UI (source dirs,
   * package.json, lockfile, configs). A change marks its screens stale.
   */
  inputs: string[];
  /** Env files (relative to the main checkout) hashed into the inputs key and copied into worktrees. */
  envFiles?: string[];
  /** expo-dev-client: scheme://expo-development-client/?url=… · expo-go: exp://… · bare: one Metro on 8081 serialized. */
  appKind?: "expo-dev-client" | "expo-go" | "bare" | "web";
  /** URL scheme of the dev client (from app.json). */
  scheme?: string;
  /** Mobile: the app id (iOS bundle id, Android package name). */
  appId?: string;
  /** Mobile tables. */
  tables?: {
    count: number;
    /** iOS: e.g. com.apple.CoreSimulator.SimDeviceType.iPhone-17 · Android: an avdmanager device profile, e.g. pixel_9 (default: the newest Pixel). */
    deviceType?: string;
    /**
     * iOS: e.g. com.apple.CoreSimulator.SimRuntime.iOS-26-5 · Android: a system image, e.g.
     * system-images;android-35;google_apis;arm64-v8a (default: the newest installed one this machine runs natively).
     */
    runtime?: string;
    namePrefix?: string;
  };
  /** How to get the dev build onto a simulator or emulator. */
  build?: {
    /**
     * A built app relative to the repo (iOS: a .app; Android: an .apk, or a folder of a base APK and its splits), or
     * copy it from a device that has the app installed (a simulator's name or udid; a running emulator's AVD name or adb serial).
     */
    app?: { path?: string; fromSimulator?: string };
    command?: string;
    /** Command whose stdout changes when a rebuild/reinstall is needed. */
    fingerprint?: string;
  };
  bundler?: BundlerConfig;
  /** Deep link that points the dev client at the bundler; default from appKind + scheme. ${bundler.urlEncoded} is available. */
  openUrl?: string;
  /** Env passed to every flow (Maestro -e, Playwright process env). */
  env?: Record<string, string>;
  deviceSetup?: DeviceSetupStep[];
  maestro?: { javaHome?: string; bin?: string; config?: string };
  playwright?: {
    config?: string;
    projects?: string[];
    /** The service whose URL becomes baseURL (default: the first service). */
    service?: string;
  };
  /**
   * Playwright apps: the screen sizes each flow is captured at, primary first ("desktop", "tablet", "mobile"
   * from src/shared/devices.ts, or a custom one). Each flow runs once per device, in the repo's first Playwright
   * project. Without it the app has one device and the repo's own browser settings, as before devices existed.
   * The primary device keeps the screens' history from before devices: put it first and keep it there.
   */
  devices?: (string | CustomDevice)[];
  /** How this app's screens are captured; merged over the project's `capture` (hide lists add up). */
  capture?: CaptureConfig;
  /**
   * runner: custom. Gets ${udid} ${metroUrl} ${baseUrl} ${shotsDir} ${runDir} ${flows}; must not take its
   * own device lease; reports {screen, file, flow, step}[] as JSON in $VIBEBOARD_OUT, or writes <screen>.png
   * into ${shotsDir}; exits non-zero on failure.
   */
  command?: string;
}

/** A device of `apps.<id>.devices` beyond the presets. No userAgent: the repo's Playwright config sets its own. */
export interface CustomDevice {
  /** Lower-case letters, digits and "-": the device's name on the board and in `capture --device`. */
  id: string;
  viewport: { width: number; height: number };
  /** Default 1. */
  deviceScaleFactor?: number;
  /** Default false (Chromium only: dropped for a Firefox project). */
  isMobile?: boolean;
  /** Default false. */
  hasTouch?: boolean;
}

/** Capture settings (Playwright): they reach the shot runtime as VIBEBOARD_CAPTURE and are part of each shot's capture key. */
export interface CaptureConfig {
  /** CSS selectors of elements no screen should show (dev overlays are hidden already). */
  hide?: string[];
  /** A full-page shot is cut after this many screen heights (default 10). */
  maxScreens?: number;
}

export interface FixtureHook {
  run: string;
  timeoutSec?: number;
}

/**
 * A role flows sign in as (vibeboard.config.json `accounts.<id>`). Only the description lives here:
 * the email and password are entered on the board and kept in vibeboard's own data folder. Every flow
 * gets them as <ID>_EMAIL and <ID>_PASSWORD (id upper-cased, "-" as "_").
 */
export interface AccountRole {
  title?: string;
  /** Who this is and what they can reach, for people and for the agents writing flows. */
  description?: string;
  /** The apps it signs in to (default: all). */
  apps?: string[];
}

export interface VibeBoardConfig {
  version: 1;
  name?: string;
  baseBranch?: string;
  services?: Record<string, ServiceConfig>;
  /** App id (section) -> app. */
  apps: Record<string, AppConfig>;
  /** Make task worktrees runnable: run before the first capture from a worktree. */
  worktree?: {
    /** e.g. "pnpm install --frozen-lockfile" */
    install?: string;
    /** Files copied from the main checkout (gitignored env files and the like). */
    copyFiles?: string[];
    /**
     * Warm checkouts: how many vibeboard-owned checkouts task and page runs capture in (their tree synced in,
     * node_modules, build caches and dev servers kept between runs). Default 1 when `install` is set;
     * false runs in the task's own worktree (installs there).
     */
    warm?: number | false;
    /**
     * Stations: how many of those checkouts threads may work in (1 to 6; default: the machine's setting). A thread
     * works in a station instead of in a fresh worktree; false gives every thread its own worktree again.
     */
    stations?: number | false;
    /** Node major the install needs, e.g. "22" when the project's engines say so. Picks a native nvm install of it. */
    node?: string;
  };
  fixtures?: { setup?: FixtureHook; verify?: FixtureHook; cleanup?: FixtureHook };
  /** Role id -> the sign-in account flows use for it (see AccountRole). */
  accounts?: Record<string, AccountRole>;
  screens?: {
    /** Screenshot name -> screen id. Default: the name is the id. */
    map?: Record<string, string>;
    /** Screen id -> human title. Default: the id title-cased. */
    titles?: Record<string, string>;
    /** Screen id -> app route, when known. */
    routes?: Record<string, string>;
    /**
     * Screen id -> regions (percent rects) ignored by the visual diff: clocks, avatars, stamps. They apply to the app's
     * primary device; `<screen id>@<device>` masks a screen on another device.
     */
    masks?: Record<string, { x: number; y: number; w: number; h: number }[]>;
  };
  /** How every app's screens are captured (an app's own `capture` adds to it). */
  capture?: CaptureConfig;
  /** Visual diff: pixelmatch threshold (0..1) and the % of changed pixels that makes a new version. */
  diff?: { threshold?: number; minChangedPercent?: number };
  run?: { timeoutMin?: number; retries?: number };
  /** Env var names (globs) whose values are scrubbed from stored logs and artifacts. */
  redact?: string[];
  /** Extra instructions appended to every prompt for this project (e.g. how to typecheck). */
  agent?: { instructions?: string; typecheck?: string };
  /**
   * The app's design system, when detection guesses wrong (docs/plans/design-system-and-menus.md): globs of the token
   * files (CSS custom properties, JSON tokens, theme and Tailwind configs) and of the shared component files, and the
   * Storybook config folder (false: none). Each key given replaces that part of the detection.
   */
  designSystem?: DesignSystemConfig;
  /** The backing services run locally with Docker (src/localenv); captures use them while enabled. */
  localEnv?: LocalEnvConfig;
}

export interface DesignSystemConfig {
  tokens?: string[];
  components?: string[];
  storybook?: string | false;
}

export const CONFIG_FILE = "vibeboard.config.json";

/** Role ids of `accounts`: lower-case letters, digits and "-", starting with a letter. */
export const ACCOUNT_ID = /^[a-z][a-z0-9-]{0,39}$/;
