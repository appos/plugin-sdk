/**
 * Compile-time coverage for the synchronous fn-147.6 file-row annotation
 * contract. `@ts-expect-error` lines must remain errors or this fixture fails.
 */

import type {
  FileRowAnnotationOptions,
  FileRowAnnotationResult,
  PluginFileDescriptor,
  UIAPI,
} from "../index";

declare const ui: UIAPI;
declare const file: PluginFileDescriptor;

// Every documented result variant is accepted.
const validResults: FileRowAnnotationResult[] = [
  undefined,
  null,
  false,
  "",
  true,
  "M",
  7,
  {},
  { icon: "pencil.circle.fill" },
  { badge: "M", color: "orange", tooltip: "Modified" },
];

for (const result of validResults) {
  ui.registerFileRowAnnotation("valid", { handler: () => result });
}

// Ordinary structural typing is intentional: inferred callback returns and
// aliased objects may carry data the host will ignore.
ui.registerFileRowAnnotation("inferred-extra", {
  handler: () => ({ badge: "M", source: "git" }),
});
const aliasedExtra = { badge: "A", source: "index" };
const structurallyAssignable: FileRowAnnotationResult = aliasedExtra;
void structurallyAssignable;

// Directly checked object literals still receive TypeScript's standard
// excess-property diagnostics.
const directAnnotated: FileRowAnnotationResult = {
  badge: "M",
  // @ts-expect-error unknown direct-literal key
  source: "git",
};
void directAnnotated;

const directSatisfies = {
  badge: "M",
  // @ts-expect-error unknown key under `satisfies`
  source: "git",
} satisfies FileRowAnnotationResult;
void directSatisfies;

const explicitlyTypedHandler: FileRowAnnotationOptions = {
  handler: (_descriptor): FileRowAnnotationResult => ({
    badge: "M",
    // @ts-expect-error explicit result annotation checks this literal
    source: "git",
  }),
};
void explicitlyTypedHandler;

// Async, Promise, and custom thenable returns are rejected.
ui.registerFileRowAnnotation("async", {
  // @ts-expect-error annotation handlers must be synchronous
  handler: async () => ({ badge: "M" }),
});

ui.registerFileRowAnnotation("promise", {
  // @ts-expect-error Promise results are unsupported
  handler: () => Promise.resolve({ badge: "M" }),
});

declare const promiseLike: PromiseLike<FileRowAnnotationResult>;
ui.registerFileRowAnnotation("thenable", {
  // @ts-expect-error custom PromiseLike results are unsupported
  handler: () => promiseLike,
});

const hybridThenable = { badge: "M", then(_resolve: (value: unknown) => void) {} };
ui.registerFileRowAnnotation("hybrid-thenable", {
  // @ts-expect-error annotation-shaped callable thenables are unsupported
  handler: () => hybridThenable,
});

const nonCallableThen = { badge: "M", then: "metadata" };
ui.registerFileRowAnnotation("reserved-then-key", {
  // @ts-expect-error the static contract reserves `then`, even when non-callable
  handler: () => nonCallableThen,
});

ui.registerFileRowAnnotation("wrong-fields", {
  // @ts-expect-error annotation object fields have string values
  handler: () => ({ badge: 1, tooltip: false }),
});

// The descriptor remains strongly typed at the callback boundary.
ui.registerFileRowAnnotation("descriptor", {
  handler: (descriptor) => descriptor.name === file.name,
});
