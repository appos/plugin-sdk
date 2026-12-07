/** Compile-time coverage for the host-required OAuth manifest reason. */

import type { OAuthProviderDeclaration } from "../index";

const provider: OAuthProviderDeclaration = {
  id: "github",
  scopes: ["repo"],
  reason: "Access GitHub repositories",
};

// @ts-expect-error OAuth provider declarations require a non-optional reason.
const missingReason: OAuthProviderDeclaration = { id: "github", scopes: ["repo"] };

void provider;
void missingReason;
