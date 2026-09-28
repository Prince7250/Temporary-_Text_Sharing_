import { useEffect } from 'react';
import { APP_CONFIG } from '../config/app';

interface SEOProps {
  title?: string;
  exactTitle?: boolean;
  description?: string;
  canonicalPath?: string;
}

export function useSEO({ title, exactTitle, description, canonicalPath }: SEOProps) {
  useEffect(() => {
    // Title  
    if (title) {
      document.title = exactTitle ? title : `${title} - ${APP_CONFIG.name}`;
    }

    // Description
    if (description) {
      let metaDesc = document.querySelector('meta[name="description"]');
      if (metaDesc) {
        metaDesc.setAttribute('content', description);
      }
    }

    // Canonical
    if (canonicalPath !== undefined) {
      let linkCanonical = document.querySelector('link[rel="canonical"]');
      if (!linkCanonical) {
        linkCanonical = document.createElement('link');
        linkCanonical.setAttribute('rel', 'canonical');
        document.head.appendChild(linkCanonical);
      }
      linkCanonical.setAttribute('href', `https://txtli.in${canonicalPath}`);
    }

    // Cleanup not strictly necessary for SPA simple transitions where we reset things, 
    // but better to reset title on unmount if it was just a temporary route? 
    // Actually, setting it directly is fine for this lightweight approach.
  }, [title, description, canonicalPath]);
}
