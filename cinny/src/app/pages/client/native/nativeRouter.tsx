import React from 'react';
import { createBrowserRouter, createHashRouter, RouterProvider } from 'react-router-dom';
import type { ClientConfig } from '../../../hooks/useClientConfig';
import { nativeRoutes } from './nativeRoutes';

type NativeRouter = ReturnType<typeof createBrowserRouter>;
let router: NativeRouter | undefined;

/**
 * The router of an app that booted on the Rust backend. Built once:
 * App asks again on a window resize, and a new router would restart the native session boot.
 */
export const createNativeRouter = (clientConfig: ClientConfig): NativeRouter => {
  if (!router) {
    const routes = nativeRoutes();
    router = clientConfig.hashRouter?.enabled
      ? createHashRouter(routes, { basename: clientConfig.hashRouter.basename })
      : createBrowserRouter(routes, { basename: import.meta.env.BASE_URL });
  }
  return router;
};

export default function NativeRouterProvider({ clientConfig }: { clientConfig: ClientConfig }) {
  return <RouterProvider router={createNativeRouter(clientConfig)} />;
}
