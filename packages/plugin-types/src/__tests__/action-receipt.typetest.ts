/** Compile-time coverage for the signed Alpha action receipt envelope. */

import type { ActionReceipt, InvocationSource } from "../index";

declare const receipt: ActionReceipt;

const source: InvocationSource = receipt.source;
const startedAt: string = receipt.startedAt;
const completedAt: string = receipt.completedAt;

if (receipt.result.kind === "failed") {
  const error: string = receipt.result.error;
  void error;
}

// @ts-expect-error The host receipt no longer exposes the legacy outcome field.
const legacyOutcome: string = receipt.outcome;

void source;
void startedAt;
void completedAt;
void legacyOutcome;
