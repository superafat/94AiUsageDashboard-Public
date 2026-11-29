import type { ReactNode } from 'react';

export interface ProductShellProps {
  routeKey: string;
  children: ReactNode;
  desktopNavigation?: ReactNode;
  mobileNavigation?: ReactNode;
  topbar?: ReactNode;
  homeLayout?: boolean;
}

/** Presentation only: callers retain navigation, account, and command authority. */
export function ProductShell({
  routeKey,
  children,
  desktopNavigation,
  mobileNavigation,
  topbar,
  homeLayout = false,
}: ProductShellProps) {
  return <div className="product-shell">
    {desktopNavigation}
    <div className={`product-shell__main${homeLayout ? ' product-shell__main--home' : ''}`}>
      {topbar}
      <main className="product-content" data-app-route={routeKey}>{children}</main>
    </div>
    {mobileNavigation}
  </div>;
}
