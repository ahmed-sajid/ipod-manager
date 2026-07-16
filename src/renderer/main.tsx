import { Component, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

/**
 * A component exception must degrade to a message, not a white window that
 * reads as "the app crashed". State stays intact in main -- reloading is safe.
 */
class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[renderer] crashed:', error);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="center" style={{ height: '100vh' }}>
          <h1>Something went wrong in the interface</h1>
          <p className="muted">Your iPod and music were not touched.</p>
          <button className="primary" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

window.addEventListener('unhandledrejection', (e) => {
  console.error('[renderer] unhandled rejection:', e.reason);
});

createRoot(document.getElementById('root')!).render(
  <Boundary>
    <App />
  </Boundary>,
);
