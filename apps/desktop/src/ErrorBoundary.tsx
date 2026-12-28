import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("RACoN Desktop UI error", error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="center-screen">
          <div className="center-card">
            <h1>Something went wrong</h1>
            <p>{this.state.error.message || "The interface hit an unexpected error."}</p>
            <button type="button" className="btn btn--primary btn--md" onClick={() => window.location.reload()}>
              <span>Reload RACoN</span>
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
