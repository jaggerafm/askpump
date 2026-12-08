import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "askpump: launch a Pump coin with Phantom",
  description:
    "Unofficial tool for Pump coins: create a coin with a dev buy in one transaction, claim creator rewards and reclaim rent, signed in Phantom.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#101116",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
