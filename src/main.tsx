import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
// Import theme store to apply saved theme on load
import "./store/themeStore";
import { activateWebFonts } from './lib/webFonts';
import { watchReaderReload } from './lib/coverCache';

const stopWatchingReload = watchReaderReload();
if (import.meta.hot && stopWatchingReload) import.meta.hot.dispose(stopWatchingReload);
activateWebFonts();
createRoot(document.getElementById("root")!).render(<App />);
