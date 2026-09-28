import { Link } from 'react-router-dom';
import { useSEO } from '../hooks/useSEO';

export function PrivacyPage() {
  useSEO({
    title: 'Privacy Policy',
    description: 'Privacy Policy for Txtli temporary text sharing.',
    canonicalPath: '/privacy'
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
        <h1 className="text-3xl font-bold text-gray-900 tracking-tight mb-2">Privacy Policy</h1>
        <p className="text-sm text-slate-500 mb-2">How Txtli handles information when you use the service.</p>
        <p className="text-sm text-slate-500 mb-10">Last updated: September 2026</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">1. Introduction</h2>
        <p className="mb-4">Txtli is a completely anonymous, temporary text-sharing service designed to collect only the minimal amount of information required to deliver its core functionality.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">2. Information Provided by Users</h2>
        <p className="mb-4">When you create a paste, we collect the exact information you provide to operate the service:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>The raw text content you wish to share.</li>
          <li>Your selected expiration time and/or view limits.</li>
          <li>An optional password.</li>
        </ul>
        <p className="mb-4">Because Txtli operates without accounts, we do not collect names, email addresses, phone numbers, or any other personal registration information.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">3. Automatically Collected Information</h2>
        <p className="mb-4">Our infrastructure providers automatically log standard request information to ensure security, prevent abuse, and maintain reliability. This includes:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>IP addresses (processed at the network edge for DDoS protection and rate limiting).</li>
          <li>Request timestamps and URLs.</li>
          <li>Basic device/browser characteristics (User-Agent).</li>
        </ul>
        <p className="mb-4">We do <strong>not</strong> permanently store IP addresses alongside your paste records in our primary application database.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">4. How Data is Stored and Used</h2>
        <p className="mb-4">Paste data is stored securely on our backend infrastructure (powered by Cloudflare D1) exclusively to deliver the requested content to visitors who possess the correct link.</p>
        <p className="mb-4">Your text is stored in plain text relative to our application server (it is not end-to-end encrypted). If you apply a password, we generate and store a cryptographic hash (PBKDF2) and random salt�we never store the plain text password.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">5. Data Retention and Deletion</h2>
        <p className="mb-4">Txtli is strictly designed for temporary storage. Pastes become permanently inaccessible as soon as:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>The selected expiration time is reached.</li>
          <li>The selected view limit is exhausted.</li>
        </ul>
        <p className="mb-4">An automated background process periodically and permanently deletes expired records from our database.</p>
        <p className="mb-4"><em>Note: If you create a paste set to &quot;Never&quot; expire but apply a view limit, it will become immediately inaccessible once the views run out, but the inaccessible record may remain in our database indefinitely until standard maintenance occurs.</em></p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">6. Cookies and Tracking</h2>
        <p className="mb-4">The Txtli website does not use tracking cookies, advertising cookies, or third-party analytics services (like Google Analytics). The application operates without relying on local storage or session cookies.</p>
        <p className="mb-4">If you use the Txtli Chrome Extension, it only utilizes your browser's local session storage strictly for temporary functionality (like holding pending text before you submit it).</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">7. Third-Party Service Providers</h2>
        <p className="mb-4">We rely on Cloudflare as our core infrastructure provider for edge routing, database storage (Cloudflare D1), serverless computing (Cloudflare Workers), and security. Cloudflare processes requests in accordance with their privacy and security policies.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">8. Sharing</h2>
        <p className="mb-4">When you create a paste, you receive a unique capability URL. Anyone who obtains this URL (and the password, if one is set) can view the paste until it expires. Txtli does not publicly index or list these URLs.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">9. User Rights</h2>
        <p className="mb-4">Due to the anonymous nature of Txtli (no accounts, no identifiable tracking), we generally cannot verify which user created which paste. Consequently, we cannot fulfill requests to manually edit, retrieve, or delete specific pastes on behalf of a user. The automated expiration systems act as the primary deletion mechanism.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">10. Children's Privacy</h2>
        <p className="mb-4">Txtli is not intended for or directed at children under the age of 16. We do not knowingly collect personal information from children.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">11. Changes to This Policy</h2>
        <p className="mb-4">We may update this Privacy Policy as our services evolve. The effective date at the top of the page will indicate when the latest changes were published.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">12. Contact</h2>
        <p className="mb-4">If you have legal or privacy inquiries, or need to report abuse, you can contact the service operator at:</p>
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
