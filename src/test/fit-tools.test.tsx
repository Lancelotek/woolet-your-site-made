import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import FitManual from "@/pages/FitManual";
import { FitBreadcrumbs, FitClusterNav } from "@/components/FitToolContent";
import { fitFaqDeJsonLd, fitFaqJsonLd } from "@/seo/fit-jsonld";

vi.mock("@/components/Navbar", () => ({ default: () => null }));
vi.mock("@/components/Footer", () => ({ default: () => null }));
vi.mock("@/components/SEO", () => ({ default: () => null }));

const scrollIntoView = vi.fn();

function renderManual() {
  return render(
    <MemoryRouter initialEntries={["/en/fit/manual"]}>
      <FitManual />
    </MemoryRouter>,
  );
}

describe("fit tools navigation", () => {
  it("links the English quick quiz with the five-question camera-free note", () => {
    render(<MemoryRouter><FitClusterNav current="/en/fit/manual" /></MemoryRouter>);
    const quiz = screen.getByRole("link", { name: "Quick fit quiz 5 questions, no camera." });
    expect(quiz).toHaveAttribute("href", "/en/fit/quick");
    expect(screen.queryByText(/Virtual fit \(camera scan\)/)).not.toBeInTheDocument();
  });

  it("uses the German quick quiz and breadcrumb labels", () => {
    render(
      <MemoryRouter>
        <FitBreadcrumbs current="scan" lang="de" />
        <FitClusterNav current="/de/fit/manual" lang="de" />
      </MemoryRouter>,
    );
    expect(screen.getByText("Meine Größe finden")).toBeInTheDocument();
    const quiz = screen.getByRole("link", { name: "Schnell-Quiz 5 Fragen, ohne Kamera." });
    expect(quiz).toHaveAttribute("href", "/de/fit/quick");
  });

  it("falls back to English for other languages", () => {
    render(<MemoryRouter><FitClusterNav current="/fr/fit/manual" lang="fr" /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Quick fit quiz 5 questions, no camera." })).toHaveAttribute("href", "/en/fit/quick");
  });
});

describe("manual fit feedback", () => {
  beforeEach(() => {
    scrollIntoView.mockReset();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
  });

  it("shows a readable error under the input, focuses it, and scrolls to it", () => {
    renderManual();
    const input = screen.getByPlaceholderText("e.g. 15.8");
    fireEvent.change(input, { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "See my size →" }));

    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent("Enter a value between 10 and 22 cm.");
    expect(error).toHaveStyle({ fontSize: "0.95rem", color: "hsl(var(--foreground))" });
    expect(input.closest("label")?.contains(error)).toBe(true);
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
  });

  it("smooth-scrolls the result card into view after a valid submission", () => {
    renderManual();
    const input = screen.getByPlaceholderText("e.g. 15.8");
    fireEvent.change(input, { target: { value: "15.8" } });
    fireEvent.click(screen.getByRole("button", { name: "See my size →" }));

    expect(screen.getByText("Your match · 158 mm")).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });

  it("links the standard range to the collection and Bespoke range to Bespoke", () => {
    renderManual();
    expect(screen.getByRole("link", { name: "Shop the 155–161 mm Woolet fit range" })).toHaveAttribute("href", "/en/collection");
    expect(screen.getByRole("link", { name: "Explore Bespoke for the 145–154 mm fit range" })).toHaveAttribute("href", "/en/bespoke");
  });
});

describe("fit FAQ schema", () => {
  it("replaces card and phone-scan answers with manual and quiz guidance", () => {
    const schema = JSON.stringify(fitFaqJsonLd);
    expect(schema).not.toMatch(/85\.6|credit card|phone camera|scan uses that known edge/i);
    expect(schema).toContain("/en/fit/manual");
    expect(schema).toContain("/en/fit/quick");
    expect(schema).toContain("five short questions");
  });

  it("provides the same two camera-free routes in German", () => {
    const schema = JSON.stringify(fitFaqDeJsonLd);
    expect(schema).not.toMatch(/85,6|Kreditkarte|Smartphone-Kamera/i);
    expect(schema).toContain("/de/fit/manual");
    expect(schema).toContain("/de/fit/quick");
    expect(schema).toContain("fünf");
  });
});
