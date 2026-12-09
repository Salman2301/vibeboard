// Page scaffolding for the non-board pages:
//   <Page title="Tables" actions={…}>…</Page>              top bar + scrolling body (max width)
//   <Page project={slug} title="Runs" width="wide">  with the project crumb
//   <PageSection title="Dev servers" actions={…}>…</PageSection>
// The board renders <TopBar> itself and fills the rest with its canvas.
import type { ReactNode } from "react";
import { cx } from "../ui";
import { TopBar, type TopBarProps } from "./TopBar";

export interface PageProps extends TopBarProps {
  children?: ReactNode;
  /** narrow 760 · default 1080 · wide 1360 · full */
  width?: "narrow" | "default" | "wide" | "full";
  /** A heading block at the top of the body (big title + description). */
  heading?: ReactNode;
  description?: ReactNode;
  bodyClassName?: string;
}

export function Page({ children, width = "default", heading, description, bodyClassName, ...bar }: PageProps) {
  return (
    <div className="page">
      <TopBar {...bar} />
      <main id="main" className={cx("page__body", bodyClassName)} tabIndex={-1}>
        <div className={cx("page__inner", `page__inner--${width}`)}>
          {(heading || description) && (
            <div className="page__heading">
              {heading && <h2 className="page__h">{heading}</h2>}
              {description && <p className="page__desc">{description}</p>}
            </div>
          )}
          {children}
        </div>
      </main>
    </div>
  );
}

export function PageSection({ title, description, actions, children, className, id }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; id?: string }) {
  return (
    <section className={cx("page-section", className)} id={id} aria-labelledby={id ? `${id}-title` : undefined}>
      {(title || actions) && (
        <header className="page-section__header">
          <div>
            {title && (
              <h3 className="page-section__title" id={id ? `${id}-title` : undefined}>
                {title}
              </h3>
            )}
            {description && <p className="page-section__desc">{description}</p>}
          </div>
          {actions && <div className="page-section__actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}
