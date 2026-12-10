import path from "path";

// Keep using the existing file store when running either source or compiled code.
export const convertedDir = path.resolve(__dirname, "../../src/converted");
export const uploadDir = path.join(convertedDir, "incoming");

const configuredUploadMb = Number(process.env.MAX_UPLOAD_MB);
export const maxUploadMb = Number.isSafeInteger(configuredUploadMb) && configuredUploadMb > 0
  ? configuredUploadMb
  : 25;
export const maxUploadBytes = maxUploadMb * 1024 * 1024;
