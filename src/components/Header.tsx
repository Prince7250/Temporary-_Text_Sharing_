import { Link } from 'react-router-dom';
import { APP_CONFIG } from '../config/app';

export function Header() {
  return (
    <header className="bg-white border-b border-[#d9dee7] h-[72px] flex items-center">
      <div className="w-full mx-auto px-[24px] sm:px-[32px] flex items-center justify-between">
        <Link
          to="/"
          className="flex items-center gap-2.5 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 hover:opacity-80 transition-opacity"
          aria-label={`${APP_CONFIG.name} home`}
        >
          <div className="flex items-center gap-2">
            <svg className="w-[18px] h-[18px] text-gray-800" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            <span className="font-bold text-gray-900 tracking-tight text-[18px]">
              {APP_CONFIG.name}
            </span>
          </div>
          <span className="text-slate-500 font-medium text-[18px] hidden sm:flex items-center gap-2">
            <span className="text-gray-300">—</span>
            share text privately, in seconds
          </span>
        </Link>
        
        <div className="flex items-center gap-2 text-[14px] text-slate-500 font-medium">
          <svg className="w-[16px] h-[16px] text-slate-400 hidden sm:block" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
          </svg>
          <span className="hidden sm:inline">Private &bull; Temporary &bull; No account</span>
        </div>
      </div>
    </header>
  );
}
