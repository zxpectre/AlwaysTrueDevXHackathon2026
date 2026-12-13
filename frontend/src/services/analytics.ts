// Google Analytics 4, only when GA_TOKEN is configured. Without a token
// nothing is loaded and no request reaches Google. Only these events are
// sent, with no address, amount, hash or link.
export const ANALYTICS_EVENTS = ["wallet_created", "card_written", "payment_started", "payment_completed", "refund_completed"] as const;
export type AnalyticsEvent = (typeof ANALYTICS_EVENTS)[number];

type Gtag = (...args: unknown[]) => void;
declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: Gtag;
  }
}

let enabled = false;

/** Load gtag.js for `token` (no-op when empty). Returns whether analytics is on. */
export function initAnalytics(token: string, doc: Document = document): boolean {
  if (!token || enabled) return enabled;
  if (!/^G-[A-Z0-9]+$/.test(token)) return false;
  const script = doc.createElement("script");
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(token)}`;
  doc.head.appendChild(script);
  window.dataLayer = window.dataLayer ?? [];
  window.gtag = function gtag() {
    // gtag expects the `arguments` object itself.
    // eslint-disable-next-line prefer-rest-params
    window.dataLayer!.push(arguments);
  };
  window.gtag("js", new Date());
  window.gtag("config", token, { anonymize_ip: true, send_page_view: true });
  enabled = true;
  return true;
}

/** Send one of the allowed events, without parameters. */
export function track(event: AnalyticsEvent): void {
  if (enabled && ANALYTICS_EVENTS.includes(event)) window.gtag?.("event", event);
}

