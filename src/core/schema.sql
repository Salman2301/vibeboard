-- vibeboard database, ~/.vibeboard/vibeboard.db (SQLite, WAL). The daemon is the only writer.
-- Owners: [platform] [board] [comments] [runner] [tasks] [pages] — each module only writes its tables.
-- JSON columns hold the matching shapes from src/shared/types.ts.
-- Timestamps are ISO-8601 text. Booleans are 0/1.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- [platform] machine-wide settings (one row, key 'settings', JSON Settings) and prompt overrides
CREATE TABLE IF NOT EXISTS kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- [board] projects
CREATE TABLE IF NOT EXISTS projects (
  id             TEXT PRIMARY KEY,
  slug           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  root           TEXT NOT NULL UNIQUE,
  t3_project_id  TEXT,
  icon           TEXT,
  icon_checked   INTEGER NOT NULL DEFAULT 0,   -- the logo finder has run (or the owner set the icon)
  color          TEXT NOT NULL,
  base_branch    TEXT NOT NULL DEFAULT 'main',
  config_error   TEXT,
  comment_seq    INTEGER NOT NULL DEFAULT 0,   -- next comment number - 1
  task_seq       INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  archived_at    TEXT
);

-- [board] flows (lanes)
CREATE TABLE IF NOT EXISTS flows (
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id           TEXT NOT NULL,                  -- repo-relative path
  app          TEXT NOT NULL,
  path         TEXT NOT NULL,
  name         TEXT NOT NULL,
  watch        TEXT NOT NULL DEFAULT '[]',     -- string[]
  proposed_by  TEXT,                           -- task id while proposed
  ord          INTEGER NOT NULL DEFAULT 0,
  quarantined  INTEGER NOT NULL DEFAULT 0,
  health       TEXT NOT NULL DEFAULT '{}',     -- FlowHealth
  screen_ids   TEXT NOT NULL DEFAULT '[]',     -- string[]
  roles        TEXT NOT NULL DEFAULT '[]',     -- string[]: sign-in roles the flow reads; empty = public
  target_screen TEXT,                          -- the screen of its last screenshot (the screen it is for)
  duplicate_of TEXT,                           -- another flow targets the same screen and was registered first
  steps        TEXT NOT NULL DEFAULT '[]',     -- FlowStep[] read from the file
  deps         TEXT NOT NULL DEFAULT '[]',     -- string[]: repo-relative subflows and helpers it runs
  variant_roles TEXT NOT NULL DEFAULT '[]',    -- string[]: roles from a `vibeboard-roles:` header comment
  added_at     TEXT NOT NULL,
  removed_at   TEXT,
  PRIMARY KEY (project_id, id)
);

-- [board] screens
CREATE TABLE IF NOT EXISTS screens (
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id            TEXT NOT NULL,
  title         TEXT NOT NULL,
  app           TEXT NOT NULL,
  aliases       TEXT NOT NULL DEFAULT '[]',    -- string[]
  flow_id       TEXT NOT NULL,
  ord           INTEGER NOT NULL DEFAULT 0,
  route         TEXT,
  roles         TEXT,                          -- string[] the owner ticked for role variants; NULL = follow the flow
  primary_role  TEXT,                          -- the role shown and opened; NULL = the flow's own role
  pos_x         REAL,
  pos_y         REAL,
  version_seq   INTEGER NOT NULL DEFAULT 0,    -- last version number given (the primary device)
  device_seqs   TEXT NOT NULL DEFAULT '{}',    -- Record<device, last version number given>: the other devices
  first_seen_at TEXT NOT NULL,
  removed_at    TEXT,
  PRIMARY KEY (project_id, id)
);

-- [board] arrows between screens
CREATE TABLE IF NOT EXISTS edges (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_screen TEXT NOT NULL,
  to_screen   TEXT NOT NULL,
  label       TEXT,
  flow_id     TEXT NOT NULL,
  cross_lane  INTEGER NOT NULL DEFAULT 0,
  UNIQUE (project_id, from_screen, to_screen, flow_id)
);

