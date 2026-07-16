// Mock must install before App is imported: App reads window.ipod on mount.
import { initialTab } from './mock';
import { createRoot } from 'react-dom/client';
import App from '../src/renderer/App';
import '../src/renderer/styles.css';

createRoot(document.getElementById('root')!).render(<App initialTab={initialTab} />);
