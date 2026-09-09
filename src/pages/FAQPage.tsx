import { useState } from 'react';
import { Link } from 'react-router-dom';

function FAQItem({ question, answer, isOpen, onToggle }: { question: string; answer: React.ReactNode; isOpen: boolean; onToggle: () => void }) {
  return (
    <div className="border-b border-gray-100 last:border-0">
      <button
        className="flex w-full items-center justify-between py-5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-sm"
        onClick={onToggle}
        aria-expanded={isOpen}
      >
        <span className="text-base font-semibold text-gray-900">{question}</span>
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
    </div>
  );
}

export function FAQPage() {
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
          Back to PasteDrop
        </Link>
      </div>

      <div className="mb-10">
        <h1 className="text-3xl font-bold text-gray-900 tracking-tight mb-2">Frequently Asked Questions</h1>
        <p className="text-sm text-slate-500">Everything you need to know about sharing text securely with PasteDrop.</p>
      </div>

      <div className="border-t border-gray-100">
        <FAQItem
          isOpen={openIndex === 0}
          onToggle={() => toggle(0)}
          question="What is PasteDrop?"
          answer={<p>PasteDrop is a temporary text-sharing service that lets users create a private link to share text without creating an account.</p>}
        />
        <FAQItem
          isOpen={openIndex === 1}
          onToggle={() => toggle(1)}
          question="Do I need an account?"
          answer={<p>No. PasteDrop does not require an account for normal use.</p>}
        />
        <FAQItem
          isOpen={openIndex === 2}
          onToggle={() => toggle(2)}
          question="How long does a paste remain available?"
          answer={<p>Users can select an expiration period when creating a paste. Once the expiration time is reached, the paste is no longer available.</p>}
        />
        <FAQItem
          isOpen={openIndex === 3}
          onToggle={() => toggle(3)}
          question="Can I protect a paste with a password?"
          answer={<p>Users can optionally set a password when creating a paste. The password is required before the protected content can be viewed.</p>}
        />
        <FAQItem
          isOpen={openIndex === 4}
          onToggle={() => toggle(4)}
          question="What is the View Limit feature?"
          answer={
            <>
              <p>Users can limit how many times a paste can be viewed. Available limits include:</p>
              <ul className="list-disc pl-5 mt-2 space-y-1">
                <li>Unlimited</li>
                <li>Burn after reading (1 view)</li>
                <li>5 views</li>
                <li>10 views</li>
                <li>25 views</li>
                <li>50 views</li>
                <li>100 views</li>
              </ul>
            </>
          }
        />
        <FAQItem
          isOpen={openIndex === 5}
          onToggle={() => toggle(5)}
          question='What does "Burn after reading" mean?'
          answer={<p>The paste is available for one successful view and is then automatically unavailable.</p>}
        />
        <FAQItem
          isOpen={openIndex === 6}
          onToggle={() => toggle(6)}
          question="Does opening a protected paste with the wrong password consume a view?"
          answer={<p>No. Failed password attempts do not consume a view.</p>}
        />
        <FAQItem
          isOpen={openIndex === 7}
          onToggle={() => toggle(7)}
          question="Is my paste publicly searchable?"
          answer={<p>PasteDrop does not intentionally index paste content for public search engines.</p>}
        />
        <FAQItem
          isOpen={openIndex === 8}
          onToggle={() => toggle(8)}
          question="Can I recover an expired or deleted paste?"
          answer={<p>No. Once a paste expires or its view limit is exhausted, the content cannot be recovered through PasteDrop.</p>}
        />
        <FAQItem
          isOpen={openIndex === 9}
          onToggle={() => toggle(9)}
          question="Is PasteDrop free to use?"
          answer={<p>PasteDrop is designed for simple temporary text sharing without requiring an account.</p>}
        />
        <FAQItem
          isOpen={openIndex === 10}
          onToggle={() => toggle(10)}
          question="Can I share sensitive information?"
          answer={<p>Users should always exercise caution and should not share highly sensitive information unless they understand the risks. PasteDrop is designed for temporary/private sharing, not as a permanent secure vault.</p>}
        />
        <FAQItem
          isOpen={openIndex === 11}
          onToggle={() => toggle(11)}
          question="What happens if PasteDrop is unavailable?"
          answer={<p>PasteDrop depends on its infrastructure and may occasionally experience maintenance, outages, or temporary service limitations.</p>}
        />
        <FAQItem
          isOpen={openIndex === 12}
          onToggle={() => toggle(12)}
          question="How can I report a problem or abuse?"
          answer={<p>For questions or reports, please contact: <span className="font-mono text-sm">[YOUR SUPPORT EMAIL]</span></p>}
        />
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
