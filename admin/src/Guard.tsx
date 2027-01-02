/* A fault in the panel is shown, never a blank screen.

   Without this, one error while a page is being drawn takes the whole panel
   off the screen and leaves it white, with nothing to say what happened. */
import { Component, type ReactNode } from 'react';
import { setToken, toSignIn } from './api';

interface Props { children: ReactNode; whole?: boolean }
export class Guard extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { console.error('The admin panel stopped:', error); }
  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    return (
      <div className={this.props.whole ? 'center' : ''} style={this.props.whole ? { minHeight: '100vh' } : undefined}>
        <div className="card pad" style={{ maxWidth: 560, textAlign: 'left' }}>
          <h2 style={{ margin: '0 0 6px' }}>{this.props.whole ? 'The admin panel could not open' : 'This page could not be shown'}</h2>
          <p className="muted" style={{ margin: '0 0 10px' }}>Something in it stopped. Nothing was changed. Try again; if it comes back, send this line to whoever looks after the app:</p>
          <pre style={{ margin: '0 0 14px', padding: '10px 12px', background: '#f5f2ea', borderRadius: 8, whiteSpace: 'pre-wrap', wordBreak: 'break-word', font: '12px/1.5 ui-monospace, monospace' }}>{String(e.message || e)}</pre>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn primary" onClick={() => location.reload()}>Try again</button>
            {this.props.whole ? null : <button className="btn" onClick={() => { location.hash = '#/overview'; this.setState({ error: null }); }}>Go to Overview</button>}
            <button className="btn" onClick={() => { setToken(null); toSignIn(); }}>Sign in again</button>
          </div>
        </div>
      </div>
    );
  }
}
