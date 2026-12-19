import { Link } from 'react-router-dom';
import { useSEO } from '../hooks/useSEO';

interface DashboardPageProps {
  chatEnabled: boolean;
  onCreateRoom: () => void;
}

const assets = '/figma-ui/';

export function DashboardPage({ chatEnabled, onCreateRoom }: DashboardPageProps) {
  useSEO({ title: 'Txtli — Share Privately, Instantly', exactTitle: true, canonicalPath: '/' });

  return (
    <div className="space-y-9">
      <section className="relative flex min-h-[352px] items-center overflow-hidden rounded-[24px] border border-[#dce8fc] bg-gradient-to-r from-white to-[#e9f2ff] px-7 py-9 sm:px-10">
        <div className="relative z-10 max-w-[570px]">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#e7f0ff] px-3 py-1.5 text-[10px] font-bold tracking-[0.115em] text-[#1453c8]">
            <img src={`${assets}privacy-lock.svg`} alt="" className="h-3 w-3" />PRIVATE SHARING
          </span>
          <h1 className="mt-5 text-[clamp(2rem,4vw,3.625rem)] font-bold leading-[1.07] tracking-[-0.05em] text-txtli-ink">
            Share anything.<br />Privately. Instantly.
          </h1>
          <p className="mt-5 max-w-[490px] text-base leading-7 text-txtli-muted sm:text-lg">
            {chatEnabled ? 'Temporary text and private conversations. No accounts.' : 'Temporary text, shared privately and instantly. No accounts.'}
          </p>
        </div>
        <img src={`${assets}hero-plane.svg`} alt="" className="pointer-events-none absolute bottom-0 right-8 hidden h-[294px] w-[388px] object-contain xl:block" />
      </section>

      <section aria-labelledby="sharing-heading">
        <h2 id="sharing-heading" className="text-[22px] font-bold tracking-[-0.02em] text-txtli-ink">Choose how to share</h2>
        <div className="mt-4 grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          <article className="feature-card">
            <div className="feature-icon"><img src={`${assets}feature-text.svg`} alt="" /></div>
            <div><h3>Temporary Text</h3><p>Share text with a short link.</p></div>
            <Link to="/app/text" className="pill-button self-start">Start Sharing <img src={`${assets}arrow-right.svg`} alt="" /></Link>
          </article>
          {chatEnabled && (
            <article className="feature-card">
              <div className="feature-icon"><img src={`${assets}feature-chat.svg`} alt="" /></div>
              <div><h3>Private Rooms</h3><p>Create private chat rooms instantly.</p></div>
              <button type="button" onClick={onCreateRoom} className="pill-button self-start">Create Room <img src={`${assets}arrow-right.svg`} alt="" /></button>
            </article>
          )}
          <article className="feature-card">
            <div className="feature-icon"><img src={`${assets}feature-transfer.svg`} alt="" /></div>
            <div><h3>File Transfer</h3><p>Direct file sharing is coming soon.</p></div>
            <span className="inline-flex h-11 items-center rounded-full bg-[#edf2f9] px-[18px] text-sm font-semibold text-[#546883]">Coming Soon</span>
          </article>
        </div>
      </section>

      <div className="flex items-center gap-2 border-t border-[#e7eef6] pt-4 text-xs text-txtli-muted">
        <img src={`${assets}privacy-note.svg`} alt="" className="h-4 w-4" /> No accounts required.
      </div>
    </div>
  );
}
