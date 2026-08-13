export type Track = { id: string; sourceFileName: string; artist: string; title: string; durationSeconds: number; trimStartSeconds: number; trimEndSeconds: number; overlapAfterSeconds: number; gapAfterSeconds: number; calculatedStartSeconds: number; manuallyOverriddenStartSeconds?: number };
export type ExportFormat = "artist-title" | "title" | "numbered" | "bracketed";
export type ProjectSettings = { globalOffsetSeconds: number; exportFormat: ExportFormat; heading: string };
export type FcpXmlClip = { id: string; sourceFileName: string; artist: string; title: string; durationSeconds: number; offsetSeconds: number };
