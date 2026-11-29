import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProductShell } from '@94ai/ui/shell';

describe('ProductShell presentation boundary', () => {
  it('renders an arbitrary product route without inventing branding or actions', () => {
    const { container } = render(<ProductShell routeKey="tasks"><h1>工作進度</h1></ProductShell>);
    expect(screen.getByRole('main')).toHaveAttribute('data-app-route', 'tasks');
    expect(screen.getByRole('heading', { name: '工作進度' })).toBeInTheDocument();
    expect(screen.queryByText('AI Usage')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(container.firstElementChild).toHaveClass('product-shell');
    expect(screen.getByRole('main')).toHaveClass('product-content');
  });

  it('preserves independently supplied desktop and mobile navigation slots', () => {
    const onNavigate = vi.fn();
    render(<ProductShell
      routeKey="projects"
      desktopNavigation={<nav aria-label="電腦導覽"><button onClick={() => onNavigate('tasks')}>電腦工作</button></nav>}
      mobileNavigation={<nav aria-label="手機導覽"><button onClick={() => onNavigate('projects')}>手機專案</button></nav>}
    ><p>專案清單</p></ProductShell>);
    expect(screen.getAllByRole('navigation')).toHaveLength(2);
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '手機專案' }));
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('projects');
    expect(screen.getByRole('main')).toHaveTextContent('專案清單');
    expect(screen.getByRole('main')).not.toHaveTextContent('電腦工作');
  });

  it('leaves topbar content and account behavior to the caller', () => {
    const onAccount = vi.fn();
    render(<ProductShell routeKey="decisions" topbar={<header><button onClick={onAccount}>檢視帳號</button></header>}>
      <p>沒有需要決策的事項</p>
    </ProductShell>);
    expect(onAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '檢視帳號' }));
    expect(onAccount).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('AI 使用狀態')).not.toBeInTheDocument();
  });

  it('retains the existing home layout hook without changing the content route', () => {
    const { container, rerender } = render(<ProductShell routeKey="overview" homeLayout><p>總覽</p></ProductShell>);
    expect(container.querySelector('.product-shell__main')).toHaveClass('product-shell__main--home');
    expect(screen.getByRole('main')).toHaveAttribute('data-app-route', 'overview');
    rerender(<ProductShell routeKey="details"><p>詳細狀態</p></ProductShell>);
    expect(container.querySelector('.product-shell__main')).not.toHaveClass('product-shell__main--home');
    expect(screen.getByRole('main')).toHaveAttribute('data-app-route', 'details');
  });

  it('renders caller-provided status as text without inventing a success badge', () => {
    const text = '<script>untrusted status</script>';
    const { container } = render(<ProductShell routeKey="unknown">{text}</ProductShell>);
    expect(screen.getByRole('main')).toHaveTextContent(text);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(screen.queryByText('完成')).not.toBeInTheDocument();
  });
});
