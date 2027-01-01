import * as React from "react";
import type { Decorator, Preview } from "@storybook/nextjs-vite";
import "./storybook.css";

type Theme = "light" | "dark";
type Density = "compact" | "comfortable";
type Palette = "graphite" | "violet";
type Direction = "ltr" | "rtl";

/** Applies the toolbar globals the way the apps do: `.dark` on <html> (ThemeProvider), `data-palette` (the colour choice), `data-density` (globals.css) and `dir` (RTL check by hand; no RTL stories or baselines yet). */
const withTheme: Decorator = (Story, ctx) => {
  const theme = (ctx.globals.theme as Theme) ?? "light";
  const density = (ctx.globals.density as Density) ?? "compact";
  const palette = (ctx.globals.palette as Palette) ?? "graphite";
  const direction = (ctx.globals.direction as Direction) ?? "ltr";
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    root.style.colorScheme = theme;
    root.dataset.density = density;
    if (palette === "violet") root.dataset.palette = "violet";
    else delete root.dataset.palette;
    root.dir = direction;
  }, [theme, density, palette, direction]);
  return (
    <div className="min-h-24 bg-background p-4 text-foreground">
      <Story />
    </div>
  );
};

const preview: Preview = {
  decorators: [withTheme],
  initialGlobals: { theme: "light", density: "compact", palette: "graphite", direction: "ltr" },
  globalTypes: {
    theme: {
      description: "Color theme",
      toolbar: { title: "Theme", icon: "circlehollow", dynamicTitle: true, items: [{ value: "light", title: "Light" }, { value: "dark", title: "Dark" }] },
    },
    palette: {
      description: "Colour choice (data-palette on <html>)",
      toolbar: { title: "Palette", icon: "paintbrush", dynamicTitle: true, items: [{ value: "graphite", title: "Graphite" }, { value: "violet", title: "Violet" }] },
    },
    density: {
      description: "Density (globals.css [data-density])",
      toolbar: { title: "Density", icon: "component", dynamicTitle: true, items: [{ value: "compact", title: "Compact" }, { value: "comfortable", title: "Comfortable" }] },
    },
    direction: {
      description: "Text direction (dir on <html>)",
      toolbar: { title: "Direction", icon: "transfer", dynamicTitle: true, items: [{ value: "ltr", title: "LTR" }, { value: "rtl", title: "RTL" }] },
    },
  },
  parameters: {
    layout: "fullscreen",
    controls: { matchers: { color: /(background|color)$/i, date: /Date$/i } },
    viewport: {
      options: {
        phone: { name: "Phone 375", styles: { width: "375px", height: "812px" }, type: "mobile" },
        tablet: { name: "Laptop 1024", styles: { width: "1024px", height: "768px" }, type: "desktop" },
        desktop: { name: "Desktop 1440", styles: { width: "1440px", height: "900px" }, type: "desktop" },
      },
    },
    // Violations fail the story (and `test-storybook`); never disable a rule for the whole project.
    a11y: { test: "error" },
  },
};

export default preview;