-- [board] screenshots (versions)
CREATE TABLE IF NOT EXISTS shots (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  screen_id       TEXT NOT NULL,
  app             TEXT NOT NULL,
  version         INTEGER,                    -- null for try shots and tainted shots
  run_id          TEXT NOT NULL,
  image_hash      TEXT NOT NULL,
  width           INTEGER NOT NULL,
  height          INTEGER NOT NULL,
  kind            TEXT NOT NULL,              -- baseline | iteration
  state           TEXT NOT NULL,              -- current | candidate | applied | discarded | superseded
  checkout        TEXT NOT NULL,
  head            TEXT,
  branch          TEXT,
  tree            TEXT NOT NULL,
  dirty           INTEGER NOT NULL,
  inputs_key      TEXT,
  committed_as    TEXT,
  tainted         INTEGER NOT NULL DEFAULT 0,
  flaky           INTEGER NOT NULL DEFAULT 0,
  task_id         TEXT,
  iteration       INTEGER,
  label           TEXT,
  diff_from_prev  REAL,
  unexpected      INTEGER NOT NULL DEFAULT 0,
  intended        INTEGER,                    -- null | 0 | 1
  created_at      TEXT NOT NULL,
  confirmed_at    TEXT NOT NULL,
  -- The newest git state a run reproduced this exact image at (null = the capture's own state).
  -- Staleness is measured from here, so a recapture that confirms a version clears "stale".
  confirmed_tree       TEXT,
  confirmed_inputs_key TEXT,
  page_id         TEXT,                       -- captured on this explore page's worktree (no version)
  map_hash        TEXT,                       -- element map, <home>/projects/<id>/maps/<hash>.json
  url             TEXT,                       -- web: the app URL's path (no query or hash)
  capture_key     TEXT,                       -- the capture settings it was taken with (runner/capture-key.ts); null = the legacy shot() helper
  device          TEXT NOT NULL DEFAULT '',   -- desktop | tablet | mobile | a custom one; '' = the app's primary device
  -- The capture geometry in CSS px, from the element map (web); null when not known.
  viewport_w      INTEGER,
  viewport_h      INTEGER,
  dpr             REAL,
  fold_y          INTEGER,                    -- the first screen's height (full-page shots)
  cut             INTEGER,                    -- the page's full height when cut at the full-page cap
  hidden_count    INTEGER,                    -- elements hidden for the capture
  access          TEXT                        -- 'none': a role variant that cannot reach the screen; NULL = it can
);
CREATE INDEX IF NOT EXISTS shots_screen ON shots(project_id, screen_id, created_at);
CREATE INDEX IF NOT EXISTS shots_task ON shots(task_id, iteration);
CREATE INDEX IF NOT EXISTS shots_tree ON shots(project_id, tree);
-- shots_page (project_id, page_id, screen_id) and the unique version index shots_device_version
-- (project_id, screen_id, device, version) are created by applySchema after the migrations: a database
-- from before v3 has no page_id column when this file runs, one from before v6 no device column.

-- [comments]
CREATE TABLE IF NOT EXISTS comments (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number      INTEGER NOT NULL,
  screen_id   TEXT,
  shot_id     TEXT,
  x           REAL NOT NULL,
  y           REAL NOT NULL,
  text        TEXT NOT NULL,
  author      TEXT NOT NULL,                  -- Author JSON
  approval    TEXT NOT NULL,
  status      TEXT NOT NULL,
  annotations TEXT NOT NULL DEFAULT '[]',
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  deleted_at  TEXT,
  target      TEXT,                           -- ElementTarget JSON: the element the pin was put on
  pin_space   TEXT NOT NULL DEFAULT 'full',   -- full: x/y in % of the whole shot · crop: % of a pre-v5 board card's crop (converted on read)
  UNIQUE (project_id, number)
);

CREATE TABLE IF NOT EXISTS replies (
  id           TEXT PRIMARY KEY,
  comment_id   TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  author       TEXT NOT NULL,
  text         TEXT NOT NULL,
  approval     TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  forwarded_at TEXT
);
CREATE INDEX IF NOT EXISTS replies_comment ON replies(comment_id, created_at);

CREATE TABLE IF NOT EXISTS attachments (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  mime        TEXT NOT NULL,
  hash        TEXT NOT NULL,
  width       INTEGER,
  height      INTEGER,
  created_at  TEXT NOT NULL
);

-- [runner] runs
CREATE TABLE IF NOT EXISTS runs (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  app           TEXT NOT NULL,
  platform      TEXT NOT NULL,
  priority      TEXT NOT NULL,                -- task | manual | auto
  flow_ids      TEXT NOT NULL,                -- string[]
  table_id      TEXT,
  checkout      TEXT NOT NULL,
  git           TEXT,                         -- GitState
  tree_after    TEXT,
  tainted       INTEGER NOT NULL DEFAULT 0,
  trigger       TEXT NOT NULL,
  task_id       TEXT,
  thread_id     TEXT,
  requested_by  TEXT NOT NULL,                -- Author
  status        TEXT NOT NULL,
  progress      TEXT NOT NULL DEFAULT '{}',   -- RunProgress
  attempt       INTEGER NOT NULL DEFAULT 1,
  retry_reasons TEXT NOT NULL DEFAULT '[]',
  error         TEXT,
  failure       TEXT,                         -- Run['failure']
  t3_run_id     TEXT,
  shot_ids      TEXT NOT NULL DEFAULT '[]',
  new_versions  INTEGER NOT NULL DEFAULT 0,
  queued_at     TEXT NOT NULL,
  started_at    TEXT,
  finished_at   TEXT,
  page_id       TEXT                          -- the explore page whose worktree it ran on
);
CREATE INDEX IF NOT EXISTS runs_project ON runs(project_id, queued_at);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);

