import { useState, useRef, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useFocusTrap } from '../hooks/useFocusTrap';

const assets = '/figma-ui/';

interface AppShellProps {
  children: ReactNode;
  chatEnabled: boolean;
  onCreateRoom: () => void;
}

export function AppShell({ children, chatEnabled, onCreateRoom }: AppShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const mobilePanelRef = useRef<HTMLElement>(null);
  useFocusTrap(mobileOpen, mobilePanelRef, () => setMobileOpen(false));
  const location = useLocation();
  const isChatRoute = location.pathname.startsWith('/chat/');
  const extensionUrl = import.meta.env.VITE_CHROME_EXTENSION_URL;

  const closeMobile = () => setMobileOpen(false);
  const openRoom = () => {
    closeMobile();
    onCreateRoom();
  };

  const navigation = (
    <nav aria-label="Workspace" className="mt-12 w-full">
      <p className="px-3 text-[10px] font-bold tracking-[0.135em] text-txtli-muted">WORKSPACE</p>
      <div className="mt-4 flex flex-col gap-1.5">
        <NavLink to="/" end onClick={closeMobile} className={({ isActive }) => `workspace-nav-item ${isActive ? 'workspace-nav-active' : ''}`}>
          {({ isActive }) => <><img src={`${assets}${isActive ? 'nav-home.svg' : 'nav-home-inactive.svg'}`} alt="" /><span>Home</span></>}
        </NavLink>
        <NavLink to="/app/text" onClick={closeMobile} className={({ isActive }) => `workspace-nav-item ${isActive ? 'workspace-nav-active' : ''}`}>
          {({ isActive }) => <><img src={`${assets}${isActive ? 'nav-text-active.svg' : 'nav-text.svg'}`} alt="" /><span>Temporary Text</span></>}
        </NavLink>
        {chatEnabled && (
          <button type="button" onClick={openRoom} className={`workspace-nav-item text-left ${location.pathname.startsWith('/chat/') ? 'workspace-nav-active' : ''}`}>
            <img src={`${assets}nav-chat.svg`} alt="" /><span>Private Rooms</span>
          </button>
        )}
        <div className="workspace-nav-item workspace-nav-disabled" aria-disabled="true" title="File Transfer is coming soon">
          <img src={`${assets}nav-transfer.svg`} alt="" /><span>File Transfer</span><span className="ml-auto text-[10px]">Soon</span>
        </div>
        <div className="workspace-nav-item workspace-nav-disabled" aria-disabled="true" title="Transfer History is unavailable">
          <img src={`${assets}nav-history.svg`} alt="" /><span>Transfer History</span>
        </div>
        <div className="workspace-nav-item workspace-nav-disabled" aria-disabled="true" title="Settings are unavailable">
          <img src={`${assets}nav-settings.svg`} alt="" /><span>Settings</span>
        </div>
      </div>
    </nav>
  );

  const sidebar = (
    <>
      <Link to="/" onClick={closeMobile} className="flex items-center gap-2.5 rounded-lg px-2 text-txtli-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-txtli-blue" aria-label="Txtli home">
        <img src={`${assets}logo.svg`} alt="" className="h-[30px] w-8" />
        <span className="text-[29px] font-bold leading-9 tracking-[-0.04em]">Txtli</span>
      </Link>
      {navigation}
      <div className="mt-auto rounded-xl border border-txtli-border bg-[#f5f9fc] px-3 py-2.5 text-[12px] text-txtli-ink">
        <span className="font-semibold">Private by design</span>
        <span className="block text-[11px] text-txtli-muted">No account required</span>
      </div>
    </>
  );

  return (
    <div className="app-shell min-h-screen bg-txtli-canvas text-txtli-ink">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-txtli-border bg-white px-4 pb-6 pt-9 lg:flex">
        {sidebar}
      </aside>
      <div className="flex min-h-screen min-w-0 flex-col lg:pl-60">
        <header className="sticky top-0 z-20 flex h-[68px] items-center justify-between border-b border-txtli-border bg-white px-5 lg:hidden">
          <Link to="/" className="flex min-h-11 items-center gap-2 text-xl font-bold" aria-label="Txtli home"><img src={`${assets}logo.svg`} alt="" className="h-7 w-7" />Txtli</Link>
          <button type="button" onClick={() => setMobileOpen(true)} aria-label="Open navigation" aria-controls="mobile-workspace-nav" aria-expanded={mobileOpen} className="min-h-11 rounded-lg border border-txtli-border px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-txtli-blue">Menu</button>
        </header>
        <main id="main-content" className={isChatRoute ? 'w-full min-h-0 flex-1' : 'mx-auto w-full max-w-[1320px] flex-1 px-5 pb-8 pt-8 sm:px-8 lg:px-10 lg:pt-12 xl:px-14'}>
          {children}
        </main>
        {!isChatRoute && <footer className="mx-auto flex w-full max-w-[1320px] flex-wrap items-center justify-between gap-3 border-t border-txtli-border px-5 py-5 text-xs text-txtli-muted sm:px-8 lg:px-10 xl:px-14">
          <span>Txtli · Share text privately</span>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            <Link to="/faq" className="inline-flex min-h-11 min-w-11 items-center justify-center hover:text-txtli-blue">FAQ</Link>
            <Link to="/terms" className="inline-flex min-h-11 min-w-11 items-center justify-center hover:text-txtli-blue">Terms</Link>
            <Link to="/privacy" className="inline-flex min-h-11 min-w-11 items-center justify-center hover:text-txtli-blue">Privacy</Link>
            {extensionUrl && <a href={extensionUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center hover:text-txtli-blue">Chrome Extension</a>}
          </div>
        </footer>}
      </div>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button type="button" className="absolute inset-0 bg-txtli-ink/40" onClick={closeMobile} aria-label="Close navigation" />
          <aside ref={mobilePanelRef} id="mobile-workspace-nav" role="dialog" aria-modal="true" aria-label="Workspace navigation" className="absolute inset-y-0 left-0 flex w-[min(280px,85vw)] flex-col border-r border-txtli-border bg-white px-4 pb-6 pt-8 shadow-xl">
            <div className="flex items-center justify-between">
              <Link to="/" onClick={closeMobile} className="flex items-center gap-2 text-2xl font-bold"><img src={`${assets}logo.svg`} alt="" className="h-7 w-7" />Txtli</Link>
              <button type="button" onClick={closeMobile} aria-label="Close navigation" data-dialog-initial-focus className="min-h-11 min-w-11 rounded-lg px-2 py-1 text-2xl">×</button>
            </div>
            {navigation}
            <p className="mt-auto text-xs text-txtli-muted">No account required</p>
          </aside>
        </div>
      )}
    </div>
  );
}
