// Time travel, compare mode: every screen at two refs side by side, with the % of pixels changed.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Board, BoardScreen } from "../../../src/shared/types";
import { api } from "../api";
import { setQuery } from "../router";
import { useBoard } from "../state";
import { Badge, EmptyState, ErrorState, Icon, Segmented, Skeleton, cx, plural } from "../ui";
import { frameOf } from "./layout";
import { thumbUrl } from "./shotImage";

function useInView<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  return [ref, seen];
}

type PairStatus = "same" | "changed" | "added" | "removed";

interface Pair {
  id: string;
  title: string;
  app: string;
  a: BoardScreen | null;
  b: BoardScreen | null;
  status: PairStatus;
}

function DiffChip({ slug, pair }: { slug: string; pair: Pair }) {
  const [ref, seen] = useInView<HTMLSpanElement>();
  const [pct, setPct] = useState<number | null | "error">(null);
  useEffect(() => {
    if (!seen || pair.status !== "changed" || !pair.a?.current || !pair.b?.current) return;
    let alive = true;
    api.compare(slug, pair.a.current.id, pair.b.current.id).then(
      (r) => alive && setPct(r.percent),
      () => alive && setPct("error"),
    );
    return () => {
      alive = false;
    };
  }, [seen, slug, pair]);
  let chip;
  if (pair.status === "same") chip = <Badge tone="neutral" icon="check">Unchanged</Badge>;
  else if (pair.status === "added") chip = <Badge tone="fresh" variant="solid">New</Badge>;
  else if (pair.status === "removed") chip = <Badge tone="stale" icon="trash">Gone</Badge>;
  else if (pct === null) chip = <Badge tone="unexpected" icon="diff">Changed</Badge>;
  else if (pct === "error") chip = <Badge tone="unexpected" icon="diff">Changed</Badge>;
  else chip = <Badge tone="unexpected" icon="diff">{pct}% changed</Badge>;
  return <span ref={ref}>{chip}</span>;
}

function Thumb({ s, label, frame }: { s: BoardScreen | null; label: string; frame: "phone" | "desk" }) {
  return (
    <figure className={cx("cmp-thumb", `cmp-thumb--${frame}`)}>
      <div className="cmp-thumb__img">{s?.current ? <img src={thumbUrl(s.current, 240, 2)} alt={`${s.title} at ${label}`} loading="lazy" decoding="async" /> : <span className="cmp-thumb__none">Not on this ref</span>}</div>
      <figcaption>{label}</figcaption>
    </figure>
  );
}

function pairsOf(a: Board, b: Board): Pair[] {
  const am = new Map(a.screens.map((s) => [s.id, s]));
  const bm = new Map(b.screens.map((s) => [s.id, s]));
  const order: string[] = [];
  for (const sec of b.sections) for (const l of sec.lanes) for (const id of l.screenIds) if (!order.includes(id)) order.push(id);
  for (const sec of a.sections) for (const l of sec.lanes) for (const id of l.screenIds) if (!order.includes(id)) order.push(id);
  return order
    .map((id) => {
      const sa = am.get(id) ?? null;
      const sb = bm.get(id) ?? null;
      const s = (sb ?? sa)!;
      if (!s) return null;
      const status: PairStatus = !sa?.current ? "added" : !sb?.current ? "removed" : sa.current.imageHash === sb.current.imageHash || sa.current.id === sb.current.id ? "same" : "changed";
      return { id, title: s.title, app: s.app, a: sa, b: sb, status };
    })
    .filter((p): p is Pair => p !== null);
}

export function CompareRefs({ slug, a, b, onOpen }: { slug: string; a: string; b: string; onOpen: (screenId: string) => void }) {
  const ra = useBoard(slug, a);
  const rb = useBoard(slug, b === "working" ? null : b);
  const [show, setShow] = useState<"changed" | "all">("changed");
  const pairs = useMemo(() => (ra.data && rb.data ? pairsOf(ra.data, rb.data) : []), [ra.data, rb.data]);
  const counts = { changed: pairs.filter((p) => p.status === "changed").length, added: pairs.filter((p) => p.status === "added").length, removed: pairs.filter((p) => p.status === "removed").length };
  const visible = show === "all" ? pairs : pairs.filter((p) => p.status !== "same");
  const apps = (rb.data ?? ra.data)?.sections.map((s) => s.app) ?? [];
  const bLabel = b === "working" ? "Working tree" : b;

  return (
    <div className="cmp">
      <div className="cmp__bar" role="status">
        <Icon name="split-view" size={16} />
        <span className="cmp__what">
          <b>{a}</b> <Icon name="arrow-right" size={13} /> <b>{bLabel}</b>
        </span>
        {ra.data && rb.data && (
          <span className="cmp__counts">
            {plural(counts.changed, "changed screen")} · {counts.added} new · {counts.removed} gone
          </span>
        )}
        <Segmented
          label="Show"
          size="sm"
          value={show}
          onChange={setShow}
          items={[
            { id: "changed", label: "Changes" },
            { id: "all", label: "Every screen" },
          ]}
        />
        <button type="button" className="tt-banner__back" onClick={() => setQuery({ ref: null, compare: null }, { replace: false })}>
          Back to working tree
        </button>
      </div>
      <div className="cmp__body">
        {ra.loading || rb.loading ? (
          <div className="cmp__grid">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} height={300} radius={16} />
            ))}
          </div>
        ) : !ra.data || !rb.data ? (
          <ErrorState title="Couldn't load the boards to compare" error={ra.error ?? rb.error} onRetry={() => (ra.reload(), rb.reload())} />
        ) : visible.length === 0 ? (
          <EmptyState icon="check-circle" title="No visual changes" size="page">
            Every screen looks the same at {a} and {bLabel}.
          </EmptyState>
        ) : (
          apps.map((app) => {
            const list = visible.filter((p) => p.app === app.id);
            if (!list.length) return null;
            const frame = frameOf(app.platform);
            return (
              <section key={app.id} className="cmp__section">
                <h2 className="cmp__section-title">
                  {app.title} <span>{plural(list.length, "screen")}</span>
                </h2>
                <div className={cx("cmp__grid", `cmp__grid--${frame}`)}>
                  {list.map((p) => (
                    <article key={p.id} className={cx("cmp-pair", `cmp-pair--${p.status}`)}>
                      <header className="cmp-pair__head">
                        <button type="button" className="cmp-pair__title" onClick={() => onOpen(p.id)} disabled={!p.b}>
                          {p.title}
                        </button>
                        <DiffChip slug={slug} pair={p} />
                      </header>
                      <div className="cmp-pair__shots">
                        <Thumb s={p.a} label={a} frame={frame} />
                        <Thumb s={p.b} label={bLabel} frame={frame} />
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}
