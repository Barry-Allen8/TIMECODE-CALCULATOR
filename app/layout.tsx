import type { Metadata } from "next"; import "./globals.css";
export const metadata: Metadata = { title: "Timecode Calculator", description: "Таймкоди для YouTube-міксів" };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="uk"><body>{children}</body></html>; }
