import type { Track } from "@/types/track";

const files = new Map<string, File>();
const MAX_WAV_BYTES = 0xffff_ffff - 36;
const CHUNK_FRAMES = 32_768;

type FileWriter = { write(data: BufferSource): Promise<void>; close(): Promise<void>; abort?(): Promise<void> };
type SaveFileHandle = { createWritable(): Promise<FileWriter> };
type TrackMetadata = { durationSeconds: number; sampleRate: number; channels: number };

declare global {
  interface Window {
    showSaveFilePicker?: (options: { suggestedName: string; types: Array<{ description: string; accept: Record<string, string[]> }> }) => Promise<SaveFileHandle>;
  }
}

export const rememberAudioFile = (id: string, file: File) => files.set(id, file);
export const hasAudioFile = (id: string) => files.has(id);
export const forgetAudioFile = (id: string) => files.delete(id);
export const clearAudioFiles = () => files.clear();
export const missingAudioFiles = (tracks: Track[]) => tracks.filter((track) => !files.has(track.id)).map((track) => track.sourceFileName);
export const supportsStreamingWavExport = () => typeof window !== "undefined" && Boolean(window.showSaveFilePicker);

const writeText = (view: DataView, offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));

const createWavHeader = (sampleRate: number, channels: number, frames: number): ArrayBuffer => {
  const dataBytes = frames * channels * 4;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  writeText(view, 0, "RIFF"); view.setUint32(4, 36 + dataBytes, true); writeText(view, 8, "WAVE");
  writeText(view, 12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 3, true); // IEEE 754 float PCM
  view.setUint16(22, channels, true); view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * channels * 4, true);
  view.setUint16(32, channels * 4, true); view.setUint16(34, 32, true); writeText(view, 36, "data"); view.setUint32(40, dataBytes, true);
  return header;
};

const inspectTrack = async (track: Track, context: AudioContext): Promise<TrackMetadata> => {
  const buffer = await context.decodeAudioData(await files.get(track.id)!.arrayBuffer());
  return { durationSeconds: buffer.duration, sampleRate: buffer.sampleRate, channels: buffer.numberOfChannels };
};

const renderTrack = async (track: Track, metadata: TrackMetadata, sampleRate: number, channels: number): Promise<AudioBuffer> => {
  const durationSeconds = Math.max(0, metadata.durationSeconds - track.trimStartSeconds - track.trimEndSeconds);
  const frames = Math.max(1, Math.ceil(durationSeconds * sampleRate));
  const offline = new OfflineAudioContext(channels, frames, sampleRate);
  const decodeContext = new AudioContext();
  try {
    const source = offline.createBufferSource();
    source.buffer = await decodeContext.decodeAudioData(await files.get(track.id)!.arrayBuffer());
    source.connect(offline.destination);
    if (durationSeconds > 0) source.start(0, Math.max(0, track.trimStartSeconds), durationSeconds);
    return await offline.startRendering();
  } finally { await decodeContext.close(); }
};

const writeSilence = async (writer: FileWriter, frames: number, channels: number): Promise<void> => {
  const empty = new Uint8Array(Math.min(frames, CHUNK_FRAMES) * channels * 4);
  let remaining = frames;
  while (remaining > 0) {
    const chunkFrames = Math.min(remaining, CHUNK_FRAMES);
    await writer.write(chunkFrames === empty.length / (channels * 4) ? empty : empty.subarray(0, chunkFrames * channels * 4));
    remaining -= chunkFrames;
  }
};

const writeAudio = async (writer: FileWriter, buffer: AudioBuffer, start: number, end: number, channels: number, mixWith?: AudioBuffer, mixStart = 0): Promise<void> => {
  const safeStart = Math.max(0, start);
  const safeEnd = Math.min(buffer.length, end);
  const sourceChannels = Array.from({ length: channels }, (_, index) => buffer.getChannelData(Math.min(index, buffer.numberOfChannels - 1)));
  const mixChannels = mixWith ? Array.from({ length: channels }, (_, index) => mixWith.getChannelData(Math.min(index, mixWith.numberOfChannels - 1))) : undefined;
  for (let frameOffset = safeStart; frameOffset < safeEnd; frameOffset += CHUNK_FRAMES) {
    const frames = Math.min(CHUNK_FRAMES, safeEnd - frameOffset);
    const chunk = new Float32Array(frames * channels);
    for (let frame = 0; frame < frames; frame += 1) for (let channel = 0; channel < channels; channel += 1) {
      const mixFrame = mixStart + frameOffset - safeStart + frame;
      chunk[frame * channels + channel] = sourceChannels[channel][frameOffset + frame] + (mixChannels && mixFrame < mixWith!.length ? mixChannels[channel][mixFrame] : 0);
    }
    await writer.write(chunk);
  }
};

