import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useSEO } from '../hooks/useSEO';

function FAQItem({ question, answer, isOpen, onToggle }: { question: string; answer: React.ReactNode; isOpen: boolean; onToggle: () => void }) {
  return (
    <div className="border-b border-gray-100 last:border-0">
      <button
        className="flex w-full items-center justify-between py-5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-sm"
        onClick={onToggle}
        aria-expanded={isOpen}
      >
        <h2 className="text-base font-semibold text-gray-900">{question}</h2>
        <svg
          className={`h-5 w-5 text-gray-500 transition-transform duration-200 flex-shrink-0 ml-4 ${
            isOpen ? 'rotate-180' : ''
          }`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      <div
        className={`overflow-hidden transition-all duration-200 ${
          isOpen ? 'max-h-96 opacity-100 pb-5' : 'max-h-0 opacity-0'
        }`}
      >
        <div className="text-sm text-slate-500 space-y-3 pr-8">{answer}</div>
      </div>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"What is Txtli?","acceptedAnswer":{"@type":"Answer","text":"Txtli is a temporary text-sharing service that lets users create a private link to share text instantly."}},{"@type":"Question","name":"Do I need an account?","acceptedAnswer":{"@type":"Answer","text":"No. Txtli is completely anonymous and does not require an account to create or view pastes."}},{"@type":"Question","name":"How does sharing work?","acceptedAnswer":{"@type":"Answer","text":"1. Enter or paste your text into the editor. 2. Select your desired expiration time and optional view limits or password. 3. Click Create Link. 4. Share the generated URL with your recipient. Anyone with the URL (and password, if set) can view the text until it expires."}},{"@type":"Question","name":"How long are pastes available?","acceptedAnswer":{"@type":"Answer","text":"You can choose an expiration period ranging from 10 minutes up to 30 days, or choose Never. Once the time is reached, the paste becomes immediately inaccessible."}},{"@type":"Question","name":"What happens when a paste expires?","acceptedAnswer":{"@type":"Answer","text":"The application immediately blocks access to the paste, returning an error that it is no longer available. A scheduled automated system periodically deletes expired records from our database permanently."}},{"@type":"Question","name":"What is a View Limit?","acceptedAnswer":{"@type":"Answer","text":"You can limit how many times a paste can be successfully viewed (e.g., 5, 10, or 100 views). Once the limit is reached, the link becomes permanently inactive."}},{"@type":"Question","name":"What does 'Burn after reading' mean?","acceptedAnswer":{"@type":"Answer","text":"This sets the view limit to exactly 1. The paste is available for one successful view, after which it instantly becomes permanently inaccessible."}},{"@type":"Question","name":"Can I protect a paste with a password?","acceptedAnswer":{"@type":"Answer","text":"Yes. You can optionally set a password. The recipient must enter this exact password before the server will release the text content to them."}},{"@type":"Question","name":"Are passwords stored securely?","acceptedAnswer":{"@type":"Answer","text":"We never store your password in plain text. Instead, we generate a unique cryptographic salt and store a heavily hashed version (using PBKDF2) to verify access, ensuring your password cannot be easily reversed."}},{"@type":"Question","name":"Does a wrong password attempt consume a view?","acceptedAnswer":{"@type":"Answer","text":"No. View limits are only consumed when the correct password is provided and the paste content is successfully released to the viewer."}},{"@type":"Question","name":"Are pastes private / end-to-end encrypted?","acceptedAnswer":{"@type":"Answer","text":"Pastes are private in the sense that they are unlisted—only people with the exact, randomly generated link can access them. However, they are not end-to-end encrypted. The text is stored securely on our infrastructure but is accessible to the application server in order to serve it to viewers."}},{"@type":"Question","name":"Can I edit or manually delete a paste?","acceptedAnswer":{"@type":"Answer","text":"No. Because Txtli requires no accounts, there is no way to verify ownership of a paste after it is created. Therefore, pastes cannot be edited or manually deleted. They will automatically become inaccessible based on the expiration or view limits you set."}},{"@type":"Question","name":"Can I recover an expired or depleted paste?","acceptedAnswer":{"@type":"Answer","text":"No. Once a paste expires or its view limit is exhausted, it becomes permanently inaccessible and cannot be recovered."}},{"@type":"Question","name":"Does Txtli use tracking analytics?","acceptedAnswer":{"@type":"Answer","text":"We use a privacy-focused configuration of Google Analytics 4 to track basic aggregated usage metrics (like how many pastes are created). We strictly enforce data redaction—your raw text, passwords, paste IDs, and specific paste URLs are never tracked or sent to Google. We do not use advertising cookies, third-party behavioral tracking, or personalized ad services."}},{"@type":"Question","name":"Does Txtli have a Chrome extension?","acceptedAnswer":{"@type":"Answer","text":"Yes, we are developing a Chrome extension to let you quickly share text directly from your browser. (Status: Coming soon)."}},{"@type":"Question","name":"Can I share sensitive information?","acceptedAnswer":{"@type":"Answer","text":"You should always exercise caution. While we use industry-standard security and unguessable links, Txtli is designed for simple, temporary sharing—not as an ultra-secure vault for highly classified or sensitive personal information."}},{"@type":"Question","name":"How can I contact support?","acceptedAnswer":{"@type":"Answer","text":"For questions or reports, please contact: support@txtli.in"}}]}) }} />
    </div>
  );
}

