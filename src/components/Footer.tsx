import { APP_CONFIG } from '../config/app';

export function Footer() {
  return (
    <footer className="border-t border-gray-200 bg-white mt-auto">
      <div className="mx-auto max-w-3xl px-4 py-4 sm:px-6">
        <p className="text-center text-xs text-gray-400">
          {APP_CONFIG.name} — {APP_CONFIG.tagline}
        </p>
      </div>
    </footer>
  );
}
