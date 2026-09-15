# Domain Setup & Launch Checklist

This guide provides the exact sequence of manual steps to transition PasteDrop from the Cloudflare `workers.dev` subdomain to your custom production domain. 

### Before Domain Purchase
- [x] Security audit completed
- [x] Automated tests (47/47 passing)
- [x] Frontend built cleanly
- [x] Chrome Extension built cleanly
- [x] Staging smoke tests passed
- [x] Staging load testing completed
- [x] Configuration checked (no hardcoded URLs)
- [x] No production secrets exposed

---

### After Domain Purchase

**1. Add domain to Cloudflare**
- Purchase your domain and log into the Cloudflare Dashboard.
- Add the domain to your Cloudflare account and update your registrar's nameservers.
- Verify that Cloudflare shows the domain as "Active".

**2. Connect Worker Custom Domain**
- Go to **Workers & Pages** -> click the `pastedrop` production worker.
- Navigate to the **Triggers** tab -> **Custom Domains**.
- Click **Add Custom Domain** and enter your new domain (e.g., `pastedrop.com` and `www.pastedrop.com`). Cloudflare will automatically provision SSL certificates.

**3. Update VITE_EXTENSION_API_BASE_URL**
- Open the `.env.production` file in your repository.
- Update the value to your new domain:
  ```env
  VITE_EXTENSION_API_BASE_URL=https://pastedrop.com
  ```

**4. Deploy Frontend**
- Open your terminal and run:
  ```bash
  npm run deploy
  ```
  *(This rebuilds the React frontend using the new domain for QR codes/links and uploads it to Cloudflare).*

**5. Build Chrome Extension**
- Run:
  ```bash
  npm run build:extension
  ```
  *(This creates the final ZIP-ready folder in `dist-extension/`, injecting the correct `host_permissions` into `manifest.json`).*

**6. Manual Verification Check**
- [ ] Visit `https://pastedrop.com` in your browser.
- [ ] Create a paste (Verify POST `/api/pastes` works).
- [ ] Read the paste (Verify GET `/api/pastes/:id` works).
- [ ] Create a password-protected paste & unlock it.
- [ ] Create a `max_views=1` paste and verify the second load fails.
- [ ] Create a `10m` expiration paste and wait to verify it expires.
- [ ] Scan the generated QR code with your phone.
- [ ] Load the Chrome Extension (unpacked) in `chrome://extensions` and verify it connects to the new domain.

---

### Public Launch Security (WAF)

**7. Configure WAF Rate Limiting**
Before pushing large amounts of public traffic, you MUST manually create these Free-tier Web Application Firewall rules in the Cloudflare Dashboard (**Security** > **WAF** > **Rate Limiting rules**):

*   **Rule 1: Create Protection**
    *   **If:** URI Path equals `/api/pastes` AND Method equals `POST`
    *   **Action:** Block / Rate Limit
    *   **Rate:** 10 requests per 1 minute per IP.
*   **Rule 2: Unlock Protection**
    *   **If:** URI Path contains `/unlock` AND Method equals `POST`
    *   **Action:** Block / Rate Limit
    *   **Rate:** 5 requests per 1 minute per IP.

**8. Run Production Smoke Test**
- Follow the instructions in `docs/PRODUCTION_READINESS.md` to safely verify production.

**9. Go Live & Monitor Traffic**
- Share the link!
- Monitor Cloudflare Worker requests and D1 Reads/Writes in the dashboard.
- Increase traffic gradually.
