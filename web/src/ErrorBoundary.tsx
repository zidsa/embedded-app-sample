import { Component, type ReactNode } from "react";
import { clientLog } from "./clientLog.ts";

/** A render crash is logged and shown as a message instead of a blank iframe. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    clientLog("error", "react.render_error", error.message, {
      stack: error.stack?.slice(0, 1500),
      component_stack: info.componentStack?.slice(0, 1500),
    });
  }

  render() {
    if (this.state.failed)
      return (
        <div className="centered">
          <div className="icon">⚠️</div>
          <h2>Something went wrong</h2>
          <p className="muted">Open the app again from your Zid dashboard.</p>
        </div>
      );
    return this.props.children;
  }
}
