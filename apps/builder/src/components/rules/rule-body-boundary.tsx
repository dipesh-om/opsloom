"use client";

// Contains a render crash in a body editor: the rest of the page (and the JSON tab, where a bad body can be repaired) stays up.
import * as React from "react";

export class BodyBoundary extends React.Component<{ children: React.ReactNode; /** A new value clears the error (the body changed from elsewhere). */ resetKey?: unknown }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidUpdate(prev: { resetKey?: unknown }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }
  render() {
    if (this.state.error) {
      return (
        <p role="alert" data-testid="rule-body-crashed" className="rounded-md border border-destructive/50 px-3 py-2 text-sm text-destructive">
          This body cannot be shown in the editor ({this.state.error.message}). Fix it in the JSON tab.
        </p>
      );
    }
    return this.props.children;
  }
}
