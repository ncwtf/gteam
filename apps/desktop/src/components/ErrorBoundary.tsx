import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface ErrorBoundaryProps {
  children: ReactNode;
  title?: string;
  description?: string;
  resetKey?: string | number | null;
  showReload?: boolean;
  compact?: boolean;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export function formatBoundaryError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 300);
  }
  if (typeof error === 'string' && error.trim()) {
    return error.trim().slice(0, 300);
  }
  return '发生了未预期的渲染错误';
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  handleRetry = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const title = this.props.title || '页面渲染出现异常';
    const description = this.props.description || '可以点击「重试」恢复；如问题持续，请刷新页面。';
    const showReload = this.props.showReload ?? !this.props.compact;

    return (
      <div
        className={`error-boundary-fallback${this.props.compact ? ' error-boundary-compact' : ''}`}
        role="alert"
      >
        <div className="error-boundary-card">
          <h3 className="error-boundary-title">{title}</h3>
          <p className="error-boundary-desc">{description}</p>
          <pre className="error-boundary-detail">{formatBoundaryError(error)}</pre>
          <div className="error-boundary-actions">
            <button type="button" className="btn" onClick={this.handleRetry}>
              重试
            </button>
            {showReload && (
              <button type="button" className="btn btn-secondary" onClick={this.handleReload}>
                刷新页面
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
