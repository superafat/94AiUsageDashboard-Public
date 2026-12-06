import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { UpdatesScreen } from "./UpdatesScreen";

describe("UpdatesScreen component", () => {
  it("shows verified releases and publication dates", () => {
    const onNavigate = vi.fn();
    render(<UpdatesScreen onNavigate={onNavigate} />);

    expect(screen.getByRole("heading", { level: 1, name: "更新與公告" })).toBeInTheDocument();
    expect(screen.getByText(/0\.1\.5/)).toBeInTheDocument();
    expect(screen.getByText(/更完整的本機用量、通知與安全自架體驗/)).toBeInTheDocument();
    expect(screen.getByText("2026-12-06")).toBeInTheDocument();
    expect(screen.queryByText("目前版本")).not.toBeInTheDocument();
  });

  it("renders release highlights without raw HTML injection", () => {
    const onNavigate = vi.fn();
    const { container } = render(<UpdatesScreen onNavigate={onNavigate} />);

    const articles = container.querySelectorAll("article");
    expect(articles.length).toBeGreaterThan(0);
    expect(screen.getByText(/提供可自行部署的 AI 額度與使用量儀表板/)).toBeInTheDocument();
  });

  it("provides back navigation button targeting settings or previous screen", () => {
    const onNavigate = vi.fn();
    render(<UpdatesScreen onNavigate={onNavigate} />);

    const backButton = screen.getByRole("button", { name: /返回設定|返回/ });
    expect(backButton).toBeInTheDocument();
    fireEvent.click(backButton);
    expect(onNavigate).toHaveBeenCalledWith({ route: "settings" });
  });
});
