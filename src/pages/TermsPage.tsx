import { Link } from 'react-router-dom';

export function TermsPage() {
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
        <h1 className="text-3xl font-bold text-gray-900 tracking-tight mb-2">Terms of Service</h1>
        <p className="text-sm text-slate-500 mb-10">Last updated: September 2026</p>

        <p>By using PasteDrop, you agree to these Terms of Service. If you do not agree with these terms, please do not use the service.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">1. About PasteDrop</h2>
        <p className="mb-4">PasteDrop is a temporary text-sharing service that allows users to create links containing text that can be shared with other people.</p>
        <p className="mb-4">PasteDrop does not require an account for normal use.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">2. Acceptable Use</h2>
        <p className="mb-4">You may use PasteDrop only for lawful purposes.</p>
        <p className="mb-4">You must not use PasteDrop to create, store, transmit, or distribute content that:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>Violates applicable laws or regulations.</li>
          <li>Infringes copyrights, trademarks, or other intellectual-property rights.</li>
          <li>Contains malware, viruses, malicious code, or harmful software.</li>
          <li>Attempts to compromise, attack, disrupt, or abuse PasteDrop or its infrastructure.</li>
          <li>Attempts to bypass security controls, rate limits, view limits, expiration controls, or access restrictions.</li>
          <li>Contains credentials, authentication tokens, private keys, or other highly sensitive information belonging to another person without authorization.</li>
          <li>Facilitates fraud, phishing, impersonation, harassment, or other unlawful activity.</li>
          <li>Contains content that you do not have the legal right to share.</li>
        </ul>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">3. User Responsibility</h2>
        <p className="mb-4">You are responsible for the content you submit to PasteDrop and for ensuring that you have the necessary rights and permissions to share it.</p>
        <p className="mb-4">Do not use PasteDrop as a permanent backup or archival service.</p>
        <p className="mb-4">Users should avoid storing highly sensitive information unless they understand the risks associated with sharing a temporary web link.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">4. Temporary Content</h2>
        <p className="mb-4">PasteDrop is designed for temporary sharing.</p>
        <p className="mb-4">Pastes may automatically become unavailable when:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>Their expiration period is reached.</li>
          <li>Their configured view limit is exhausted.</li>
          <li>The paste is otherwise removed or disabled by the service.</li>
        </ul>
        <p className="mb-4">Once a paste expires or reaches its configured view limit, it may no longer be accessible.</p>
        <p className="mb-4">PasteDrop does not guarantee that a paste will remain available for any particular period.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">5. View Limits</h2>
        <p className="mb-4">PasteDrop may allow users to configure a maximum number of views for a paste.</p>
        <p className="mb-4">When the configured number of views has been reached, the paste may become permanently unavailable.</p>
        <p className="mb-4">A &quot;Burn after reading&quot; paste is intended to become unavailable after its configured single view.</p>
        <p className="mb-4">Users should not rely on view limits as a guarantee against screenshots, copying, browser caching outside the service, screen recording, or other methods of reproducing content.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">6. Password-Protected Pastes</h2>
        <p className="mb-4">Users may optionally protect a paste with a password.</p>
        <p className="mb-4">Users are responsible for choosing an appropriate password and sharing it securely.</p>
        <p className="mb-4">PasteDrop cannot guarantee that a password will remain secret if a user voluntarily shares it with another person.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">7. Privacy</h2>
        <p className="mb-4">PasteDrop is designed to provide temporary and private text sharing.</p>
        <p className="mb-4">Paste URLs should be treated as confidential when the content is sensitive.</p>
        <p className="mb-4">Users are responsible for deciding whether PasteDrop is appropriate for the information they intend to share.</p>
        <p className="mb-4">For information about how information is handled, please see the Privacy Policy.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">8. Prohibited Attempts to Abuse the Service</h2>
        <p className="mb-4">You must not:</p>
        <ul className="list-disc pl-6 mb-4 space-y-2">
          <li>Attempt to overload or disrupt PasteDrop.</li>
          <li>Perform automated abuse or excessive request flooding.</li>
          <li>Attempt to circumvent rate limits.</li>
          <li>Attempt unauthorized access to other users' pastes.</li>
          <li>Attempt to exploit vulnerabilities.</li>
          <li>Probe or attack the underlying infrastructure.</li>
          <li>Use PasteDrop as part of a botnet, spam operation, phishing campaign, or malicious automation.</li>
        </ul>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">9. Service Availability</h2>
        <p className="mb-4">PasteDrop is provided on an &quot;as available&quot; basis.</p>
        <p className="mb-4">We do not guarantee uninterrupted availability, zero downtime, or that every paste will remain accessible for its entire configured lifetime.</p>
        <p className="mb-4">The service may be temporarily unavailable because of maintenance, infrastructure issues, security incidents, provider outages, or other circumstances outside our control.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">10. Content Removal</h2>
        <p className="mb-4">PasteDrop may remove, restrict, or disable content that violates these Terms of Service or applicable law.</p>
        <p className="mb-4">We may also take action against activity that threatens the security, reliability, or availability of the service.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">11. No Warranty</h2>
        <p className="mb-4">PasteDrop is provided without warranties of any kind to the extent permitted by applicable law.</p>
        <p className="mb-4">We do not guarantee that the service will always be secure, error-free, uninterrupted, or suitable for every particular purpose.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">12. Limitation of Liability</h2>
        <p className="mb-4">To the maximum extent permitted by applicable law, PasteDrop and its operators will not be responsible for indirect, incidental, special, consequential, or other damages resulting from use of or inability to use the service.</p>
        <p className="mb-4">Nothing in these Terms is intended to exclude liability that cannot legally be excluded.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">13. Changes to These Terms</h2>
        <p className="mb-4">These Terms may be updated from time to time.</p>
        <p className="mb-4">When significant changes are made, the updated version will be published on this page with a new &quot;Last updated&quot; date.</p>
        <p className="mb-4">Continued use of PasteDrop after changes become effective constitutes acceptance of the updated Terms to the extent permitted by law.</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">14. Contact</h2>
        <p className="mb-4">For questions regarding these Terms of Service, contact:</p>
        <p className="mb-4 font-mono text-sm">[YOUR SUPPORT EMAIL]</p>

        <h2 className="text-xl font-semibold text-gray-900 mt-10 mb-4">15. Governing Law</h2>
        <p className="mb-8">[Governing law and jurisdiction to be specified by the service operator.]</p>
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
