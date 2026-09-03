import { Link } from 'react-router-dom';
import { APP_CONFIG } from '../config/app';

export function Header() {
  return (
    <header className="flex-shrink-0 border-b border-gray-200 bg-white h-14 flex items-center">
      <div className="w-full flex items-center justify-between px-4 sm:px-6">
        <Link
          to="/"
          className="flex items-center gap-2 font-semibold text-gray-900 hover:text-blue-600 transition-colors"
        >
          <svg className="h-6 w-6" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="6" fill="#2563eb" />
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
          {APP_CONFIG.name}
        </Link>
        <nav className="flex items-center gap-4 text-sm text-gray-600">
          <button className="hover:text-gray-900 transition-colors">Theme</button>
          <button className="hover:text-gray-900 transition-colors">About</button>
        </nav>
      </div>
    </header>
  );
}
