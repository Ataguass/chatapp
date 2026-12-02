import type { Metadata, Viewport } from "next";
import { themeBootstrap } from "../lib/theme";
import "./globals.css";
import "./styles/tokens.css";
import "./styles/forest.css";
import "./styles/refinement.css";
import "./styles/media-stories.css";
import "./styles/calling.css";
import "./styles/shell.css";
import "./styles/conversation.css";
import "./styles/screens.css";

export const metadata: Metadata = {
  title: "Chatapp — Private messages, made simple",
  description: "A quiet, private place to talk with your people.",
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f3f5f5" },
    { media: "(prefers-color-scheme: dark)", color: "#111214" },
  ],
  width: "device-width", initialScale: 1, viewportFit: "cover", interactiveWidget: "resizes-content",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en" suppressHydrationWarning>
    <head><script dangerouslySetInnerHTML={{ __html: themeBootstrap }} /></head>
    <body>{children}</body>
  </html>;
}
