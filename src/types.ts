import { AdapterFlags } from "@decaf-ts/core";

/**
 * @description Flags specific to PouchDB repository operations
 * @summary Extends the base repository flags with PouchDB-specific properties.
 * These flags are used to pass additional information during repository operations.
 * @interface PouchFlags
 * @memberOf module:for-pouch
 */
export interface PouchFlags extends AdapterFlags {
  /**
   * @description When true, automatically attach generated named CouchDB indexes
   */
  forceNamedIndexes?: boolean;
  /**
   * @description Fallback strategy for aggregates and `groupBy` queries that cannot be served by a view
   * @summary `"paged"` (the default) runs a bounded paginated Mango document scan; `"error"` throws a `QueryError` before any manual scan occurs.
   * @default "paged"
   */
  aggregateFallback?: "paged" | "error";
  /**
   * @description Maximum number of documents a manual aggregate or groupBy scan may read
   * @summary Defaults to `50000`. Values of `0`, negative values, or `Infinity` disable the guard.
   * @default 50000
   */
  aggregateMaxDocs?: number;
  /**
   * @description Page size used while paging through documents in a manual aggregate or groupBy scan
   * @summary Defaults to `1000`; must be a positive finite number.
   * @default 1000
   */
  aggregatePageSize?: number;
  /**
   * @description Unique identifier for the current user or operation
   */
  UUID: string;
}

/**
 * @description Configuration options for initializing a PouchDB adapter
 * @summary Defines connection credentials, local storage options, database name, and a list of PouchDB plugins to register before client creation.
 * @template
 * @property {string} [user] - Username for remote HTTP/S connections
 * @property {string} [password] - Password for remote HTTP/S connections
 * @property {string} [host] - Host (and optional port) of the remote CouchDB-compatible server
 * @property {("http"|"https")} [protocol] - Network protocol to use when connecting remotely
 * @property {number} [port] - Optional explicit port number; if provided may be part of host instead
 * @property {string} dbName - Database name used in the URL or local path
 * @property {string} [storagePath] - Relative base path for local databases; defaults to {@link DefaultLocalStoragePath}
 * @property {any[]} plugins - List of PouchDB plugins (modules) to register with the client
 * @typeDef PouchConfig
 * @memberOf module:for-pouch
 */
export type PouchConfig = {
  couchUser?: string;
  couchPassword?: string;
  /**
   * @deprecated Use `couchUser` instead.
   */
  user?: string;
  /**
   * @deprecated Use `couchPassword` instead.
   */
  password?: string;
  adminUser?: string;
  adminPassword?: string;
  host?: string;
  protocol?: "http" | "https";
  port?: number;
  dbName: string;
  storagePath?: string;
  plugins: any[];
};
