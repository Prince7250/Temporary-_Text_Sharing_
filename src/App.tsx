import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { Header } from './components/Header';
import { Footer } from './components/Footer';
import { HomePage } from './pages/HomePage';
import { ViewPage } from './pages/ViewPage';
import { ErrorState } from './components/ErrorState';

export default function App() {
  return (
    <BrowserRouter>
      <div className="flex flex-col h-full w-full bg-white text-gray-900">
        <Header />
        <main className="flex-1 flex flex-col overflow-hidden">
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/:id" element={<ViewPage />} />
            <Route
              path="*"
              element={
                <div className="flex-1 overflow-auto p-4">
                  <ErrorState
                    title="Page not found"
                    message="The page you are looking for does not exist."
                  />
                </div>
              }
            />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}
