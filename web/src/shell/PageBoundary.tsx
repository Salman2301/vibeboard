// What shows instead of a page that failed to draw, or whose code did not load (the web app was rebuilt while this tab
// was open): the shell stays, and one button starts over.
import { Component, type ReactNode } from "react";
import { navigate, paths } from "../router";
import { Button, EmptyState, Spinner } from "../ui";
import { Page } from "./Page";

export class PageBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidUpdate(prevProps: { resetKey?: string }): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Page title="Something went wrong">
        <EmptyState
          size="page"
          icon="error"
          title="This page did not open"
          actions={
            <>
              <Button variant="primary" icon="refresh" onClick={() => this.setState({ error: null })}>
                Try again
              </Button>
              <Button onClick={() => navigate(paths.home())}>Go home</Button>
              <Button onClick={() => window.location.reload()}>Reload</Button>
            </>
          }
        >
          If vibeboard was just updated, reloading is all it needs. <code>{error.message}</code>
        </EmptyState>
      </Page>
    );
  }
}

/** A page's code is on its way. The spinner fades in late (shell.css), so a fast load shows nothing. */
export function PageOnItsWay() {
  return (
    <div className="page-wait">
      <Spinner size={20} label="Loading" />
    </div>
  );
}