/** Writes one clip at a time instead of allocating the full mix in browser memory. */
export async function renderMixWav(tracks: Track[], progress?: (value: string) => void): Promise<void> {
  const missing = missingAudioFiles(tracks);
  if (missing.length) throw new Error(`Потрібно повторно завантажити аудіофайли: ${missing.slice(0, 2).join(", ")}${missing.length > 2 ? "…" : ""}`);
  if (!tracks.length) throw new Error("Додайте хоча б один трек.");
  if (!window.showSaveFilePicker) throw new Error("Для довгих WAV-міксів відкрийте застосунок у Chrome або Edge на комп’ютері — там файл записується частинами прямо на диск.");
  const handle = await window.showSaveFilePicker({ suggestedName: "youtube-mix.wav", types: [{ description: "WAV audio", accept: { "audio/wav": [".wav"] } }] });
  const context = new AudioContext();
  let writer: FileWriter | undefined;
  try {
    const metadata: TrackMetadata[] = [];
    for (const [index, track] of tracks.entries()) { progress?.(`Перевіряємо ${index + 1} з ${tracks.length}: ${track.sourceFileName}`); metadata.push(await inspectTrack(track, context)); }
    const sampleRate = Math.min(48_000, Math.max(...metadata.map((item) => item.sampleRate)));
    const channels = Math.min(2, Math.max(...metadata.map((item) => item.channels)));
    const endFrame = Math.max(...tracks.map((track, index) => Math.ceil(track.calculatedStartSeconds * sampleRate) + Math.ceil(Math.max(0, metadata[index].durationSeconds - track.trimStartSeconds - track.trimEndSeconds) * sampleRate)));
    if (endFrame * channels * 4 > MAX_WAV_BYTES) throw new Error("Мікс завеликий для стандартного WAV. Спробуйте розділити його на дві частини.");
    if (tracks.some((track, index) => index > 0 && track.calculatedStartSeconds < tracks[index - 1].calculatedStartSeconds)) throw new Error("Ручні стартові таймкоди йдуть не за порядком треків. Вирівняйте їх або натисніть «Авто» перед експортом.");
    writer = await handle.createWritable();
    await writer.write(createWavHeader(sampleRate, channels, endFrame));
    let writtenFrame = 0;
    let currentBuffer = await renderTrack(tracks[0], metadata[0], sampleRate, channels);
    let currentOffset = 0;
    for (let index = 0; index < tracks.length; index += 1) {
      const currentStart = Math.ceil(tracks[index].calculatedStartSeconds * sampleRate);
      if (writtenFrame > currentStart + currentOffset) throw new Error("Є складне накладання трьох або більше треків. Для такого міксу потрібен desktop-редактор.");
      if (writtenFrame < currentStart + currentOffset) await writeSilence(writer, currentStart + currentOffset - writtenFrame, channels);
      writtenFrame = currentStart + currentOffset;
      progress?.(`Записуємо ${index + 1} з ${tracks.length}: ${tracks[index].sourceFileName}`);
      if (index === tracks.length - 1) { await writeAudio(writer, currentBuffer, currentOffset, currentBuffer.length, channels); writtenFrame += currentBuffer.length - currentOffset; break; }
      const nextStart = Math.ceil(tracks[index + 1].calculatedStartSeconds * sampleRate);
      const untilNext = nextStart - currentStart;
      if (untilNext < currentOffset) throw new Error("Є складне накладання трьох або більше треків. Для такого міксу потрібен desktop-редактор.");
      const directEnd = Math.min(untilNext, currentBuffer.length);
      await writeAudio(writer, currentBuffer, currentOffset, directEnd, channels);
      writtenFrame += Math.max(0, directEnd - currentOffset);
      if (untilNext > currentBuffer.length) { await writeSilence(writer, untilNext - currentBuffer.length, channels); writtenFrame += untilNext - currentBuffer.length; }
      const nextBuffer = await renderTrack(tracks[index + 1], metadata[index + 1], sampleRate, channels);
      const tailStart = Math.min(untilNext, currentBuffer.length);
      const overlapFrames = currentBuffer.length - tailStart;
      if (overlapFrames > nextBuffer.length) throw new Error("Перекриття довше за наступний трек. Скоротіть overlap after перед експортом.");
      if (overlapFrames > 0) { await writeAudio(writer, currentBuffer, tailStart, currentBuffer.length, channels, nextBuffer); writtenFrame += overlapFrames; }
      currentBuffer = nextBuffer;
      currentOffset = overlapFrames;
    }
    if (writtenFrame < endFrame) await writeSilence(writer, endFrame - writtenFrame, channels);
    await writer.close(); writer = undefined;
  } catch (error) { await writer?.abort?.(); throw error; } finally { await context.close(); }
}
