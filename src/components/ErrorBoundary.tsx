import { Component, ErrorInfo, ReactNode } from 'react';
import { recordErrorSnapshot } from '../lib/errorSnapshots';
import { AlertTriangle } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

interface Props {
  children?: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
    recordErrorSnapshot({
      at: new Date().toISOString(),
      operation: 'render',
      code: 'unknown_error',
      message: `${error.message}\n${errorInfo.componentStack ?? ''}`.trim(),
      suggestedAction: 'retry',
    });
  }

  public render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }
      return (
        <div className="flex flex-col items-center justify-center h-full w-full bg-page text-ink font-ui p-page text-center">
          <AlertTriangle size={ICON_SIZE.hero} className="text-danger mb-surface" />
          <h2 className="text-xl font-bold mb-item">Something went wrong</h2>
          <p className="text-sm text-ink-muted mb-surface max-w-md">
            An error occurred while rendering this component. Try reloading the application.
          </p>
          <pre className="noa-selectable text-left bg-raised p-surface rounded-chip text-xs overflow-auto max-w-lg max-h-48 border border-wash-heavy">
            {this.state.error?.message}
          </pre>
          <button
            onClick={() => window.location.reload()}
            className="mt-region px-surface py-item bg-ink text-page font-bold text-sm rounded-chip hover:bg-accent transition-colors"
          >
            Reload Application
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
