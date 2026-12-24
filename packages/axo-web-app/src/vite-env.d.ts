/// <reference types="vite/client" />

/** Which build of the web app this is: the short commit it was built from (set by the site's Vite config). */
declare const __AXO_WEB_BUILD__: string;
/** The exact commit this site build is from, matching /api/health's build (set by the site's Vite config). */
declare const __AXO_BUILD__: string | undefined;
