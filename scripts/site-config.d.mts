export declare const TRY_MAX_DURATION_S: number;
export declare const SITE_HEADERS: Record<"X-Content-Type-Options" | "Referrer-Policy" | "Content-Security-Policy" | "X-Frame-Options", string>;
export declare const vercelConfig: {
  cleanUrls: boolean;
  functions: { "api/try.js": { maxDuration: number } };
  headers: { source: string; headers: { key: string; value: string }[] }[];
};
