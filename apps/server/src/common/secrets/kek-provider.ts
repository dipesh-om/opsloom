/**
 * The KEK port (spec 12.4): wraps and unwraps a workspace's DEK. `KmsKekProvider` in staging and production,
 * `LocalKekProvider` in dev and CI. The AAD (`wb:dek:<workspace_id>:<version>`) binds a wrapped DEK to its workspace and version.
 */
export interface WrappedDek {
  wrapped: Buffer;
  /** The key (version) that wrapped it: the KMS `cryptoKeyVersions/<n>` resource name, or `local:v1`. Stored as `kek_name`. */
  kekName: string;
}

export interface KekProvider {
  readonly kind: 'gcp-kms' | 'local';
  wrap(dek: Buffer, aad: Buffer): Promise<WrappedDek>;
  /** `kekName` is the stored one; the provider refuses a name that belongs to another key. */
  unwrap(wrapped: Buffer, aad: Buffer, kekName: string): Promise<Buffer>;
  /** The name `wrap` would stamp now (KMS: the primary version). A DEK whose `kek_name` differs wants re-wrapping. */
  primaryName(): Promise<string>;
}

export const KEK_PROVIDER = Symbol('KEK_PROVIDER');

/** AAD of a wrapped DEK: bound to the workspace and the DEK version. */
export const dekAad = (workspaceId: string, version: number): Buffer => Buffer.from(`wb:dek:${workspaceId.toLowerCase()}:${version}`, 'utf8');
