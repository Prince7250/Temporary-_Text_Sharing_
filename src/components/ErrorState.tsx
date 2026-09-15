import { Link } from 'react-router-dom';

interface ErrorStateProps {
  title: string;
  message: string;
  details?: string[];
}

export function ErrorState({ title, message, details }: ErrorStateProps) {
  return (
    <div className="mx-auto max-w-md py-8 text-center">
      <div className="rounded-lg border border-gray-200 bg-white p-8 shadow-sm">
        <h1 className="text-xl font-semibold text-gray-900">{title}</h1>
        <p className="mt-2 text-sm text-gray-600">{message}</p>
        {details && details.length > 0 && (
          <ul className="mt-4 space-y-1 text-xs text-gray-500">
            {details.map((detail, i) => (
              <li key={i}>{detail}</li>
            ))}
          </ul>
        )}
        <Link
          to="/"
          className="btn-primary mt-6 px-4 py-2 text-sm font-semibold"
        >
          Create Your Own
        </Link>
      </div>
    </div>
  );
}
