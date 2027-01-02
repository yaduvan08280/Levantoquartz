import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { Guard } from './Guard';
import './styles.css';

createRoot(document.getElementById('root')!).render(<StrictMode><Guard whole><App /></Guard></StrictMode>);
/* It started: the page's own watch for a panel that does not (index.html) can stand down. */
(window as any).levAdminUp = true;
try { sessionStorage.removeItem('lev.admin.retry'); sessionStorage.removeItem('lev.afresh'); } catch { /* private window */ }
