import { Link } from 'react-router-dom';
import { APP_CONFIG } from '../config/app';

export function Footer() {
  return (
    <footer className="fixed bottom-0 left-0 right-0 z-50 w-full border-t border-[#d9dee7] bg-white">
      <div className="mx-auto flex min-h-[64px] w-[calc(100%-24px)] md:w-[calc(100%-40px)] lg:w-[calc(100%-56px)] max-w-[1150px] items-center py-3">
        <div className="flex flex-wrap justify-center sm:justify-start items-center gap-x-6 gap-y-2 text-sm text-gray-500 w-full">
          <span>&copy; {new Date().getFullYear()} {APP_CONFIG.name}</span>
          <Link to="/faq" className="hover:text-blue-600 transition-colors">FAQ</Link>
          <Link to="/terms" className="hover:text-blue-600 transition-colors">Terms of Service</Link>
          <Link to="/privacy" className="hover:text-blue-600 transition-colors">Privacy Policy</Link>
        </div>
      </div>
    </footer>
  );
}
