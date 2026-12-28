import {
  AuthenticationRequiredError,
  BranchMovedError,
  ContentNotTextError,
  ForbiddenError,
  ForgeApiError,
  ForgeError,
  ForgeNetworkError,
  ForgeTimeoutError,
  InsufficientScopeError,
  MergeBlockedError,
  MergeConflictError,
  MergeMethodRequiredError,
  NotFoundError,
  RateLimitedError,
  ReadOnlyError,
  StreamClosedError,
  TokenRevokedError,
  UnknownForgeError,
  UnresolvedThreadError,
  UnsupportedOperationError,
  WebhookVerificationError,
} from "forges"

/**
 * Map of `ForgeError` subclass names to constructors, verified by tests against all error exports in
 * `forges`. Keyed by property name because minifiers rename classes, which changes `Class.name`.
 */
export const ERRORS: Map<string, new (...args: never[]) => Error> = new Map(
  Object.entries({
    AuthenticationRequiredError,
    BranchMovedError,
    ContentNotTextError,
    ForbiddenError,
    ForgeApiError,
    ForgeError,
    ForgeNetworkError,
    ForgeTimeoutError,
    InsufficientScopeError,
    MergeBlockedError,
    MergeConflictError,
    MergeMethodRequiredError,
    NotFoundError,
    RateLimitedError,
    ReadOnlyError,
    StreamClosedError,
    TokenRevokedError,
    UnknownForgeError,
    UnresolvedThreadError,
    UnsupportedOperationError,
    WebhookVerificationError,
  }),
)
