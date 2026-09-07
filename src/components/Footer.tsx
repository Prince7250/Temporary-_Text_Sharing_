import { Link } from 'react-router-dom';
import { APP_CONFIG } from '../config/app';

export function Footer() {
  return (
    <footer className="border-t border-gray-100 bg-white">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-6">
        <div className="flex flex-col sm:flex-row items-center justify-between gap-4 text-sm text-gray-500">
          <div className="flex flex-wrap justify-center sm:justify-start items-center gap-x-6 gap-y-2">
            <span>&copy; {new Date().getFullYear()} {APP_CONFIG.name}</span>
            <Link to="#" className="hover:text-gray-900 transition-colors">FAQ</Link>
            <Link to="#" className="hover:text-gray-900 transition-colors">Terms of Service</Link>
            <Link to="#" className="hover:text-gray-900 transition-colors">Privacy Policy</Link>
          </div>
        </div>
      </div>
    </footer>
  );
}
