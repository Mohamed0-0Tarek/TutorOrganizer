import { NetworkOnly, Serwist } from "serwist";
import { defaultCache } from "@serwist/next/worker";

interface SwScope {
  __SW_MANIFEST?: Array<{ url: string; revision: string | null }>;
}

const scope = self as unknown as SwScope;

const serwist = new Serwist({
  precacheEntries: scope.__SW_MANIFEST ?? [],
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    // Keep API routes and Firebase/Auth traffic strictly network-only before
    // defaultCache's catch-all NetworkFirst/sameOrigin rules can match them.
    {
      matcher: ({ url }) => url.pathname.startsWith("/api/"),
      handler: new NetworkOnly(),
    },
    {
      matcher: ({ url }) =>
        !/(?:fonts\.googleapis\.com|fonts\.gstatic\.com)/.test(url.hostname) &&
        /(?:googleapis|firebase|identitytoolkit|securetoken)/.test(
          url.hostname,
        ),
      handler: new NetworkOnly(),
    },
    ...defaultCache,
  ],
  fallbacks: {
    entries: [
      {
        url: "/offline",
        matcher: ({ request }) => request.mode === "navigate",
      },
    ],
  },
});

serwist.addEventListeners();
