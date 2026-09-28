import { Link } from 'react-router-dom';
import { useSEO } from '../hooks/useSEO';

export function TermsPage() {
  useSEO({
    title: 'Terms of Service',
    description: 'Terms of Service for Txtli.',
    canonicalPath: '/terms'
  });

  return (
    <div className="mx-auto px-4 sm:px-6 lg:px-8 py-10 sm:py-16 max-w-[850px] md:max-w-[900px] w-full">
      <div className="mb-8">
        <Link to="/" className="text-sm font-medium text-blue-600 hover:underline flex items-center gap-1.5 w-fit">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Back to Txtli
        </Link>
      </div>

      <div className="prose prose-slate max-w-none prose-headings:font-semibold prose-a:text-blue-600">
        <h1 className="text-3xl font-bold text-gray-900 tracking-tight mb-2">Terms of Service</h1>
        <p className="text-sm text-slate-500 mb-2">The rules and guidelines for using Txtli.</p>
        <p className="text-sm text-slate-500 mb-10">Last updated: September 2026</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">1. Acceptance of Terms</h2>
        <p className="mb-4">By accessing or using Txtli, you agree to be bound by these Terms of Service. If you do not agree to these terms, you must not use the service.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">2. Description of Service</h2>
        <p className="mb-4">Txtli is an anonymous, temporary text-sharing platform. We provide the infrastructure to host text snippets (pastes) for a limited time or a limited number of views, after which they become inaccessible.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">3. Eligibility</h2>
        <p className="mb-4">You must be of legal age to form a binding contract in your jurisdiction to use Txtli.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">4. User Responsibilities & Prohibited Content</h2>
        <p className="mb-4">You are entirely responsible for the content you submit. You must not use Txtli to create, transmit, or distribute content that:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>Violates any applicable local, state, national, or international law or regulation.</li>
          <li>Infringes on copyrights, trademarks, privacy rights, or other intellectual property.</li>
          <li>Contains malware, viruses, malicious code, or facilitates cyber attacks.</li>
          <li>Involves phishing, scams, fraud, impersonation, or extortion.</li>
          <li>Constitutes abuse, harassment, threats, or hate speech.</li>
          <li>Contains highly sensitive information belonging to another person without authorization (e.g., private keys, credentials, financial data, or doxxing material).</li>
          <li>Attempts to compromise, overload, disrupt, or abuse Txtli's infrastructure or rate limits.</li>
        </ul>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">5. Temporary Nature of Content</h2>
        <p className="mb-4">Txtli is strictly a temporary sharing service, not a permanent backup or archival solution. Pastes automatically become permanently inaccessible when:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>Their configured expiration time is reached.</li>
          <li>Their configured view limit is exhausted.</li>
        </ul>
        <p className="mb-4">We do not guarantee that a paste will remain available for its entire intended lifetime. Content may be lost due to technical errors, infrastructure outages, or active moderation.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">6. View Limits and Passwords</h2>
        <p className="mb-4">A &quot;Burn after reading&quot; paste is designed to become inaccessible immediately after one successful view. However, you should not rely on view limits as a guarantee against the recipient capturing the content (e.g., via screenshots, copying, or browser caching).</p>
        <p className="mb-4">Similarly, while optional passwords provide a layer of access control, Txtli is not an end-to-end encrypted vault. You share passwords and URLs at your own risk.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">7. Intellectual Property</h2>
        <p className="mb-4">You retain all rights and ownership to the text you submit. Txtli does not claim ownership of your content.</p>
        <p className="mb-4">All rights to the Txtli software, branding, UI design, Chrome Extension, and service architecture remain the property of Txtli and its operators.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">8. Abuse Prevention and Content Removal</h2>
        <p className="mb-4">Txtli reserves the right (but assumes no obligation) to monitor, restrict, block, or delete any content or IP address that violates these Terms or threatens the security and reliability of the service. We utilize rate limiting and automated security measures to prevent abuse.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">9. Disclaimers and No Warranty</h2>
        <p className="mb-4">Txtli is provided on an &quot;AS IS&quot; and &quot;AS AVAILABLE&quot; basis, without warranties of any kind, whether express or implied. To the maximum extent permitted by law, we disclaim all warranties regarding merchantability, fitness for a particular purpose, security, reliability, or availability.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">10. Limitation of Liability</h2>
        <p className="mb-4">To the maximum extent permitted by applicable law, Txtli, its operators, and service providers shall not be liable for any indirect, incidental, special, consequential, or punitive damages, including data loss, resulting from your use of or inability to use the service.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">11. Changes to the Service and Terms</h2>
        <p className="mb-4">We reserve the right to modify, suspend, or discontinue the service at any time. We may also revise these Terms. Continued use of Txtli after changes are published constitutes acceptance of the new Terms.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">12. Governing Law</h2>
        <p className="mb-4">[Governing law and jurisdiction to be specified by the service operator.]</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">13. Contact</h2>
        <p className="mb-4">For legal inquiries, abuse reports, or questions regarding these Terms, contact:</p>
        <p className="mb-8 font-mono text-sm"><a href="mailto:support@txtli.in" className="hover:underline">support@txtli.in</a></p>
      </div>
      
      <div className="mt-12 pt-8 border-t border-gray-100 mb-8">
        <Link to="/" className="text-sm font-medium text-blue-600 hover:underline flex items-center gap-1.5 w-fit">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Back to Txtli
        </Link>
      </div>
    </div>
  );
}
