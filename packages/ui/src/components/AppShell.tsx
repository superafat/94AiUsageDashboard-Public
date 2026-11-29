import type { AppLocation, AppRoute } from '@94ai/client';
import type { ReactNode } from 'react';
import { BeeMascot } from './BeeMascot';
import { BottomNav } from './BottomNav';
import { DesktopNav } from './DesktopNav';
import { ProductShell } from './ProductShell';

export function AppShell({ active, userName, onNavigate, onSignOut, hideTopbar = false, children }: { active: AppRoute; userName: string; onNavigate: (location: AppLocation) => void; onSignOut: () => Promise<void>; hideTopbar?: boolean; children: ReactNode }) {
  return <ProductShell
    routeKey={active}
    homeLayout={hideTopbar}
    desktopNavigation={<DesktopNav active={active} onNavigate={onNavigate} />}
    mobileNavigation={<BottomNav active={active} onNavigate={onNavigate} />}
    topbar={hideTopbar ? null : <header className="product-topbar"><div className="product-topbar__brand"><BeeMascot size={22} /><div><p className="product-topbar__eyebrow">94AiUsageDashboard</p><strong>蜂神榜 Ai 額度儀表板</strong></div></div><button className="account-button" type="button" onClick={() => void onSignOut()}>{userName}</button></header>}
  >{children}</ProductShell>;
}
