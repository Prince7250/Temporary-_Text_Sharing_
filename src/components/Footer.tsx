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
          <div className="relative flex shrink-0 items-center justify-center w-10 h-10 rounded-[10px] bg-slate-50 border border-slate-100">
            <img src="/logo.png" alt="Txtli" className="w-[22px] h-[22px] object-contain" />
            <div className="absolute -bottom-1 -right-1 bg-white rounded-full p-[2px] shadow-sm">
              <svg viewBox="0 0 24 24" className="w-[14px] h-[14px]" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z" fill="#FFF"/>
                <path d="M5.25977 15.892L8.71874 9.9056H21.4393C19.9881 5.34002 15.6881 2 10.3703 2C6.70278 2 3.49392 3.99268 1.7002 6.94526L5.25977 15.892Z" fill="#EA4335"/>
                <path d="M16.1437 15.8924L10.3703 22C15.688 22 20.3019 18.3582 21.5796 13.3101H14.6622L16.1437 15.8924Z" fill="#4285F4"/>
                <path d="M1.7002 6.94526C0.609598 8.44105 0 10.2319 0 12C0 16.8926 3.51865 21.0503 8.16788 21.8485L13.9413 11.8415H7.7203L1.7002 6.94526Z" fill="#34A853"/>
                <path d="M10.3704 15.9329C12.5428 15.9329 14.3039 14.1718 14.3039 11.9994C14.3039 9.827 12.5428 8.06592 10.3704 8.06592C8.19793 8.06592 6.43689 9.827 6.43689 11.9994C6.43689 14.1718 8.19793 15.9329 10.3704 15.9329Z" fill="#FBBC05"/>
              </svg>
            </div>
          </div>
          
          <div className="flex flex-col">
            <span className="font-semibold text-slate-800 text-[13px] leading-tight whitespace-nowrap">
              Txtli - Chrome Extension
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
              aria-label="Add Txtli to Chrome"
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
