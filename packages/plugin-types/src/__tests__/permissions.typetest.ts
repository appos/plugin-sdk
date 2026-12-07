/** Compile-time coverage for the signed Alpha entity permission additions. */

import type { CanonicalPermissionScope } from "../index";

const entityContribution: CanonicalPermissionScope = "entities.types.contribute";
const foreignFieldRead: CanonicalPermissionScope = "entities.field.read";

// @ts-expect-error Entity field read is a distinct scope from field attachment.
const attachmentOnly: CanonicalPermissionScope = "entities.field.attach";

void entityContribution;
void foreignFieldRead;
void attachmentOnly;
