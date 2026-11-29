import { Component, type ReactNode } from "react";

type Props = { resetKey: string; onBackToLibrary: () => void; children: ReactNode };
type State = { failed: boolean; resetKey: string };

/** Keep rendering errors recoverable without clearing credentials or book data. */
export class ReaderErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey !== state.resetKey ? { failed: false, resetKey: props.resetKey } : null;
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="reader-recovery" role="alert">
      <h1>This section could not be displayed</h1>
      <p>Try opening it again, or return to your library to choose another section.</p>
      <div>
        <button type="button" onClick={() => this.setState({ failed: false })}>Try again</button>
        <button type="button" onClick={this.props.onBackToLibrary}>Back to library</button>
      </div>
    </main>;
  }
}
