export class UnsupportedConversionError extends Error {}
export class InvalidDocumentError extends Error {}

export async function parseDocument<T>(format: string, read: () => T | Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof InvalidDocumentError) throw error;
    if (format === "PDF" && error instanceof Error && error.name === "PasswordException") {
      throw new InvalidDocumentError("Unlock this PDF before converting it.");
    }
    throw new InvalidDocumentError(
      "This file could not be read as " + format + ". Check its format or try a new copy.",
      { cause: error },
    );
  }
}