-- [runner] device tables and leases (machine-wide)
CREATE TABLE IF NOT EXISTS device_tables (
  id            TEXT PRIMARY KEY,
  platform      TEXT NOT NULL,
  name          TEXT NOT NULL,
  device_name   TEXT NOT NULL,
  udid          TEXT,
  runtime       TEXT,
  project_id    TEXT,                         -- pinned, or null = shared
  health        TEXT NOT NULL DEFAULT 'ok',
  health_reason TEXT,
  installed     TEXT NOT NULL DEFAULT '{}',   -- Record<projectId, {fingerprint, at}>
  setup_done    TEXT NOT NULL DEFAULT '{}',   -- Record<stepId, at>
  pointed_at    TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  id           TEXT PRIMARY KEY,
  table_id     TEXT NOT NULL UNIQUE REFERENCES device_tables(id) ON DELETE CASCADE,
  holder       TEXT NOT NULL,                 -- LeaseHolder
  checkout     TEXT NOT NULL,
  scope        TEXT NOT NULL,
  acquired_at  TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

-- [runner] dev servers per checkout, and the machine's port allocations
CREATE TABLE IF NOT EXISTS dev_servers (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  checkout     TEXT NOT NULL,
  name         TEXT NOT NULL,
  port         INTEGER NOT NULL UNIQUE,
  pid          INTEGER,
  state        TEXT NOT NULL,
  error        TEXT,
  started_at   TEXT,
  last_used_at TEXT,
  env_hash     TEXT,
  UNIQUE (checkout, name)
);

-- [tasks] T3 work
CREATE TABLE IF NOT EXISTS tasks (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number            INTEGER NOT NULL,
  kind              TEXT NOT NULL,
  flow_id           TEXT,
  title             TEXT NOT NULL,
  thread_id         TEXT,
  mode              TEXT NOT NULL,
  fork_ref          TEXT,
  fork_sha          TEXT,
  target_branch     TEXT NOT NULL,
  branch            TEXT,
  worktree_path     TEXT,
  setup_at          TEXT,
  runtime_mode      TEXT,
  state             TEXT NOT NULL,
  error             TEXT,
  model             TEXT,                     -- ModelSelection
  applied_iteration INTEGER,
  applied_commit    TEXT,
  pr                TEXT,                     -- PullRequestInfo
  plan              TEXT,                     -- kind-specific JSON (merge-roles: RoleMerge)
  launch_key        TEXT NOT NULL UNIQUE,     -- T3 commandId, persisted before sending, reused on retry
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (project_id, number)
);
CREATE INDEX IF NOT EXISTS tasks_thread ON tasks(thread_id);

CREATE TABLE IF NOT EXISTS task_comments (
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  added_at   TEXT NOT NULL,
  PRIMARY KEY (task_id, comment_id)
);
CREATE INDEX IF NOT EXISTS task_comments_comment ON task_comments(comment_id);

-- [tasks] apply journal: every step recorded, resumed on daemon start
CREATE TABLE IF NOT EXISTS apply_journal (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  iteration   INTEGER NOT NULL,
  mode        TEXT NOT NULL,
  target      TEXT NOT NULL,
  target_old  TEXT NOT NULL,
  commit_sha  TEXT,
  files       TEXT NOT NULL DEFAULT '[]',
  push        INTEGER NOT NULL,
  step        TEXT NOT NULL,
  error       TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS iterations (
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  n          INTEGER NOT NULL,
  ref        TEXT NOT NULL,
  sha        TEXT NOT NULL,
  tree       TEXT NOT NULL,
  label      TEXT NOT NULL,
  summary    TEXT NOT NULL,
  shot_ids   TEXT NOT NULL DEFAULT '[]',
  run_ids    TEXT NOT NULL DEFAULT '[]',
  model      TEXT,
  source     TEXT NOT NULL,                -- agent | turn-end
  regressions TEXT NOT NULL DEFAULT '[]',
  missing    TEXT NOT NULL DEFAULT '[]',
  behind_by  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  seen_at    TEXT,
  PRIMARY KEY (task_id, n)
);

-- [pages] the boards of the project nav: explore pages (one per environment branch) and work pages
-- (one per issue, PR or task)
CREATE TABLE IF NOT EXISTS pages (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,                 -- explore | work
  slug         TEXT NOT NULL,
  title        TEXT NOT NULL,
  branch       TEXT,
  base         INTEGER NOT NULL DEFAULT 0,
  production   INTEGER NOT NULL DEFAULT 0,
  url          TEXT,
  budget       INTEGER NOT NULL DEFAULT 20,
  base_page_id TEXT,
  issue        TEXT,                          -- IssueRef
  pr           TEXT,                          -- PullRequestInfo
  task_ids     TEXT NOT NULL DEFAULT '[]',    -- Id[]
  scope        TEXT NOT NULL DEFAULT '{"screens":[],"flows":[],"reason":null,"by":null}', -- PageScope
  hidden_apps  TEXT NOT NULL DEFAULT '[]',    -- string[]
  checkout     TEXT,                          -- the vibeboard worktree the page captures from (worktree = 1: the owner's own)
  worktree     INTEGER NOT NULL DEFAULT 0,    -- explore: bound to the owner's worktree at checkout, captured as it is
  ord          INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  archived_at  TEXT,
  settled_at   TEXT,                          -- work: marked settled by the owner
  UNIQUE (project_id, kind, slug)
);

-- [pages] what an explore page knows of but has not captured ("Not explored yet")
CREATE TABLE IF NOT EXISTS frontier (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  page_id     TEXT NOT NULL,
  app         TEXT NOT NULL,
  role        TEXT NOT NULL,                  -- role id, "public" when signed out
  route       TEXT NOT NULL,                  -- normalized path
  title       TEXT NOT NULL,
  reason      TEXT,
  priority    INTEGER NOT NULL DEFAULT 50,
  source      TEXT NOT NULL,                  -- init | agent | link | owner
  from_screen TEXT,
  screen_id   TEXT,
  state       TEXT NOT NULL DEFAULT 'open',   -- open | queued | dismissed (captured is derived)
  task_id     TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (project_id, page_id, app, role, route)
);

-- [platform] notifications, guests, owner sessions
CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  project_id TEXT,
  kind       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  link       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at    TEXT
);

CREATE TABLE IF NOT EXISTS guests (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  project_ids  TEXT NOT NULL,                 -- Id[]
  role         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,          -- sha256 of the token
  token_prefix TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  revoked_at   TEXT,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS owner_sessions (
  token_hash   TEXT PRIMARY KEY,
  label        TEXT,
  created_at   TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL
);

-- [board] what the owner put on the whiteboard (board px): images, text blocks, stickies and labels
CREATE TABLE IF NOT EXISTS board_items (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,                -- image | text | sticky | label | drawing | shape
  x             REAL NOT NULL,
  y             REAL NOT NULL,
  w             REAL NOT NULL,
  h             REAL NOT NULL,
  text          TEXT NOT NULL DEFAULT '',
  color         TEXT NOT NULL DEFAULT 'yellow', -- BoardItemColor
  attachment_id TEXT,                         -- image items: an attachment of the project
  data          TEXT,                         -- drawing and shape items: BoardItemData JSON (v9)
  created_by    TEXT NOT NULL,                -- Author JSON
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  deleted_at    TEXT
);
CREATE INDEX IF NOT EXISTS board_items_project ON board_items(project_id, deleted_at);
