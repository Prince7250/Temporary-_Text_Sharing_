import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { AppShell } from './components/AppShell';
import { DashboardPage } from './pages/DashboardPage';
import { HomePage } from './pages/HomePage';
import { ViewPage } from './pages/ViewPage';
import { TermsPage } from './pages/TermsPage';
import { FAQPage } from './pages/FAQPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { ChatRoomPage } from './pages/ChatRoomPage';
import { ErrorState } from './components/ErrorState';
import { CreateRoomModal } from './chat/components/CreateRoomModal';
import { initGA, trackPageView } from './lib/analytics';

function AnalyticsTracker() {
  const location = useLocation();

  useEffect(() => {
    initGA();
  }, []);

  useEffect(() => {
    trackPageView(location.pathname);
  }, [location.pathname]);

  return null;
}

function WorkspaceRoutes() {
  const [chatEnabled, setChatEnabled] = useState(false);
  const [roomModalOpen, setRoomModalOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/chat/capability', { signal: controller.signal, cache: 'no-store' })
      .then(async response => response.ok && (await response.json()).enabled === true)
      .then(value => { if (!controller.signal.aborted) setChatEnabled(value); })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  return (
    <AppShell chatEnabled={chatEnabled} onCreateRoom={() => setRoomModalOpen(true)}>
      <Routes>
        <Route path="/" element={<DashboardPage chatEnabled={chatEnabled} onCreateRoom={() => setRoomModalOpen(true)} />} />
        <Route path="/app/text" element={<HomePage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/faq" element={<FAQPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/chat/:roomId" element={<ChatRoomPage />} />
        <Route path="/:id" element={<ViewPage />} />
        <Route path="*" element={<div className="page-container"><ErrorState title="Page not found" message="The page you are looking for does not exist." /></div>} />
      </Routes>
      {chatEnabled && <CreateRoomModal isOpen={roomModalOpen} onClose={() => setRoomModalOpen(false)} />}
    </AppShell>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AnalyticsTracker />
      <WorkspaceRoutes />
    </BrowserRouter>
  );
}
