import { resolveSafely } from './shared/resolver.mjs';
import { createConfluence, type ConfluenceDeps } from './integration';
import { requireLicense, type AppLicense } from './license';
import { createService, UserError } from './service';

// Forge passes { context, payload }; anything else fails the context check.
type ResolverRequest = { context?: unknown; payload?: unknown } | null | undefined;

export function registerResolvers({
  Resolver,
  api,
  route,
  clock,
  appContext,
}: ConfluenceDeps & {
  Resolver: typeof import('@forge/resolver').default;
  appContext(): AppLicense;
}) {
  const service = createService({ confluence: createConfluence({ api, route, clock }) });
  const resolver = new Resolver();
  // The license is checked before any Confluence request.
  const define = (
    name: 'preview' | 'create' | 'reconcile' | 'previewUpdate' | 'update' | 'reconcileUpdate',
    run: (context: unknown, payload: unknown) => Promise<unknown>,
  ) =>
    resolver.define(name, (request: ResolverRequest) =>
      resolveSafely(
        () => {
          requireLicense(appContext());
          return run(request?.context, request?.payload);
        },
        (error) => error instanceof UserError,
      ),
    );
  define('preview', service.preview);
  define('create', service.create);
  define('reconcile', service.reconcile);
  define('previewUpdate', service.previewUpdate);
  define('update', service.update);
  define('reconcileUpdate', service.reconcileUpdate);
  return resolver.getDefinitions();
}
