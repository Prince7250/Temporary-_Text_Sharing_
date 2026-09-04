import { useParams } from 'react-router-dom';
import { useFetchPaste } from '../hooks/useFetchPaste';
import { PasteViewer } from '../components/PasteViewer';
import { ErrorState } from '../components/ErrorState';
import { PasswordUnlock } from '../components/PasswordUnlock';
import { APP_CONFIG } from '../config/app';
import { HomePage } from './HomePage';
import { creatorStore } from '../lib/creatorStore';

export function ViewPage() {
  const { id } = useParams<{ id: string }>();

  // Intercept if this is the creator who just made this paste
  const currentCreatorState = creatorStore.get();
  if (currentCreatorState && currentCreatorState.id === id) {
    return <HomePage />;
  }

  if (!id) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <ErrorState
          title="Text not found"
          message="No paste ID was provided."
        />
      </div>
    );
  }

  return <ViewPageContent id={id} />;
}

function ViewPageContent({ id }: { id: string }) {
  const { state, unlock } = useFetchPaste(id);

  // Update page title
  if (state.status === 'success') {
    document.title = `Shared Text — ${APP_CONFIG.name}`;
  } else if (state.status === 'expired') {
    document.title = `Expired — ${APP_CONFIG.name}`;
  } else if (state.status === 'not-found') {
    document.title = `Not Found — ${APP_CONFIG.name}`;
  } else if (state.status === 'password-required') {
    document.title = `Password Required — ${APP_CONFIG.name}`;
  }

  if (state.status === 'loading') {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="text-center">
          <svg
            className="mx-auto h-8 w-8 animate-spin text-blue-600"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p className="mt-3 text-sm text-gray-500">Loading...</p>
        </div>
      </div>
    );
  }

  if (state.status === 'password-required') {
    return <PasswordUnlock onUnlock={unlock} />;
  }

  if (state.status === 'expired') {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <ErrorState
          title="This text has expired"
          message="The content is no longer available."
        />
      </div>
    );
  }

  if (state.status === 'not-found') {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <ErrorState
          title="Text not found"
          message="This text could not be found. The link may not exist or may have expired."
        />
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <ErrorState
          title="Something went wrong"
          message={state.message}
        />
      </div>
    );
  }

  return (
    <PasteViewer
      content={state.paste.content}
      createdAt={state.paste.createdAt}
      expiresAt={state.paste.expiresAt}
    />
  );
}
