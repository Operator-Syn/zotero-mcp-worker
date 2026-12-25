/**
 * What a host app must give the core: the variables it reads and the object store it keeps copies in.
 *
 * Nothing here comes from Cloudflare's generated `worker-configuration.d.ts`, so a Bun or Node host can
 * satisfy it with plain objects. A Worker's own `Env` satisfies it structurally: its `PDF_BUCKET` is an
 * `R2Bucket`, which has every method `ObjectStore` names.
 */

/** Metadata the core writes beside a stored copy and reads back. */
export interface StoredObject {
  key: string;
  size: number;
  /** When the store accepted the object; retention is measured from this and from nothing a caller can write. */
  uploaded: Date;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

/** A stored object whose bytes can be read. */
export interface StoredObjectBody extends StoredObject {
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The subset of an R2 bucket the core uses, and so the whole of what a host's storage must offer. */
export interface ObjectStore {
  head(key: string): Promise<StoredObject | null>;
  get(key: string): Promise<StoredObjectBody | null>;
  put(
    key: string,
    value: Uint8Array,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
}

/** The variables the core reads. Every one but the key and the store may be absent; the code says what each default is. */
export interface McpCoreEnv {
  /** The Zotero key of the single-tenant path. A tenant request carries its own key in a `ZoteroAccess`. */
  ZOTERO_API_KEY: string;
  /** `group` or `user`: the default library when a tool call names none. */
  ZOTERO_LIBRARY_TYPE?: string;
  ZOTERO_LIBRARY_ID?: string;
  /** The account's own id, for a `user` default when the key cannot be asked. */
  ZOTERO_USER_ID?: string;
  /** `"false"` switches every write tool off. Anything else, or absent, leaves writes on. */
  ZOTERO_WRITE_ENABLED?: string;
  /** Parallel upstream writes. A missing or invalid value falls back to the code's own default. */
  ZOTERO_MAX_CONCURRENCY?: string;
  /** Citation style when a call names none. */
  DEFAULT_STYLE?: string;
  /** The page renderer. Both are needed for `zotero_pdf_pages`; without them it reports rendering as not configured. */
  RENDER_URL?: string;
  RENDER_TOKEN?: string;
  /** Where `zotero_download_pdf` and `zotero_pdf_pages` keep copies. */
  PDF_BUCKET: ObjectStore;
}

/**
 * A made download link: the URL, and how many minutes it stays valid, which the tool's text tells the client.
 */
export interface DownloadLink {
  url: string;
  validMinutes: number;
}

/**
 * Things only a host can do. All optional: a host that supplies none gets a core that works and simply
 * attaches no download link.
 */
export interface McpHost {
  /**
   * A sentence about the host's own limits, for a client to read: what a call costs, how fast it refills. The core
   * says what its tools do and nothing about any deployment's pacing, so a host that meters its callers supplies the
   * wording and a host that does not (a self-hosted server) supplies none and shows none. It is appended to the
   * descriptions of the tools whose cost it changes and to the server instructions, in `tools/list`, `server/discover`
   * and `initialize` alike. Plain text, trimmed and cut at 1,000 characters; blank means none.
   */
  pacingNote?: string;
  /**
   * Make a URL for one stored copy, for clients that will not pass an embedded file to the model. Called for
   * tenant requests only, after the copy is stored. Return null, never throw, when no link can be made: a
   * missing link never fails the download.
   */
  createDownloadLink?(copy: { tenantId: string; objectKey: string; filename: string }): Promise<DownloadLink | null>;
  /**
   * Refresh the render admission a request holds before each tool entry in a batch. Called only by a host
   * that reserves render leases (the hosted Worker); a self-hosted host omits it. Return false when a lease
   * was already reclaimed, or throw when it could not be refreshed; the core then refuses the remaining
   * batch entries without dispatching them.
   */
  renewLease?(): Promise<boolean>;
}
