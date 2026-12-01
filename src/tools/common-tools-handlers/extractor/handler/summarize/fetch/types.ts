export interface CachedHtmlResponse {
  finalUrl: string;
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array<ArrayBuffer>;
}

export interface ExtractionFetchContext {
  signal?: AbortSignal;
  /**
   * Exact caption-track URL to skip during an article re-extraction pass so an
   * embedded `<audio>`/`<video>` `<track>` cannot replace a full HTML article.
   */
  blockedTrackUrl?: string;
  /**
   * Per-extraction in-memory cache of the initial HTML response so a Pass 2
   * article re-extraction replays the exact bytes without issuing a second
   * network request to the origin server.
   */
  htmlCache?: Map<string, CachedHtmlResponse>;
}
