/**
 * Compile-time coverage for the Alpha webhook listener status contract.
 * This file is not executed. It only needs to type-check.
 */

import type { WebhookAPI, WebhookListenerStatus } from "../index";

declare const webhook: WebhookAPI;

async function readListenerStatus(): Promise<void> {
  const status: WebhookListenerStatus = await webhook.currentListenerStatus();
  const state: WebhookListenerStatus["state"] = status.state;
  const requestedPort: number = status.requestedPort;
  const address: string | null = status.address;
  const port: number | null = status.port;
  const failureCategory: string | null = status.failureCategory;
  const incarnation: string | null = status.incarnation;

  // @ts-expect-error The listener snapshot has no undeclared fields.
  const unknown = status.listenerId;

  void state;
  void requestedPort;
  void address;
  void port;
  void failureCategory;
  void incarnation;
  void unknown;
}

void readListenerStatus;
