import { Link } from 'react-router-dom';

export function PrivacyPage() {
  return (
    <div className="mx-auto px-4 sm:px-6 lg:px-8 py-10 sm:py-16 max-w-[850px] md:max-w-[900px] w-full">
      <div className="mb-8">
        <Link to="/" className="text-sm font-medium text-blue-600 hover:underline flex items-center gap-1.5 w-fit">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Back to PasteDrop
        </Link>
      </div>

      <div className="prose prose-slate max-w-none prose-headings:font-semibold prose-a:text-blue-600">
        <h1 className="text-3xl font-bold text-gray-900 tracking-tight mb-2">Privacy Policy</h1>
        <p className="text-sm text-slate-500 mb-2">How PasteDrop handles information when you use the service.</p>
        <p className="text-sm text-slate-500 mb-10">Last updated: September 2026</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">1. Introduction</h2>
        <p className="mb-4">PasteDrop is designed for temporary text sharing and aims to minimize the information required to use the service.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">2. Information We Collect</h2>
        <p className="mb-4">We collect information that is strictly consistent with the operation of the application:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>Paste content necessary to provide the service.</li>
          <li>Technical information that may be processed by infrastructure and security systems.</li>
          <li>Information associated with abuse prevention and service operation where applicable.</li>
        </ul>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">3. Paste Content</h2>
        <p className="mb-4">Paste content is stored temporarily to provide the requested sharing service.</p>
        <p className="mb-4">Content may become unavailable when it expires or reaches its configured view limit.</p>
        <p className="mb-4">Users should not submit information they are not authorized to share.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">4. Password-Protected Pastes</h2>
        <p className="mb-4">Password-protected pastes use the application's existing password protection mechanism.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">5. View Limits and Expiration</h2>
        <p className="mb-4">Users can configure expiration periods, maximum number of views, and burn-after-reading behavior for their pastes.</p>
        <p className="mb-4">These controls are intended to limit how long or how many times content can be accessed.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">6. Cookies and Local Storage</h2>
        <p className="mb-4">PasteDrop only uses necessary local storage components (such as remembering your latest preferences for the user interface if applicable). We do not use tracking cookies or advertising cookies.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">7. Logs and Security</h2>
        <p className="mb-4">Our infrastructure may process technical request information for security, abuse prevention, debugging, reliability, and service operation purposes.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">8. Third-Party Services</h2>
        <p className="mb-4">PasteDrop utilizes Cloudflare Workers and D1 as its infrastructure to provide fast and secure service globally.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">9. Data Retention</h2>
        <p className="mb-4">Temporary paste data is retained only as necessary to provide the temporary sharing functionality and is removed or made permanently unavailable after expiration or the exhaustion of its configured view limit.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">10. Security</h2>
        <p className="mb-4">Reasonable technical measures are used to protect the service, while no internet service can guarantee absolute security.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">11. Children's Privacy</h2>
        <p className="mb-4">PasteDrop is not intended to collect personal information from children and users should use the service responsibly.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">12. Changes to This Privacy Policy</h2>
        <p className="mb-4">This Privacy Policy may be updated when the service or its practices change.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">13. Contact</h2>
        <p className="mb-8 font-mono text-sm">[YOUR SUPPORT EMAIL]</p>
      </div>

      <div className="mt-12 pt-8 border-t border-gray-100 mb-8">
        <Link to="/" className="text-sm font-medium text-blue-600 hover:underline flex items-center gap-1.5 w-fit">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Back to PasteDrop
        </Link>
      </div>
    </div>
  );
}
