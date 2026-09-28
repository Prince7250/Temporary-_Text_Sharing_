export const GA_MEASUREMENT_ID = import.meta.env.VITE_GA_MEASUREMENT_ID;

// Initialize GA4
export const initGA = () => {
  if (!GA_MEASUREMENT_ID || typeof window === 'undefined') return;
  if ((window as any).dataLayer) return; // Already initialized

  const script = document.createElement('script');
  script.src = `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`;
  script.async = true;
  document.head.appendChild(script);

  (window as any).dataLayer = (window as any).dataLayer || [];
  function gtag(...args: any[]) {
    (window as any).dataLayer.push(arguments);
  }
  (window as any).gtag = gtag;

  gtag('js', new Date());

  // Disable automatic page views so we can handle them safely via SPA routing
  gtag('config', GA_MEASUREMENT_ID, {
    send_page_view: false,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
  });
};

// Safe page view tracking that sanitizes paste URLs
export const trackPageView = (path: string) => {
  if (!GA_MEASUREMENT_ID || typeof window === 'undefined' || !(window as any).gtag) return;

  // Exact whitelist of pages to track completely
  const allowedPaths = ['/', '/faq', '/terms', '/privacy'];
  
  // If the path is not in the whitelist, assume it's a paste or dynamic route.
  // We sanitize dynamic routes to '/paste' to avoid leaking paste IDs.
  const safePath = allowedPaths.includes(path) ? path : '/paste';

  (window as any).gtag('event', 'page_view', {
    page_path: safePath
  });
};

// Generic safe event tracking
export const trackEvent = (eventName: string, params?: Record<string, any>) => {
  if (!GA_MEASUREMENT_ID || typeof window === 'undefined' || !(window as any).gtag) return;
  
  // Explicitly ensure we never send any text, content, passwords, or IDs.
  // The caller must ensure params are safe, but we'll add a safety fallback just in case.
  const safeParams = { ...params };
  delete safeParams.text;
  delete safeParams.content;
  delete safeParams.password;
  delete safeParams.id;
  delete safeParams.pasteId;

  (window as any).gtag('event', eventName, safeParams);
};
