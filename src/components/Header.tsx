import { Link } from 'react-router-dom';
import { APP_CONFIG } from '../config/app';

export function Header() {
  return (
    <header className="bg-white border-b border-gray-200">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
        <Link
          to="/"
          className="flex items-center gap-2.5 group rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 hover:opacity-90 transition-opacity"
          aria-label={`${APP_CONFIG.name} home`}
        >
          <svg className="h-7 w-7" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="7" fill="#2563eb" />
            <text
              x="16"
              y="22"
              textAnchor="middle"
              fontFamily="system-ui, sans-serif"
              fontWeight="700"
              fontSize="18"
              fill="white"
            >
              P
            </text>
          </svg>
          <div className="flex flex-col">
            <span className="text-lg font-semibold text-gray-900 leading-tight group-hover:text-blue-600 transition-colors">
              {APP_CONFIG.name}
            </span>
            <span className="text-xs text-gray-400 leading-tight hidden sm:block">
              {APP_CONFIG.tagline}
            </span>
          </div>
        </Link>
        <nav className="flex items-center gap-4 text-sm text-gray-500">
          <Link to="/" className="hover:text-gray-900 transition-colors">Home</Link>
        </nav>
      </div>
    </header>
  );
}
