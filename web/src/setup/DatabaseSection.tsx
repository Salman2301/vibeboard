// Setup → Database (owner only, local stack only): a table list with row estimates, the selected table's columns
// and indexes, a plain SQL editor (⌘↵ runs), a results grid capped at 1000 rows and 256 KB with copy as CSV, and a
// migrations strip with Run migrations. Read-only by default; the writes switch asks again for every run. The
// daemon refuses any target that is not this machine. Read-only is a guard against mistakes, not a security boundary.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DbInfo, DbMigrations, DbResult, DbSchema } from "../../../src/shared/db";
import { errorMessage } from "../api";
import { localenvApi } from "../api/localenv";
import { action } from "../state";
import { Button, ConfirmDialog, CopyButton, ErrorState, SkeletonText, Spinner, Switch, cx } from "../ui";
import { EnvChip } from "./EnvChip";
import "./database.css";

const SAMPLE = 100;

const quote = (engine: DbSchema["engine"], name: string): string => (engine === "mysql" ? `\`${name}\`` : `"${name.replace(/"/g, '""')}"`);
const rowsText = (n: number | null): string => (n === null ? "" : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 100) / 10}k` : String(n));

export function toCsv(result: Pick<DbResult, "columns" | "rows">): string {
  const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [result.columns, ...result.rows].map((r) => r.map(cell).join(",")).join("\n");
}

export function DatabaseSection({ slug }: { slug: string }) {
  const [info, setInfo] = useState<DbInfo | null>(null);
  const [schema, setSchema] = useState<DbSchema | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [writes, setWrites] = useState(false);
  const [confirmSql, setConfirmSql] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<DbResult | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [listWidth, setListWidth] = useState(220);
  const editor = useRef<{ text(): string; load(doc: string): void; destroy(): void } | null>(null);
  const host = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    setError(null);
    localenvApi.db(slug).then(
      (i) => {
        setInfo(i);
        if (!i.ready) return setSchema(null);
        localenvApi.dbSchema(slug).then(setSchema, (err: unknown) => setError(errorMessage(err)));
      },
      (err: unknown) => setError(errorMessage(err)),
    );
  }, [slug]);
  useEffect(() => {
    load();
    window.addEventListener("vb-localenv", load);
    return () => window.removeEventListener("vb-localenv", load);
  }, [load]);

  const run = useCallback(
    async (sql: string, write: boolean) => {
      setRunning(true);
      setQueryError(null);
      try {
        setResult(await localenvApi.dbQuery(slug, sql, write));
      } catch (err) {
        setResult(null);
        setQueryError(errorMessage(err));
      }
      setRunning(false);
    },
    [slug],
  );
  const submit = useCallback(() => {
    const sql = editor.current?.text() ?? "";
    if (!sql.trim()) return;
    if (writes) setConfirmSql(sql);
    else void run(sql, false);
  }, [run, writes]);
  const submitRef = useRef(submit);
  submitRef.current = submit;

  // The editor is a separate chunk (CodeMirror); it mounts once the database is usable.
  const ready = !!info?.ready;
  useEffect(() => {
    if (!ready || !host.current) return;
    let dead = false;
    let handle: { text(): string; load(doc: string): void; destroy(): void } | null = null;
    void import("../code/cm").then(({ createEditor }) => {
      if (dead || !host.current) return;
      handle = createEditor(host.current, { doc: "", language: "plain", readOnly: false, line: null, onChange: () => {}, onSave: () => submitRef.current() });
      editor.current = handle;
    });
    return () => {
      dead = true;
      handle?.destroy();
      editor.current = null;
    };
  }, [ready]);

  const pick = (schemaName: string, name: string) => {
    if (!schema) return;
    setSelected(`${schemaName}.${name}`);
    const from = schemaName === "main" || schemaName === "public" ? quote(schema.engine, name) : `${quote(schema.engine, schemaName)}.${quote(schema.engine, name)}`;
    const sql = `select * from ${from} limit ${SAMPLE};`;
    editor.current?.load(sql);
    void run(sql, false);
  };
  const columns = useMemo(() => schema?.columns.filter((c) => c.table === selected) ?? [], [schema, selected]);
  const indexes = useMemo(() => schema?.indexes.filter((i) => i.table === selected) ?? [], [schema, selected]);

  const drag = (e: React.PointerEvent) => {
    const start = e.clientX;
    const from = listWidth;
    const move = (ev: PointerEvent) => setListWidth(Math.max(140, Math.min(420, from + ev.clientX - start)));
    const up = () => (window.removeEventListener("pointermove", move), window.removeEventListener("pointerup", up));
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <section className="set-card setup-card dbtools" id="setup-database" aria-labelledby="setup-database-title">
      <header className="set-card__head">
        <div className="set-card__id">
          <h3 className="set-card__title" id="setup-database-title">
            Database
          </h3>
          <p className="set-card__desc">Look into the local database and run SQL. Only this Mac's own stack is ever touched, never a remote or production URL.</p>
        </div>
        <div className="set-card__actions">
          <EnvChip project={slug} compact />
        </div>
      </header>
      {error && !info ? (
        <ErrorState size="compact" error={error} onRetry={load} />
      ) : !info ? (
        <SkeletonText lines={4} />
      ) : !info.ready ? (
        <p className="setup-empty">{info.reason ?? "No database is available."}</p>
      ) : (
        <div className="dbtools__body">
          <p className="dbtools__target">
            <b>{info.engine}</b> · <code>{info.target}</code>
            {info.container ? <span className="dbtools__muted"> · {info.container}</span> : null}
          </p>
          <MigrationsStrip slug={slug} />
          <div className="dbtools__split">
            <div className="dbtools__list" style={{ width: listWidth }}>
              {!schema ? (
                <SkeletonText lines={5} />
              ) : schema.tables.length === 0 ? (
                <p className="setup-empty">No tables yet.</p>
              ) : (
                <ul aria-label="Tables">
                  {schema.tables.map((t) => (
                    <li key={`${t.schema}.${t.name}`}>
                      <button type="button" className={cx("dbtools__table", selected === `${t.schema}.${t.name}` && "is-active")} onClick={() => pick(t.schema, t.name)} title={`${t.schema}.${t.name}`}>
                        <span className="dbtools__tname">{t.schema !== "public" && t.schema !== "main" ? `${t.schema}.` : ""}{t.name}</span>
                        <span className="dbtools__rows">{t.kind === "view" ? "view" : rowsText(t.rows)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="dbtools__handle" role="separator" aria-orientation="vertical" aria-label="Resize the table list" onPointerDown={drag} />
            <div className="dbtools__main">
              {selected && (
                <details className="dbtools__cols" open>
                  <summary>
                    {selected} · {columns.length} columns{indexes.length ? ` · ${indexes.length} indexes` : ""}
                  </summary>
                  <ul>
                    {columns.map((c) => (
                      <li key={c.name}>
                        <code>{c.name}</code> <span className="dbtools__muted">{c.type}{c.nullable ? "" : " not null"}{c.default ? ` = ${c.default}` : ""}</span>
                      </li>
                    ))}
                  </ul>
                  {indexes.length > 0 && (
                    <ul>
                      {indexes.map((i) => (
                        <li key={i.name} title={i.definition}>
                          <code>{i.name}</code> <span className="dbtools__muted">{i.definition.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ /, "$1").slice(0, 80)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </details>
              )}
              {writes && <div className="dbtools__writebar" role="status">Writes are on. Each run asks first and changes the local database.</div>}
              <div className="dbtools__editor" ref={host} onKeyDownCapture={(e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && (e.preventDefault(), e.stopPropagation(), submitRef.current())} aria-label="SQL" />
              <div className="dbtools__bar">
                <Button size="sm" variant="primary" icon="play" loading={running} onClick={submit}>
                  Run
                </Button>
                <span className="dbtools__muted">⌘↵</span>
                <span className="dbtools__spacer" />
                <Switch checked={writes} onChange={setWrites} label="Allow writes" size="sm" />
              </div>
              {queryError && <p className="dbtools__error" role="alert">{queryError}</p>}
              {running && !result && <Spinner size={14} label="Running" />}
              {result && <ResultGrid result={result} />}
              <p className="dbtools__muted dbtools__note">Read-only is a guard against mistakes, not a security boundary.</p>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog open={confirmSql !== null} onClose={() => setConfirmSql(null)} title="Run this against the local database?" confirmLabel="Run" danger onConfirm={() => void run(confirmSql ?? "", true).then(() => setConfirmSql(null))}>
        <code className="dbtools__confirm">{(confirmSql ?? "").slice(0, 400)}</code>
      </ConfirmDialog>
    </section>
  );
}

function ResultGrid({ result }: { result: DbResult }) {
  if (result.command !== null || result.columns.length === 0) return <p className="dbtools__done">{result.command ?? "Done"} · {result.ms} ms</p>;
  return (
    <div className="dbtools__result">
      <div className="dbtools__resbar">
        <span>
          {result.rows.length} row{result.rows.length === 1 ? "" : "s"}{result.truncated ? " (the first rows only: 1000 rows or 256 KB)" : ""} · {result.ms} ms
        </span>
        <CopyButton text={toCsv(result)} label="Copy as CSV" showLabel />
      </div>
      <div className="dbtools__scroll">
        <table>
          <thead>
            <tr>
              {result.columns.map((c, i) => (
                <th key={i}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j} title={v}>
                    {v}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MigrationsStrip({ slug }: { slug: string }) {
  const [m, setM] = useState<DbMigrations | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  const load = useCallback(() => void localenvApi.dbMigrations(slug).then(setM, () => setM(null)), [slug]);
  useEffect(() => {
    load();
    window.addEventListener("vb-localenv", load);
    return () => window.removeEventListener("vb-localenv", load);
  }, [load]);
  if (!m) return null;
  if (!m.tool) return <p className="dbtools__strip dbtools__muted">{m.reason ?? "No migrations found."}</p>;
  const migrate = async () => {
    setBusy(true);
    await action(() => localenvApi.migrate(slug), { success: "Running migrations" });
    setBusy(false);
    setAsk(false);
  };
  return (
    <p className="dbtools__strip">
      <b>{m.tool}</b>
      {m.applied === null ? <span className="dbtools__muted"> · {m.total} in {m.dir}{m.reason ? ` · ${m.reason}` : ""}</span> : <> · {m.applied} applied · <span className={cx(m.pending ? "dbtools__pending" : "dbtools__muted")}>{m.pending} pending</span></>}
      {m.command && (m.pending ?? 1) > 0 && (
        <>
          {" · "}
          <Button size="sm" variant="ghost" loading={busy} onClick={() => setAsk(true)}>
            Run migrations
          </Button>
        </>
      )}
      <ConfirmDialog open={ask} onClose={() => setAsk(false)} title="Run migrations?" confirmLabel="Run migrations" busy={busy} onConfirm={() => void migrate()}>
        Runs <code>{m.command}</code> in the project folder against the local database.{m.pendingNames.length ? ` Pending: ${m.pendingNames.slice(0, 5).join(", ")}${m.pendingNames.length > 5 ? "…" : ""}.` : ""}
      </ConfirmDialog>
    </p>
  );
}