export function FAQPage() {
  useSEO({
    title: 'FAQ',
    description: 'Frequently Asked Questions about Txtli - the simple, secure temporary text sharing service.',
    canonicalPath: '/faq'
  });

  const [openIndex, setOpenIndex] = useState<number | null>(null);

  const toggle = (index: number) => {
    setOpenIndex(openIndex === index ? null : index);
  };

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

      <div className="mb-10">
        <h1 className="text-3xl font-bold text-gray-900 tracking-tight mb-2">Frequently Asked Questions</h1>
        <p className="text-sm text-slate-500">Everything you need to know about sharing text securely with Txtli.</p>
      </div>

      <div className="border-t border-gray-100">
        <FAQItem
          isOpen={openIndex === 0}
          onToggle={() => toggle(0)}
          question="What is Txtli?"
          answer={<p>Txtli is a temporary text-sharing service that lets users create a private link to share text instantly.</p>}
        />
        <FAQItem
          isOpen={openIndex === 1}
          onToggle={() => toggle(1)}
          question="Do I need an account?"
          answer={<p>No. Txtli is completely anonymous and does not require an account to create or view pastes.</p>}
        />
        <FAQItem
          isOpen={openIndex === 2}
          onToggle={() => toggle(2)}
          question="How does sharing work?"
          answer={
            <ol className="list-decimal pl-5 mt-2 space-y-1">
              <li>Enter or paste your text into the editor.</li>
              <li>Select your desired expiration time and optional view limits or password.</li>
              <li>Click &quot;Create Link&quot;.</li>
              <li>Share the generated URL with your recipient. Anyone with the URL (and password, if set) can view the text until it expires.</li>
            </ol>
          }
        />
        <FAQItem
          isOpen={openIndex === 3}
          onToggle={() => toggle(3)}
          question="How long are pastes available?"
          answer={<p>You can choose an expiration period ranging from 10 minutes up to 30 days, or choose &quot;Never&quot;. Once the time is reached, the paste becomes immediately inaccessible.</p>}
        />
        <FAQItem
          isOpen={openIndex === 4}
          onToggle={() => toggle(4)}
          question="What happens when a paste expires?"
          answer={<p>The application immediately blocks access to the paste, returning an error that it is no longer available. A scheduled automated system periodically deletes expired records from our database permanently.</p>}
        />
        <FAQItem
          isOpen={openIndex === 5}
          onToggle={() => toggle(5)}
          question="What is a View Limit?"
          answer={
            <>
              <p>You can limit how many times a paste can be successfully viewed (e.g., 5, 10, or 100 views). Once the limit is reached, the link becomes permanently inactive.</p>
            </>
          }
        />
        <FAQItem
          isOpen={openIndex === 6}
          onToggle={() => toggle(6)}
          question="What does 'Burn after reading' mean?"
          answer={<p>This sets the view limit to exactly 1. The paste is available for one successful view, after which it instantly becomes permanently inaccessible.</p>}
        />
        <FAQItem
          isOpen={openIndex === 7}
          onToggle={() => toggle(7)}
          question="Can I protect a paste with a password?"
          answer={<p>Yes. You can optionally set a password. The recipient must enter this exact password before the server will release the text content to them.</p>}
        />
        <FAQItem
          isOpen={openIndex === 8}
          onToggle={() => toggle(8)}
          question="Are passwords stored securely?"
          answer={<p>We never store your password in plain text. Instead, we generate a unique cryptographic salt and store a heavily hashed version (using PBKDF2) to verify access, ensuring your password cannot be easily reversed.</p>}
        />
        <FAQItem
          isOpen={openIndex === 9}
          onToggle={() => toggle(9)}
          question="Does a wrong password attempt consume a view?"
          answer={<p>No. View limits are only consumed when the correct password is provided and the paste content is successfully released to the viewer.</p>}
        />
        <FAQItem
          isOpen={openIndex === 10}
          onToggle={() => toggle(10)}
          question="Are pastes private / end-to-end encrypted?"
          answer={<p>Pastes are private in the sense that they are unlisted�only people with the exact, randomly generated link can access them. However, they are <strong>not</strong> end-to-end encrypted. The text is stored securely on our infrastructure but is accessible to the application server in order to serve it to viewers.</p>}
        />
        <FAQItem
          isOpen={openIndex === 11}
          onToggle={() => toggle(11)}
          question="Can I edit or manually delete a paste?"
          answer={<p>No. Because Txtli requires no accounts, there is no way to verify ownership of a paste after it is created. Therefore, pastes cannot be edited or manually deleted. They will automatically become inaccessible based on the expiration or view limits you set.</p>}
        />
        <FAQItem
          isOpen={openIndex === 12}
          onToggle={() => toggle(12)}
          question="Can I recover an expired or depleted paste?"
          answer={<p>No. Once a paste expires or its view limit is exhausted, it becomes permanently inaccessible and cannot be recovered.</p>}
        />
        <FAQItem
          isOpen={openIndex === 13}
          onToggle={() => toggle(13)}
          question="Does Txtli use cookies or tracking analytics?"
          answer={<p>No. The Txtli website does not use tracking cookies, advertising cookies, or third-party user analytics.</p>}
        />
        <FAQItem
          isOpen={openIndex === 14}
          onToggle={() => toggle(14)}
          question="Does Txtli have a Chrome extension?"
          answer={<p>Yes, we are developing a Chrome extension to let you quickly share text directly from your browser. (Status: Coming soon).</p>}
        />
        <FAQItem
          isOpen={openIndex === 15}
          onToggle={() => toggle(15)}
          question="Can I share sensitive information?"
          answer={<p>You should always exercise caution. While we use industry-standard security and unguessable links, Txtli is designed for simple, temporary sharing�not as an ultra-secure vault for highly classified or sensitive personal information.</p>}
        />
        <FAQItem
          isOpen={openIndex === 16}
          onToggle={() => toggle(16)}
          question="How can I contact support?"
          answer={<p>For questions or reports, please contact: <a href="mailto:support@txtli.in" className="font-mono text-sm text-blue-600 hover:underline">support@txtli.in</a></p>}
        />
      </div>

      <div className="mt-12 pt-8 border-t border-gray-100 mb-8">
        <Link to="/" className="text-sm font-medium text-blue-600 hover:underline flex items-center gap-1.5 w-fit">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Back to Txtli
        </Link>
      </div>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({
        "@context": "https://schema.org",
        "@type": "FAQPage",
        "mainEntity": [
          {"@type":"Question","name":"What is Txtli?","acceptedAnswer":{"@type":"Answer","text":"Txtli is a temporary text-sharing service that lets users create a private link to share text instantly."}},
          {"@type":"Question","name":"Do I need an account?","acceptedAnswer":{"@type":"Answer","text":"No. Txtli is completely anonymous and does not require an account to create or view pastes."}},
          {"@type":"Question","name":"How does sharing work?","acceptedAnswer":{"@type":"Answer","text":"1. Enter or paste your text into the editor. 2. Select your desired expiration time and optional view limits or password. 3. Click Create Link. 4. Share the generated URL with your recipient. Anyone with the URL (and password, if set) can view the text until it expires."}},
          {"@type":"Question","name":"How long are pastes available?","acceptedAnswer":{"@type":"Answer","text":"You can choose an expiration period ranging from 10 minutes up to 30 days, or choose 'Never'. Once the time is reached, the paste becomes immediately inaccessible."}},
          {"@type":"Question","name":"What happens when a paste expires?","acceptedAnswer":{"@type":"Answer","text":"The application immediately blocks access to the paste, returning an error that it is no longer available. A scheduled automated system periodically deletes expired records from our database permanently."}},
          {"@type":"Question","name":"What is a View Limit?","acceptedAnswer":{"@type":"Answer","text":"You can limit how many times a paste can be successfully viewed (e.g., 5, 10, or 100 views). Once the limit is reached, the link becomes permanently inactive."}},
          {"@type":"Question","name":"What does 'Burn after reading' mean?","acceptedAnswer":{"@type":"Answer","text":"This sets the view limit to exactly 1. The paste is available for one successful view, after which it instantly becomes permanently inaccessible."}},
          {"@type":"Question","name":"Can I protect a paste with a password?","acceptedAnswer":{"@type":"Answer","text":"Yes. You can optionally set a password. The recipient must enter this exact password before the server will release the text content to them."}},
          {"@type":"Question","name":"Are passwords stored securely?","acceptedAnswer":{"@type":"Answer","text":"We never store your password in plain text. Instead, we generate a unique cryptographic salt and store a heavily hashed version (using PBKDF2) to verify access, ensuring your password cannot be easily reversed."}},
          {"@type":"Question","name":"Does a wrong password attempt consume a view?","acceptedAnswer":{"@type":"Answer","text":"No. View limits are only consumed when the correct password is provided and the paste content is successfully released to the viewer."}},
          {"@type":"Question","name":"Are pastes private / end-to-end encrypted?","acceptedAnswer":{"@type":"Answer","text":"Pastes are private in the sense that they are unlisted—only people with the exact, randomly generated link can access them. However, they are not end-to-end encrypted. The text is stored securely on our infrastructure but is accessible to the application server in order to serve it to viewers."}},
          {"@type":"Question","name":"Can I edit or manually delete a paste?","acceptedAnswer":{"@type":"Answer","text":"No. Because Txtli requires no accounts, there is no way to verify ownership of a paste after it is created. Therefore, pastes cannot be edited or manually deleted. They will automatically become inaccessible based on the expiration or view limits you set."}},
          {"@type":"Question","name":"Can I recover an expired or depleted paste?","acceptedAnswer":{"@type":"Answer","text":"No. Once a paste expires or its view limit is exhausted, it becomes permanently inaccessible and cannot be recovered."}},
          {"@type":"Question","name":"Does Txtli use cookies or tracking analytics?","acceptedAnswer":{"@type":"Answer","text":"No. The Txtli website does not use tracking cookies, advertising cookies, or third-party user analytics."}},
          {"@type":"Question","name":"Does Txtli have a Chrome extension?","acceptedAnswer":{"@type":"Answer","text":"Yes, we are developing a Chrome extension to let you quickly share text directly from your browser. (Status: Coming soon)."}},
          {"@type":"Question","name":"Can I share sensitive information?","acceptedAnswer":{"@type":"Answer","text":"You should always exercise caution. While we use industry-standard security and unguessable links, Txtli is designed for simple, temporary sharing—not as an ultra-secure vault for highly classified or sensitive personal information."}},
          {"@type":"Question","name":"How can I contact support?","acceptedAnswer":{"@type":"Answer","text":"For questions or reports, please contact: support@txtli.in"}}
        ]
      }) }} />
    </div>
  );
}
