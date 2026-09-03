import { useParams } from 'react-router-dom';
import { useFetchPaste } from '../hooks/useFetchPaste';
import { PasteViewer } from '../components/PasteViewer';
import { ErrorState } from '../components/ErrorState';
import { APP_CONFIG } from '../config/app';

export function ViewPage() {
  const { id } = useParams<{ id: string }>();

  if (!id) {
    return (
      <ErrorState
        title="Text not found"
        message="No paste ID was provided."
      />
    );
  }

  return <ViewPageContent id={id} />;
}

function ViewPageContent({ id }: { id: string }) {
  const state = useFetchPaste(id);

  // Update page title
  if (state.status === 'success') {
    document.title = `Shared Text — ${APP_CONFIG.name}`;
  } else if (state.status === 'expired') {
    document.title = `Expired — ${APP_CONFIG.name}`;
  } else if (state.status === 'not-found') {
    document.title = `Not Found — ${APP_CONFIG.name}`;
  }

  if (state.status === 'loading') {
    return (
      <div className="flex flex-1 items-center justify-center bg-white p-4">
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

  if (state.status === 'expired' || state.status === 'not-found' || state.status === 'error') {
    const titles = {
      'expired': 'This text has expired',
      'not-found': 'Text not found',
      'error': 'Something went wrong'
    };
    const messages = {
      'expired': 'The content is no longer available.',
      'not-found': 'This text could not be found.',
      'error': state.status === 'error' ? state.message : 'An error occurred.'
    };
    
    return (
      <div className="flex flex-1 items-center justify-center bg-white p-4">
         <ErrorState title={titles[state.status]} message={messages[state.status]} />
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 w-full bg-white overflow-hidden">
      <PasteViewer
        content={state.paste.content}
        createdAt={state.paste.createdAt}
        expiresAt={state.paste.expiresAt}
      />
    </div>
  );
}
