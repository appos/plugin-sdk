/** Compile-time coverage for the Alpha menubar action callback contract. */

import type { MenuBarRenderContext, MenubarAPI, ViewDescriptor } from "../index";

declare const menubar: MenubarAPI;
declare const descriptor: ViewDescriptor;
declare const renderContext: MenuBarRenderContext;

void menubar.setContent(descriptor, async (action) => {
  const actionId: string = action;
  void actionId;
});

renderContext.setContent(descriptor, (action) => {
  const actionId: string = action;
  void actionId;
});
