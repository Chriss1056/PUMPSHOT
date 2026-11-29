import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export function SectionNotFound({ tab }: { tab: string }) {
  return (
    <s-section>
      <s-banner tone="critical" heading={`„${tab}“ konnte nicht geladen werden`}>
        Bitte die Seite neu laden. Wenn das Problem bleibt, die App neu öffnen.
      </s-banner>
    </s-section>
  );
}

/** Lazy-loads a component and renders `fallbackComponent` if the chunk fails to load. */
export function lazyWithFallback<P>(
  importFunc: () => Promise<{ default: ComponentType<P> }>,
  fallbackComponent: ComponentType<P>,
): LazyExoticComponent<ComponentType<P>> {
  return lazy(() =>
    importFunc().catch(() => ({
      default: fallbackComponent,
    })),
  );
}
