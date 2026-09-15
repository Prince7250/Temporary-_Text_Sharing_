import { Link } from 'react-router-dom';
import { APP_CONFIG } from '../config/app';

export function Footer() {
  const extensionUrl = import.meta.env.VITE_CHROME_EXTENSION_URL;

  return (
    <footer className="fixed bottom-0 left-0 right-0 z-50 w-full border-t border-slate-200 bg-white">
      <div className="mx-auto flex flex-row overflow-x-auto w-[calc(100%-24px)] md:w-[calc(100%-40px)] lg:w-[calc(100%-56px)] max-w-[1150px] py-3 gap-6 items-center hide-scrollbar">
        
        {/* Left: Branding */}
        <div className="flex flex-col shrink-0">
          <span className="font-bold text-slate-800 text-[14px] leading-tight whitespace-nowrap">{APP_CONFIG.name}</span>
          <span className="text-slate-500 text-[11px] leading-tight mt-0.5 whitespace-nowrap">
            Share Text. Not Your Identity.
          </span>
        </div>

        {/* Center: Navigation */}
        <div className="flex items-center gap-x-5 text-[12px] text-slate-500 md:ml-auto md:mr-2 shrink-0">
          <Link to="/faq" className="hover:text-blue-600 transition-colors whitespace-nowrap">FAQ</Link>
          <Link to="/terms" className="hover:text-blue-600 transition-colors whitespace-nowrap">Terms of Service</Link>
          <Link to="/privacy" className="hover:text-blue-600 transition-colors whitespace-nowrap">Privacy Policy</Link>
        </div>

        {/* Right: Chrome Extension CTA */}
        <div className="flex items-center gap-3 border-l border-slate-200 pl-5 shrink-0">
          <div className="flex flex-col">
            <span className="font-semibold text-slate-800 text-[13px] flex items-center gap-1.5 leading-tight whitespace-nowrap">
              <span aria-hidden="true" className="text-sm">🧩</span> Chrome Extension
            </span>
            <span className="text-slate-500 text-[11px] leading-tight mt-0.5 whitespace-nowrap">
              Share selected text faster.
            </span>
          </div>
          
          {extensionUrl ? (
            <a 
              href={extensionUrl} 
              target="_blank" 
              rel="noreferrer"
              className="inline-flex items-center text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 px-2.5 py-1 rounded-full transition-colors whitespace-nowrap shrink-0"
              aria-label="Add PasteDrop to Chrome"
            >
              Add to Chrome <span aria-hidden="true" className="ml-0.5">→</span>
            </a>
          ) : (
            <span className="inline-flex items-center text-[11px] font-medium text-slate-500 bg-slate-100 px-2.5 py-1 rounded-full whitespace-nowrap shrink-0">
              Coming soon
            </span>
          )}
        </div>

      </div>
    </footer>
  );
}
